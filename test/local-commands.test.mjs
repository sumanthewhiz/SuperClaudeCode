import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { test } from 'node:test';
import { register } from '../plugins/superclaude/hooks/commands.js';
import { splitCommandArguments } from '../dist/local-commands.js';
import { readEngineUpdate, runEngineUpdate, startEngineUpdate } from '../dist/engine-update.js';
import { supportsLocalCommands } from '../dist/process.js';
import { atomicJson } from '../dist/storage.js';
import { fixture, cli, project } from './helpers.mjs';

test('all management commands terminate in local code; AI skills and native commands pass through', async () => {
  let handler;
  register((name, callback) => {
    assert.equal(name, 'command.run');
    handler = callback;
  });
  const invocations = [];
  const api = {
    session: { surfaces: async () => [] },
    env: { get: async (name) => (name === 'SUPERCLAUDE_NODE' ? 'node.exe' : 'local-command.cjs') },
    process: {
      run: async (argv) => {
        invocations.push(argv);
        return { exitCode: 0, stdout: 'LOCAL_OK\n', stderr: '' };
      },
    },
  };
  const next = () => {
    throw new Error('A local command reached prompt expansion.');
  };
  for (const command of [
    'resume',
    'auto',
    'help',
    'status',
    'workspaces',
    'profiles',
    'sessions',
    'tools',
    'agents',
    'jobs',
    'configure',
    'update',
    'restart',
  ]) {
    const result = await handler(
      api,
      { command: `scc:${command}`, args: 'exact user arguments' },
      next,
    );
    assert.deepEqual(result, { text: 'LOCAL_OK', isTextDisplayOnly: true, exitCode: 0 });
    assert.deepEqual(invocations.at(-1), [
      'node.exe',
      'local-command.cjs',
      command,
      'exact user arguments',
    ]);
  }
  for (const command of ['scc:review', 'scc:handoff', 'scc:workspace', 'help', 'compact']) {
    assert.equal(await handler(api, { command }, () => 'native'), 'native');
  }
  api.process.run = async () => {
    throw new Error('Local execution failed');
  };
  assert.match(
    (await handler(api, { command: 'scc:status', args: '' }, next)).text,
    /Local execution failed/,
  );
});

test('terminal controls finish the local command before closing its native process', async () => {
  let handler;
  register((_name, callback) => {
    handler = callback;
  });
  let deferred;
  let invoked = false;
  const notices = [];
  const api = {
    env: { get: async (name) => (name === 'SUPERCLAUDE_NODE' ? 'node.exe' : 'local-command.cjs') },
    session: { surfaces: async () => ['terminal'] },
    clock: {
      after: (_delay, callback) => {
        deferred = callback;
      },
    },
    process: {
      run: async () => {
        invoked = true;
        throw new Error('process aborted');
      },
    },
    ui: { toast: (text) => notices.push(text) },
  };
  const prepared = await handler(api, { command: 'scc:auto', args: 'on' }, () => {
    throw new Error('Prompt expansion must not run.');
  });
  assert.ok(prepared.text.length, 'A first local command must create resumable native history.');
  assert.equal(prepared.isTextDisplayOnly, true);
  assert.equal(invoked, false);
  await deferred();
  assert.equal(invoked, true);
  assert.deepEqual(notices, []);
  api.process.run = async () => ({
    exitCode: 1,
    stdout: '',
    stderr: 'The controller is unavailable',
  });
  await deferred();
  assert.deepEqual(notices, ['The controller is unavailable']);
});

test('configuration argument parsing preserves Windows paths and never evaluates shell syntax', () => {
  assert.deepEqual(splitCommandArguments('workspace add api "C:\\src\\my api"'), [
    'workspace',
    'add',
    'api',
    'C:\\src\\my api',
  ]);
  assert.deepEqual(splitCommandArguments('workspace add api "C:\\src\\my api\\"'), [
    'workspace',
    'add',
    'api',
    'C:\\src\\my api\\',
  ]);
  assert.deepEqual(splitCommandArguments('profile set review --model "quoted ""value"""'), [
    'profile',
    'set',
    'review',
    '--model',
    'quoted "value"',
  ]);
  assert.deepEqual(splitCommandArguments('profile set review --model "value & literal"'), [
    'profile',
    'set',
    'review',
    '--model',
    'value & literal',
  ]);
  assert.deepEqual(
    splitCommandArguments(`mcp add test --args-json '["C:\\\\tools\\\\server.mjs"]'`),
    ['mcp', 'add', 'test', '--args-json', '["C:\\\\tools\\\\server.mjs"]'],
  );
  assert.throws(() => splitCommandArguments('profile create "unfinished'), /quoted argument/);
  assert.equal(supportsLocalCommands('2.1.91 (Claude Code)'), false);
  assert.equal(supportsLocalCommands('2.1.326 (Claude Code)'), true);
  assert.equal(supportsLocalCommands('3.0.0 (Claude Code)'), true);
});

test('local configure changes only the selected store and rejects chat/native execution', async (t) => {
  const f = await fixture(t);
  const run = (name, args) =>
    spawnSync(
      process.execPath,
      [path.join(project, 'plugins', 'superclaude', 'scripts', 'local-command.cjs'), name, args],
      {
        env: { ...f.env, SUPERCLAUDE_ENTRY: cli },
        cwd: f.cwd,
        encoding: 'utf8',
        timeout: 10000,
      },
    );
  const configured = run('configure', 'profile create focused --from plan');
  assert.equal(configured.status, 0, configured.stderr);
  assert.equal((await f.store.read()).profiles.focused.permissionMode, 'plan');
  for (const args of [
    'chat "do work"',
    'native --print "do work"',
    'mcp native serve',
    'profile list -- --print',
  ]) {
    assert.notEqual(run('configure', args).status, 0);
  }
  for (const [command, args] of [
    ['auto', 'sometimes'],
    ['resume', 'unexpected'],
    ['restart', 'unexpected'],
  ]) {
    assert.notEqual(run(command, args).status, 0);
  }
  const help = run('help', '');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /no model turns/);
});

async function updateFixture(f) {
  const state = {
    id: randomUUID(),
    status: 'running',
    pid: process.pid,
    startedAt: new Date().toISOString(),
    log: path.join(f.home, 'update.log'),
  };
  await atomicJson(path.join(f.home, 'engine-update.json'), state);
  return state;
}

test('background updates deduplicate running requests and persist success or failure', async (t) => {
  const f = await fixture(t);
  const first = await updateFixture(f);
  assert.equal((await startEngineUpdate(f.store)).id, first.id);
  await runEngineUpdate(f.store, first.id, async () => ({
    executable: path.join(f.root, 'new-claude.exe'),
    version: '2.1.333',
  }));
  const ready = await readEngineUpdate(f.home);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.version, '2.1.333');
  assert.ok(ready.finishedAt);
  const before = await f.store.read();
  const second = await updateFixture(f);
  await runEngineUpdate(f.store, second.id, async () => {
    throw new Error('Download unavailable');
  });
  assert.equal((await readEngineUpdate(f.home)).status, 'failed');
  assert.match((await readEngineUpdate(f.home)).error, /Download unavailable/);
  assert.deepEqual(await f.store.read(), before);
});

test('restart refuses unfinished or failed updates before contacting the active session', async (t) => {
  const f = await fixture(t);
  const state = await updateFixture(f);
  const run = () =>
    spawnSync(
      process.execPath,
      [path.join(project, 'plugins', 'superclaude', 'scripts', 'local-command.cjs'), 'restart', ''],
      { env: { ...f.env, SUPERCLAUDE_ENTRY: cli }, cwd: f.cwd, encoding: 'utf8', timeout: 10000 },
    );
  assert.match(run().stderr, /still downloading/);
  await atomicJson(path.join(f.home, 'engine-update.json'), {
    ...state,
    status: 'failed',
    error: 'Download failed',
  });
  assert.match(run().stderr, /update failed/);
});
