import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { Launcher } from '../dist/launcher.js';
import { resolveClaude } from '../dist/process.js';
import { fixture, fakeClaude } from './helpers.mjs';

async function setup(t, runner = async () => ({ code: 0, signal: null })) {
  const f = await fixture(t);
  await f.store.update((config) => {
    config.claudePath = fakeClaude;
  });
  return { ...f, launcher: new Launcher(f.store, f.sessions, runner) };
}

test('launch plans apply explicit, workspace and default profiles in that order', async (t) => {
  const { manager, launcher, cwd } = await setup(t);
  await manager.addWorkspace('repo', cwd, 'plan');
  await manager.useWorkspace('repo');
  assert.equal((await launcher.plan({})).profileName, 'plan');
  assert.equal((await launcher.plan({ profile: 'default' })).profileName, 'default');
  assert.equal((await launcher.plan({ cwd })).profileName, 'default');
});

test('prompt boundaries, permission mode, bundled plugin and native arguments are preserved', async (t) => {
  const { launcher, cwd } = await setup(t);
  const prompt = '--this is a prompt & not a shell command';
  const plan = await launcher.plan({
    cwd,
    print: true,
    integration: true,
    prompt,
    rawArgs: ['--output-format', 'stream-json', '--verbose'],
  });
  assert.deepEqual(plan.args.slice(-2), ['--', prompt]);
  assert.ok(!plan.args.includes('--permission-mode'));
  assert.ok(plan.args.includes('--plugin-dir'));
  assert.ok(plan.args.includes('stream-json'));
  assert.ok(!plan.args.includes('--dangerously-skip-permissions'));
});

test('conflicting identity flags and workspace overrides fail before executing Claude', async (t) => {
  const { launcher, cwd } = await setup(t);
  for (const flag of [
    '--session-id=abc',
    '--resume',
    '-rabc',
    '--continue',
    '--fork-session',
    '--worktree',
    '--no-session-persistence',
  ]) {
    await assert.rejects(launcher.plan({ cwd, rawArgs: [flag] }), /managed session identity/);
  }
  await assert.rejects(launcher.plan({ cwd, workspace: 'repo' }), /Choose --cwd/);
  await assert.rejects(launcher.plan({ ephemeral: true, cwd }), /requires --print/);
});

test('MCP materialization is correct and is removed after a successful launch', async (t) => {
  let generated;
  const f = await setup(t, async (_target, args, cwd) => {
    assert.equal(cwd, f.cwd);
    generated = args[args.indexOf('--mcp-config') + 1];
    const mcp = JSON.parse(await readFile(generated, 'utf8'));
    assert.equal(mcp.mcpServers.local.env.SETTING, '${SETTING}');
    return { code: 0, signal: null };
  });
  await f.manager.addMcp('local', { command: 'node', env: { SETTING: '${SETTING}' } });
  assert.equal(await f.launcher.launch({ cwd: f.cwd, print: true }), 0);
  await assert.rejects(access(generated), { code: 'ENOENT' });
  assert.deepEqual(await readdir(path.join(f.home, 'runtime')), []);
  const [record] = await f.sessions.list();
  assert.equal(record.status, 'completed');
  assert.equal(record.launches, 1);
  assert.equal(record.pid, undefined);
});

test('placeholder-like prompt text is not replaced when materializing MCP configuration', async (t) => {
  const f = await setup(t, async (_target, args) => {
    assert.deepEqual(args.slice(-2), ['--', '<generated-mcp-config>']);
    return { code: 0, signal: null };
  });
  await f.launcher.launch({ cwd: f.cwd, print: true, prompt: '<generated-mcp-config>' });
  await assert.rejects(access(path.join(f.home, 'runtime')), { code: 'ENOENT' });
  await f.launcher.launch({
    cwd: f.cwd,
    print: true,
    strictMcp: true,
    prompt: '<generated-mcp-config>',
  });
  assert.deepEqual(await readdir(path.join(f.home, 'runtime')), []);
});

test('failed spawn cleans runtime files, releases the lock and records the failure', async (t) => {
  const f = await setup(t, async () => {
    throw new Error('test spawn failure');
  });
  await f.manager.setProfile('default', { strictMcp: true });
  await assert.rejects(f.launcher.launch({ cwd: f.cwd, print: true }), /test spawn failure/);
  assert.deepEqual(await readdir(path.join(f.home, 'runtime')), []);
  const [record] = await f.sessions.list();
  assert.equal(record.status, 'failed');
  const release = await f.sessions.lock(record.id);
  await release();
});

test('native exit codes and interruptions are retained', async (t) => {
  const f = await setup(t, async () => ({ code: 17, signal: null }));
  assert.equal(await f.launcher.launch({ cwd: f.cwd, print: true }), 17);
  assert.equal((await f.sessions.list())[0].exitCode, 17);
  const interrupted = new Launcher(f.store, f.sessions, async () => ({
    code: 130,
    signal: 'SIGINT',
  }));
  assert.equal(await interrupted.launch({ cwd: f.cwd, print: true }), 130);
  assert.equal((await f.sessions.list())[0].status, 'interrupted');
});

test('resume reuses ID and saved cwd, increments launches, and honors renamed sessions', async (t) => {
  let resumed;
  const f = await setup(t, async (_target, args, cwd) => {
    resumed = { args, cwd };
    return { code: 0, signal: null };
  });
  await f.launcher.launch({ cwd: f.cwd, print: true, name: 'Original' });
  const [first] = await f.sessions.list();
  await f.sessions.rename(first.id, 'Renamed');
  await f.launcher.launch({ resume: first.id.slice(0, 8), print: true });
  assert.equal(resumed.cwd, f.cwd);
  assert.equal(resumed.args[resumed.args.indexOf('--resume') + 1], first.id);
  assert.ok(!resumed.args.includes('--session-id'));
  assert.equal(resumed.args[resumed.args.indexOf('--name') + 1], 'Renamed');
  assert.equal((await f.sessions.list())[0].launches, 2);
});

test('fresh resumes retain the effective session configuration instead of rereading changed defaults', async (t) => {
  const f = await setup(t);
  await f.manager.createAgent('reviewer', {
    description: 'Review',
    prompt: 'Original review instructions.',
    tools: ['Read'],
  });
  await f.manager.setProfile('default', {
    model: 'sonnet',
    effort: 'high',
    permissionMode: 'auto',
    agent: 'reviewer',
    strictMcp: true,
  });
  await f.manager.addMcp('local', {
    command: 'original-server',
    env: { SETTING: 'original-setting' },
  });
  await f.launcher.launch({
    cwd: f.cwd,
    print: true,
    model: 'opus',
    tools: 'Read,Glob',
    allowedTools: ['Read'],
    disallowedTools: ['Bash'],
    addDir: [f.root],
    rawArgs: ['--setting-sources', ''],
    github: false,
    integration: true,
  });
  const [session] = await f.sessions.list();
  await f.store.update((config) => {
    config.profiles.default.model = 'haiku';
    config.profiles.default.effort = 'low';
    config.profiles.default.permissionMode = 'default';
    config.profiles.default.strictMcp = false;
    config.profiles.default.mcpServers.local = { command: 'changed-server' };
    config.agents.reviewer.prompt = 'Changed review instructions.';
  });
  const fresh = new Launcher(f.store, f.sessions);
  const plan = await fresh.plan({ resume: session.id, print: true });
  assert.equal(plan.profile.model, 'opus');
  assert.equal(plan.profile.effort, 'high');
  assert.equal(plan.profile.permissionMode, 'auto');
  assert.equal(plan.profile.strictMcp, true);
  assert.equal(plan.profile.mcpServers.local.command, 'original-server');
  assert.ok(!plan.profile.mcpServers.github);
  assert.equal(plan.args[plan.args.indexOf('--tools') + 1], 'Read,Glob');
  assert.equal(plan.args[plan.args.indexOf('--allowedTools') + 1], 'Read');
  assert.equal(plan.args[plan.args.indexOf('--disallowedTools') + 1], 'Bash');
  assert.equal(plan.args[plan.args.indexOf('--add-dir') + 1], f.root);
  assert.equal(plan.args[plan.args.indexOf('--setting-sources') + 1], '');
  assert.equal(
    JSON.parse(plan.args[plan.args.indexOf('--agents') + 1]).reviewer.prompt,
    'Original review instructions.',
  );
  assert.ok(plan.args.includes('--plugin-dir'));
  assert.doesNotMatch(
    JSON.stringify(await f.sessions.list()),
    /original-setting|Original review instructions/,
  );
  const overridden = await fresh.plan({
    resume: session.id,
    print: true,
    model: 'haiku',
    effort: 'low',
  });
  assert.equal(overridden.profile.model, 'haiku');
  assert.equal(overridden.profile.effort, 'low');
  assert.equal(overridden.profile.mcpServers.local.command, 'original-server');
});

test('native settings and live configuration survive process changes without stale writes', async (t) => {
  const f = await setup(t);
  const settings = path.join(f.root, 'native.json');
  await writeFile(settings, JSON.stringify({ theme: 'dark', permissions: { deny: ['Write'] } }));
  await f.launcher.launch({
    cwd: f.cwd,
    print: true,
    rawArgs: [
      '--settings',
      settings,
      '--model',
      'opus',
      '--permission-mode',
      'plan',
      '--effort',
      'high',
    ],
  });
  const [session] = await f.sessions.list();
  const original = await f.sessions.configuration(session.id);
  await writeFile(settings, JSON.stringify({ theme: 'light' }));
  assert.equal(
    await f.sessions.captureConfiguration(session.id, original.runId, {
      model: 'claude-sonnet-5-5',
      permissionMode: 'auto',
      effort: 'max',
      permissions: { allow: ['Read'], deny: [], ask: ['Bash'], additionalDirectories: [f.root] },
    }),
    true,
  );
  const resumed = await f.launcher.plan({ resume: session.id, print: true });
  assert.equal(resumed.profile.model, 'claude-sonnet-5-5');
  assert.equal(resumed.profile.permissionMode, 'auto');
  assert.equal(resumed.profile.effort, 'max');
  assert.equal(resumed.settings.theme, 'dark');
  assert.deepEqual(resumed.settings.permissions, {
    allow: ['Read'],
    deny: ['Write'],
    ask: ['Bash'],
    additionalDirectories: [f.root],
  });
  assert.ok(!resumed.configuration.options.rawArgs.includes('--model'));
  await f.launcher.launch({ resume: session.id, print: true });
  assert.equal(
    await f.sessions.captureConfiguration(session.id, original.runId, {
      permissionMode: 'default',
    }),
    false,
  );
  assert.equal((await f.sessions.configuration(session.id)).profile.permissionMode, 'auto');
  await f.sessions.forget(session.id);
  assert.equal(await f.sessions.configuration(session.id), undefined);
});

test('forgetting a session cannot leave a configuration recreated by a late checkpoint', async (t) => {
  const f = await setup(t);
  await f.launcher.launch({ cwd: f.cwd, print: true, model: 'opus' });
  const [session] = await f.sessions.list();
  const saved = await f.sessions.configuration(session.id);
  await Promise.all([
    f.sessions.captureConfiguration(session.id, saved.runId, { permissionMode: 'auto' }),
    f.sessions.forget(session.id),
  ]);
  assert.equal(await f.sessions.configuration(session.id), undefined);
  await assert.rejects(f.sessions.read(session.id), { code: 'ENOENT' });
});

test('explicit launch overrides replace conflicting saved native arguments', async (t) => {
  const f = await setup(t);
  await f.launcher.launch({
    cwd: f.cwd,
    print: true,
    rawArgs: ['--model', 'sonnet', '--effort=high', '--tools', 'Read', 'Glob'],
  });
  const [session] = await f.sessions.list();
  const overridden = await f.launcher.plan({
    resume: session.id,
    print: true,
    model: 'opus',
    effort: 'low',
    tools: 'Read',
  });
  assert.equal(overridden.args.filter((item) => item === '--model').length, 1);
  assert.equal(overridden.args[overridden.args.indexOf('--model') + 1], 'opus');
  assert.equal(overridden.args[overridden.args.indexOf('--effort') + 1], 'low');
  assert.equal(overridden.args[overridden.args.indexOf('--tools') + 1], 'Read');
  assert.ok(!overridden.args.includes('Glob'));
});

test('default titles are numbered without changing custom or renamed titles or reusing numbers', async (t) => {
  const names = [];
  const f = await setup(t, async (_target, args) => {
    names.push(args[args.indexOf('--name') + 1]);
    return { code: 0, signal: null };
  });
  await f.manager.addWorkspace('project', f.cwd);
  await f.manager.useWorkspace('project');
  await f.launcher.launch({ print: true });
  const [first] = await f.sessions.list();
  assert.equal(first.name, 'project session 1');
  await f.launcher.launch({ print: true });
  await f.sessions.rename(first.id, 'Investigation');
  await f.launcher.launch({ print: true, resume: first.id });
  await f.launcher.launch({ print: true, name: 'Chosen title' });
  await f.launcher.launch({ print: true });
  const third = (await f.sessions.list()).find((session) => session.name === 'project session 3');
  assert.ok(third);
  await f.sessions.forget(third.id);
  await f.launcher.launch({ print: true });
  assert.deepEqual(names, [
    'project session 1',
    'project session 2',
    'Investigation',
    'Chosen title',
    'project session 3',
    'project session 4',
  ]);
});

test('numeric suffixes fit the session name limit without shortening explicit names', async (t) => {
  const f = await setup(t);
  const name = await f.sessions.nextDefaultName('x'.repeat(200), true);
  assert.equal(name.length, 200);
  assert.ok(name.endsWith(' 1'));
  const plan = await f.launcher.plan({ cwd: f.cwd, name: 'x'.repeat(200) });
  assert.equal(plan.name, 'x'.repeat(200));
});

test('continue is scoped to the requested directory, not the most recent session globally', async (t) => {
  const f = await setup(t);
  const other = path.join(f.root, 'other');
  await mkdir(other);
  await f.launcher.launch({ cwd: f.cwd, print: true });
  const [first] = await f.sessions.list();
  await f.launcher.launch({ cwd: other, print: true });
  const plan = await f.launcher.plan({ cwd: f.cwd, continue: true });
  assert.equal(plan.id, first.id);
  assert.equal(plan.cwd, f.cwd);
});

test('ephemeral runs create no wrapper session and disable native persistence', async (t) => {
  let args;
  const f = await setup(t, async (_target, captured) => {
    args = captured;
    return { code: 0, signal: null };
  });
  await f.launcher.launch({ cwd: f.cwd, print: true, ephemeral: true });
  assert.deepEqual(await f.sessions.list(), []);
  await assert.rejects(access(path.join(f.home, 'session-sequence.json')), { code: 'ENOENT' });
  assert.ok(args.includes('--no-session-persistence'));
  assert.ok(!args.includes('--session-id'));
});

test('active session locks reject rename, forget and concurrent resume', async (t) => {
  const f = await setup(t);
  await f.launcher.launch({ cwd: f.cwd, print: true });
  const [record] = await f.sessions.list();
  const release = await f.sessions.lock(record.id);
  try {
    await assert.rejects(f.sessions.rename(record.id, 'busy'), /in use/);
    await assert.rejects(f.sessions.forget(record.id), /in use/);
    await assert.rejects(f.launcher.launch({ resume: record.id, print: true }), /in use/);
  } finally {
    await release();
  }
});

test('session lookups reject path traversal and ambiguous prefixes', async (t) => {
  const f = await setup(t);
  const now = new Date().toISOString();
  for (const id of [
    'aaaa0000-0000-4000-8000-000000000001',
    'aaaa0000-0000-4000-8000-000000000002',
  ]) {
    await f.sessions.save({
      id,
      name: 'test',
      cwd: f.cwd,
      profile: 'default',
      createdAt: now,
      updatedAt: now,
      status: 'completed',
      exitCode: 0,
      launches: 1,
    });
  }
  await assert.rejects(f.sessions.find('../../config'), /UUID/);
  await assert.rejects(f.sessions.find('aaaa'), /ambiguous/);
  await assert.rejects(f.sessions.find(randomUUID()), /No wrapper session/);
});

test('JavaScript entry points use Node directly; arbitrary shell shims are rejected', async (t) => {
  const { root } = await fixture(t);
  const js = await resolveClaude(fakeClaude, {});
  assert.equal(js.command, process.execPath);
  assert.deepEqual(js.prefixArgs, [fakeClaude]);
  const shim = path.join(root, 'custom.cmd');
  await writeFile(shim, '@echo off');
  await assert.rejects(resolveClaude(shim, {}), /Cannot safely launch/);
});
