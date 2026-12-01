import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { NativeTerminal } from '../dist/terminal-host.js';
import { SessionStore } from '../dist/sessions.js';
import { ConfigStore } from '../dist/storage.js';
import { stateHome } from '../dist/paths.js';
import { resolveClaude } from '../dist/process.js';
import { readEngineUpdate } from '../dist/engine-update.js';
import { deleteSession, listSessions } from '@anthropic-ai/claude-agent-sdk';

if (process.platform !== 'win32') throw new Error('The terminal smoke test requires Windows.');
const project = fileURLToPath(new URL('../', import.meta.url));
const target = await resolveClaude((await new ConfigStore(stateHome()).read()).claudePath);
const root = await mkdtemp(path.join(tmpdir(), 'superclaude-native-terminal-'));
const home = path.join(root, 'state');
await new ConfigStore(home).update((config) => {
  config.claudePath = target.source;
});
const marker = path.join(root, 'stops.jsonl');
const settings = path.join(root, 'settings.json');
const environment = {
  ...process.env,
  SUPERCLAUDE_BIN: target.source,
  SUPERCLAUDE_HOME: home,
  SCC_TERMINAL_MARKER: marker,
};
await writeFile(marker, '');
await writeFile(
  settings,
  JSON.stringify({
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: 'command',
              command: `"${process.execPath}" "${path.join(project, 'test', 'fixtures', 'stop-marker.mjs')}"`,
              timeout: 10,
            },
          ],
        },
      ],
      Stop: [
        {
          hooks: [
            {
              type: 'command',
              command: `"${process.execPath}" "${path.join(project, 'test', 'fixtures', 'stop-marker.mjs')}"`,
              timeout: 10,
            },
          ],
        },
      ],
    },
  }),
);
const seed = new NativeTerminal(
  { command: process.execPath, prefixArgs: [], source: process.execPath },
  [
    path.join(project, 'dist', 'cli.js'),
    '--integration',
    '--strict-mcp',
    '--no-github',
    '--tools',
    '',
    '--name',
    'Earlier local conversation',
    '--model',
    'sonnet',
    '--effort',
    'low',
    '/scc:help',
    '--',
    '--setting-sources',
    '',
    '--settings',
    settings,
  ],
  root,
  environment,
  120,
  35,
);
let seedOutput = '',
  seedClosed;
seed.on('data', (data) => {
  seedOutput += data;
});
seed.on('diagnostic', (data) => {
  seedOutput += data;
});
seed.exited.then((result) => {
  seedClosed = result;
});
let earlier;
let seedFailed = false;
try {
  let trusted = false;
  const deadline = Date.now() + 90000;
  while (true) {
    const text = stripVTControlCharacters(seedOutput)
      .replace(/[^a-z]/gi, '')
      .toLowerCase();
    if (text.includes('localcommandsnomodelturns')) break;
    if (seedClosed || Date.now() > deadline)
      throw new Error(`Seed session failed: ${seedOutput.slice(-2200)}`);
    if (!trusted && text.includes('yesitrustthisfolder') && text.includes('entertoconfirm')) {
      trusted = true;
      await sleep(250);
      if (text.includes('noexityesitrustthisfolder')) {
        seed.write('\x1b[B');
        await sleep(250);
      }
      seed.write('\r');
    }
    await sleep(100);
  }
  earlier = { session_id: (await new SessionStore(home, null).list())[0].id };
  await sleep(500);
  seed.write('/exit\r');
  const timeout = setTimeout(() => seed.stop(), 20000);
  try {
    assert.equal((await seed.exited).code, 0);
  } finally {
    clearTimeout(timeout);
  }
} catch (error) {
  seedFailed = true;
  throw error;
} finally {
  seed.stop();
  await seed.exited;
  if (seedFailed) {
    for (const row of await listSessions({ dir: root, includeWorktrees: false }))
      if (row.cwd === root) await deleteSession(row.sessionId, { dir: root });
    await rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  }
}
await writeFile(marker, '');
const terminal = new NativeTerminal(
  { command: process.execPath, prefixArgs: [], source: process.execPath },
  [
    path.join(project, 'dist', 'cli.js'),
    '--no-github',
    '--strict-mcp',
    '--tools',
    '',
    '--permission-mode',
    'default',
    '--name',
    'SuperClaudeCode terminal verification',
    '--model',
    'opus',
    '--effort',
    'high',
    '/scc:auto on',
    '--',
    '--setting-sources',
    '',
    '--settings',
    settings,
  ],
  root,
  environment,
  120,
  35,
);
let output = '';
let diagnostics = '';
let terminalClosed;
terminal.exited.then((result) => {
  terminalClosed = result;
});
terminal.on('data', (data) => {
  output += data;
});
terminal.on('diagnostic', (data) => {
  diagnostics += data;
});
const lifecycle = async () =>
  (await readFile(marker, 'utf8'))
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const stops = async () => (await lifecycle()).filter((event) => event.event === 'Stop');
const starts = async () => (await lifecycle()).filter((event) => event.event === 'SessionStart');
const plainScreen = (value) =>
  stripVTControlCharacters(value)
    .replace(/[^a-z]/gi, '')
    .toLowerCase();
const screenText = () => plainScreen(output);
const sinceMode = (mode) => {
  const screen = screenText();
  const boundary = `native${mode}permissionmode`;
  const index = screen.lastIndexOf(boundary);
  return index < 0 ? '' : screen.slice(index + boundary.length);
};
const wait = async (predicate, timeout = 90000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    if (terminalClosed)
      throw new Error(
        `Terminal exited ${terminalClosed.code}: ${diagnostics}\n${output.slice(-2500)}`,
      );
    await sleep(100);
  }
  throw new Error(
    `Native terminal did not reach the expected state. ${diagnostics}\n${output.slice(-1800)}`,
  );
};
const submit = async (text) => {
  await sleep(500);
  terminal.write(text);
  await sleep(250);
  terminal.write('\r');
};
const openPicker = async () => {
  const offset = output.length;
  await sleep(500);
  terminal.write('/scc:resu');
  await sleep(250);
  terminal.write('\t');
  await sleep(250);
  terminal.write('\r');
  await wait(() => output.slice(offset).includes('[ACTIVE]'), 20000);
};
try {
  let trustAnswered = false;
  await wait(async () => {
    const screen = screenText();
    if (
      !trustAnswered &&
      screen.includes('yesitrustthisfolder') &&
      screen.includes('entertoconfirm')
    ) {
      trustAnswered = true;
      await sleep(250);
      terminal.write(screen.includes('noexityesitrustthisfolder') ? '\x1b[B\r' : '\r');
    }
    return (await starts()).length >= 2;
  });
  const sessions = new SessionStore(home);
  const session = (await sessions.list({ dir: root })).find((row) => row.id !== earlier.session_id);
  assert.ok(session);
  const choose = async (from, to) => {
    const rows = await sessions.list({ dir: root, includeProgrammatic: false });
    const current = rows.findIndex((row) => row.id === from);
    const next = rows.findIndex((row) => row.id === to);
    assert.ok(current >= 0 && next >= 0);
    const distance = next - current;
    terminal.write((distance > 0 ? '\x1b[B' : '\x1b[A').repeat(Math.abs(distance)) + '\r');
  };
  await wait(() => sinceMode('auto').includes('automodeon'));
  assert.equal((await sessions.read(session.id)).permissionMode, 'auto');
  let noOpOffset = output.length;
  await submit('/scc:auto on');
  await wait(() => plainScreen(output.slice(noOpOffset)).includes('alreadyonnorestartneeded'));
  assert.equal((await starts()).length, 2);
  assert.equal((await sessions.read(session.id)).launches, 2);
  await submit('/scc:auto off');
  await wait(async () => (await starts()).length >= 3);
  await wait(() => sinceMode('default').includes('forshortcuts'));
  assert.ok(!sinceMode('default').includes('automodeon'));
  assert.equal((await sessions.read(session.id)).permissionMode, 'default');
  noOpOffset = output.length;
  await submit('/scc:auto off');
  await wait(() => plainScreen(output.slice(noOpOffset)).includes('alreadyoffnorestartneeded'));
  assert.equal((await starts()).length, 3);
  assert.equal((await sessions.read(session.id)).launches, 3);
  assert.ok((await lifecycle()).every((event) => event.sessionId === session.id));
  console.log(
    'PASS native auto on/off, live-mode no-ops without restart, and preserved conversation identity',
  );
  await submit('/effort max');
  await wait(async () => (await sessions.configuration(session.id))?.profile.effort === 'max');
  assert.equal((await starts()).length, 3);

  await openPicker();
  terminal.write('x');
  await wait(() => output.includes('Active sessions cannot be deleted.'));
  terminal.write('\x1b');
  await sleep(500);
  assert.equal((await sessions.read(session.id)).launches, 3);
  console.log('PASS native menu autocomplete, real picker, active deletion guard and cancellation');

  if (process.argv.includes('--with-update')) {
    const notificationOffset = output.length;
    await submit('/scc:update');
    await wait(async () => Boolean(await readEngineUpdate(home)));
    assert.equal((await sessions.read(session.id)).status, 'running');
    assert.equal((await sessions.read(session.id)).launches, 3);
    await wait(async () => {
      const state = await readEngineUpdate(home);
      if (state?.status === 'failed') throw new Error(`Native update failed: ${state.error}`);
      return state?.status === 'ready' || state?.status === 'current';
    }, 180000);
    if ((await readEngineUpdate(home)).status === 'current') {
      await wait(() =>
        plainScreen(output.slice(notificationOffset)).includes(
          'alreadyuptodatenoupdateorrestartisneeded',
        ),
      );
      console.log('PASS current runtime avoids a download and redundant restart advice');
    } else {
      await wait(() =>
        plainScreen(output.slice(notificationOffset)).includes('claudecodeisreadyrunsccrestart'),
      );
      console.log(
        `PASS background update to ${(await readEngineUpdate(home)).version}, visible ready notification, and uninterrupted conversation`,
      );
    }
  }
  await submit('/scc:restart');
  await wait(async () => (await starts()).length >= 4);
  assert.equal((await starts()).at(-1).sessionId, session.id);
  assert.equal((await sessions.read(session.id)).permissionMode, 'default');
  assert.equal((await sessions.read(session.id)).name, session.name);
  assert.equal((await sessions.configuration(session.id)).profile.effort, 'max');
  console.log('PASS native restart preserves the session ID, name and permission mode');

  await openPicker();
  await choose(session.id, earlier.session_id);
  await wait(async () => (await starts()).at(-1)?.sessionId === earlier.session_id);
  assert.match((await sessions.configuration(earlier.session_id)).profile.model, /sonnet/);
  assert.equal((await sessions.configuration(earlier.session_id)).profile.effort, 'low');
  assert.notEqual((await sessions.read(session.id)).status, 'running');
  await openPicker();
  await choose(earlier.session_id, session.id);
  await wait(async () => (await starts()).at(-1)?.sessionId === session.id);
  assert.equal((await sessions.read(session.id)).status, 'running');
  assert.notEqual((await sessions.read(earlier.session_id)).status, 'running');
  assert.match((await sessions.configuration(session.id)).profile.model, /opus/);
  assert.equal((await sessions.configuration(session.id)).profile.effort, 'max');
  assert.equal((await stops()).length, 0, 'A local command unexpectedly started an agent turn.');
  assert.ok(
    !output.includes('$.process.run'),
    'A restart leaked an aborted-command error into the conversation.',
  );
  console.log('PASS real session switching and return, without an agent response or Stop event');
  const startsBeforeAuto = (await starts()).length;
  await submit('/scc:auto on');
  await wait(
    async () =>
      (await starts()).length > startsBeforeAuto &&
      (await sessions.read(session.id)).permissionMode === 'auto' &&
      (await sessions.configuration(session.id))?.profile.permissionMode === 'auto',
  );
  await wait(() => sinceMode('auto').includes('automodeon'));
  await sleep(500);
  terminal.write('\x03');
  await sleep(500);
  terminal.write('\x03');
  const exit = await terminal.exited;
  assert.ok(
    [0, 130].includes(exit.code),
    `Exit ${exit.code}: ${diagnostics}\n${output.slice(-2500)}`,
  );
  console.log('PASS clean terminal shutdown');
  const resumed = spawnSync(
    process.execPath,
    [
      path.join(project, 'dist', 'cli.js'),
      '--resume',
      session.id,
      '--print',
      '--output-format',
      'stream-json',
      '--verbose',
      '/scc:status',
    ],
    { cwd: root, env: environment, encoding: 'utf8', timeout: 45000 },
  );
  assert.equal(resumed.status, 0, resumed.stderr);
  const events = resumed.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const initialization = events.find(
    (event) => event.type === 'system' && event.subtype === 'init',
  );
  assert.equal(initialization.permissionMode, 'auto');
  assert.match(initialization.model, /opus/);
  const response = events.findLast((event) => event.type === 'result');
  assert.equal(response.num_turns, 0);
  assert.match(response.result, /max/);
  console.log(
    'PASS fresh CLI resume retains native auto mode, model, effort and launch configuration',
  );
} finally {
  terminal.stop();
  await terminal.exited;
  for (const row of await listSessions({ dir: root, includeWorktrees: false }))
    if (row.cwd === root) await deleteSession(row.sessionId, { dir: root });
  await rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
}
