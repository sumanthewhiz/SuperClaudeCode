import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { access, readFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { cli, fixture, project } from './helpers.mjs';

const execFileAsync = promisify(execFile);
const { version } = JSON.parse(await readFile(path.join(project, 'package.json'), 'utf8'));

function run(f, args, extra = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: f.cwd,
    env: f.env,
    encoding: 'utf8',
    timeout: 20_000,
    ...extra,
  });
}

test('help and dry-run work without creating any wrapper state', async (t) => {
  const f = await fixture(t);
  assert.match(run(f, ['--help']).stdout, /workspace/);
  assert.equal(run(f, ['--version']).stdout.trim(), version);
  const result = run(f, ['chat', '--dry-run', 'hello']);
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.cwd, f.cwd);
  assert.equal(plan.args[plan.args.indexOf('--name') + 1], `${path.basename(f.cwd)} session 1`);
  await assert.rejects(access(f.home), { code: 'ENOENT' });
});

test('simultaneous CLI launches receive distinct persisted numeric titles', async (t) => {
  const f = await fixture(t);
  const launches = Array.from({ length: 4 }, () => {
    const execution = execFileAsync(process.execPath, [cli, '--print'], {
      cwd: f.cwd,
      env: f.env,
      timeout: 20_000,
    });
    execution.child.stdin.end();
    return execution;
  });
  const names = (await Promise.all(launches)).map(({ stdout }) => {
    const { args } = JSON.parse(stdout);
    return args[args.indexOf('--name') + 1];
  });
  const expected = [1, 2, 3, 4].map((number) => `${path.basename(f.cwd)} session ${number}`);
  assert.deepEqual(names.sort(), expected);
  assert.deepEqual((await f.sessions.list()).map((session) => session.name).sort(), expected);
  const preview = JSON.parse(run(f, ['--dry-run']).stdout);
  assert.equal(
    preview.args[preview.args.indexOf('--name') + 1],
    `${path.basename(f.cwd)} session 5`,
  );
  const next = JSON.parse(run(f, ['--print']).stdout);
  assert.equal(next.args[next.args.indexOf('--name') + 1], `${path.basename(f.cwd)} session 5`);
});

test('CLI starts through a linked package directory, as used by npm link', async (t) => {
  const f = await fixture(t);
  const linked = path.join(f.root, 'linked package');
  await symlink(project, linked, 'junction');
  const result = spawnSync(process.execPath, [path.join(linked, 'dist', 'cli.js'), '--version'], {
    cwd: f.cwd,
    env: f.env,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), version);
});

test('print mode preserves stdin, arguments and environment without loading interactive integrations', async (t) => {
  const f = await fixture(t);
  f.env.SUPERCLAUDE_TEST_VALUE = 'inherited environment';
  const prompt = 'quote " & | ; $() %PATH% ! ^ < > --data';
  const result = run(f, ['chat', '--print', prompt], { input: 'piped context\n' });
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.stdin, 'piped context\n');
  assert.equal(data.inherited, 'inherited environment');
  assert.deepEqual(data.args.slice(-2), ['--', prompt]);
  assert.deepEqual(data.plugins, []);
  assert.equal(data.cwd, f.cwd);
});

test('fresh CLI resumes preserve saved flags that were not repeated on the command line', async (t) => {
  const f = await fixture(t);
  const first = run(f, [
    '--print',
    '--model',
    'opus',
    '--effort',
    'high',
    '--permission-mode',
    'auto',
    '--tools',
    'Read,Glob',
    '--allowed-tools',
    'Read',
    '--disallowed-tools',
    'Bash',
    '--add-dir',
    f.root,
    '--',
    '--setting-sources',
    '',
  ]);
  assert.equal(first.status, 0, first.stderr);
  const [session] = await f.sessions.list();
  await f.manager.setProfile('default', {
    model: 'haiku',
    effort: 'low',
    permissionMode: 'default',
  });
  const resumed = run(f, ['--resume', session.id, '--print']);
  assert.equal(resumed.status, 0, resumed.stderr);
  const { args } = JSON.parse(resumed.stdout);
  for (const [flag, expected] of [
    ['--model', 'opus'],
    ['--effort', 'high'],
    ['--permission-mode', 'auto'],
    ['--tools', 'Read,Glob'],
    ['--allowedTools', 'Read'],
    ['--disallowedTools', 'Bash'],
    ['--add-dir', f.root],
    ['--setting-sources', ''],
  ])
    assert.equal(args[args.indexOf(flag) + 1], expected, flag);
});

test('unsupported runtimes cannot expand local SCC commands into model prompts', async (t) => {
  const f = await fixture(t);
  f.env.SCC_FIXTURE_VERSION = '2.1.332';
  const result = run(f, ['--print', '--ephemeral', '--integration', '/scc:help']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /require Claude Code 2\.1\.333 or later/);
  assert.equal(result.stdout, '');
});

test('native nonzero exit is passed through without wrapper output on stdout', async (t) => {
  const f = await fixture(t);
  const result = run(f, ['chat', '--print', '--', '--fixture-exit', '23']);
  assert.equal(result.status, 23);
  assert.equal(JSON.parse(result.stdout).cwd, f.cwd);
  assert.equal((await f.sessions.list())[0].status, 'failed');
});

test('stdout streams before the native process exits instead of being buffered', async (t) => {
  const f = await fixture(t);
  const child = spawn(process.execPath, [cli, 'chat', '--print', '--', '--fixture-stream'], {
    cwd: f.cwd,
    env: f.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let observedWhileRunning = false;
  child.stdout.on('data', (data) => {
    stdout += data.toString();
    if (
      stdout.includes('first chunk') &&
      !stdout.includes('second chunk') &&
      child.exitCode === null
    ) {
      observedWhileRunning = true;
    }
  });
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  assert.equal(code, 0);
  assert.equal(observedWhileRunning, true);
  assert.equal(stdout, 'first chunk\nsecond chunk\n');
});

test('workspace, profile, MCP and plugin commands compose into the actual native launch', async (t) => {
  const f = await fixture(t);
  for (const args of [
    ['profile', 'create', 'work', '--from', 'plan'],
    ['profile', 'set', 'work', '--model', 'sonnet', '--no-bundled-plugin', '--strict-mcp'],
    ['workspace', 'add', 'repo', f.cwd, '--profile', 'work'],
    ['workspace', 'use', 'repo'],
    [
      'mcp',
      'add',
      'remote',
      '--profile',
      'work',
      '--transport',
      'http',
      '--url',
      'https://example.invalid/mcp',
    ],
  ]) {
    const result = run(f, args);
    assert.equal(result.status, 0, result.stderr);
  }
  const result = run(f, ['chat', '--print']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.args[data.args.indexOf('--permission-mode') + 1], 'plan');
  assert.equal(data.args[data.args.indexOf('--model') + 1], 'sonnet');
  assert.equal(data.mcp.mcpServers.remote.type, 'http');
  assert.deepEqual(data.plugins, []);
  assert.ok(data.args.includes('--strict-mcp-config'));
  await assert.rejects(access(data.args[data.args.indexOf('--mcp-config') + 1]), {
    code: 'ENOENT',
  });
});

test('setting an unrelated profile field does not reset boolean settings', async (t) => {
  const f = await fixture(t);
  assert.equal(
    run(f, ['profile', 'set', 'default', '--strict-mcp', '--no-bundled-plugin']).status,
    0,
  );
  assert.equal(run(f, ['profile', 'set', 'default', '--model', 'sonnet']).status, 0);
  const profile = (await f.store.read()).profiles.default;
  assert.equal(profile.strictMcp, true);
  assert.equal(profile.bundledPlugin, false);
});

test('sessions can be listed, renamed and resumed using their short IDs', async (t) => {
  const f = await fixture(t);
  assert.equal(run(f, ['chat', '--print', '--name', 'First']).status, 0);
  const listing = run(f, ['sessions', 'list', '--json']);
  const [record] = JSON.parse(listing.stdout);
  const short = record.id.slice(0, 8);
  assert.equal(run(f, ['sessions', 'rename', short, 'Next']).status, 0);
  const resume = run(f, ['sessions', 'resume', short, '--print']);
  assert.equal(resume.status, 0, resume.stderr);
  assert.ok(JSON.parse(resume.stdout).args.includes('--resume'));
  assert.equal((await f.sessions.list())[0].name, 'Next');
  assert.equal(run(f, ['sessions', 'forget', short]).status, 0);
  assert.deepEqual(await f.sessions.list(), []);
});

test('independent CLI processes do not lose concurrent configuration updates', async (t) => {
  const f = await fixture(t);
  await Promise.all(
    Array.from({ length: 5 }, (_, index) =>
      execFileAsync(process.execPath, [cli, 'workspace', 'add', `repo-${index}`, f.cwd], {
        cwd: f.cwd,
        env: f.env,
        timeout: 20_000,
      }),
    ),
  );
  assert.equal(Object.keys((await f.store.read()).workspaces).length, 5);
});

test('native escape hatch forwards commands without managed flags or session records', async (t) => {
  const f = await fixture(t);
  const result = run(f, ['native', '--', 'auth', 'status']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).loggedIn, true);
  await assert.rejects(access(f.home), { code: 'ENOENT' });
});

test('doctor verifies native executable and auth without exposing raw auth data', async (t) => {
  const f = await fixture(t);
  const result = run(f, ['doctor', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const checks = JSON.parse(result.stdout);
  assert.equal(checks.find((check) => check.name === 'Authentication').status, 'ok');
  assert.doesNotMatch(result.stdout, /"loggedIn"/);
});

test('bad flags, absent executables and non-interactive chat fail clearly', async (t) => {
  const f = await fixture(t);
  assert.notEqual(run(f, ['chat', '--not-an-option']).status, 0);
  assert.match(run(f, ['chat']).stderr, /Interactive chat needs a terminal/);
  assert.match(
    run(f, ['workspace', 'list', '--', '--model', 'sonnet']).stderr,
    /supported by chat/,
  );
  f.env.SUPERCLAUDE_BIN = `${f.cwd}\\missing.exe`;
  const result = run(f, ['chat', '--print']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /executable does not exist/);
  await assert.rejects(access(f.home), { code: 'ENOENT' });
});
