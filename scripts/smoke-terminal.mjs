import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { NativeTerminal } from '../dist/terminal-host.js';
import { SessionStore } from '../dist/sessions.js';
import { ConfigStore } from '../dist/storage.js';
import { stateHome } from '../dist/paths.js';
import { resolveClaude } from '../dist/process.js';
import { readEngineUpdate } from '../dist/engine-update.js';

if (process.platform !== 'win32') throw new Error('The terminal smoke test requires Windows.');
const project = fileURLToPath(new URL('../', import.meta.url));
const target = await resolveClaude((await new ConfigStore(stateHome()).read()).claudePath);
const root = await mkdtemp(path.join(tmpdir(), 'superclaude-native-terminal-'));
const home = path.join(root, 'state');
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
const seed = spawnSync(
  process.execPath,
  [
    path.join(project, 'dist', 'cli.js'),
    '--print',
    '--integration',
    '--strict-mcp',
    '--no-github',
    '--tools',
    '',
    '--name',
    'Earlier local conversation',
    '/scc:help',
    '--',
    '--setting-sources',
    '',
    '--output-format',
    'json',
  ],
  { cwd: root, env: environment, encoding: 'utf8', timeout: 45000 },
);
assert.equal(seed.status, 0, seed.stderr);
const earlier = JSON.parse(seed.stdout);
assert.equal(earlier.num_turns, 0);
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
const screenText = () =>
  output
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[^a-z]/gi, '')
    .toLowerCase();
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
  await wait(() => output.slice(offset).includes('SuperClaudeCode - Resume session'), 15000);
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
  const session = (await sessions.list()).find((row) => row.id !== earlier.session_id);
  assert.ok(session);
  await wait(() => sinceMode('auto').includes('automodeon'));
  assert.equal((await sessions.read(session.id)).permissionMode, 'auto');
  await submit('/scc:auto off');
  await wait(async () => (await starts()).length >= 3);
  await wait(() => sinceMode('default').includes('forshortcuts'));
  assert.ok(!sinceMode('default').includes('automodeon'));
  assert.equal((await sessions.read(session.id)).permissionMode, 'default');
  assert.ok((await lifecycle()).every((event) => event.sessionId === session.id));
  console.log(
    'PASS native auto on/off from a fresh conversation, same session and actual permission modes',
  );

  await openPicker();
  terminal.write('x');
  await wait(() => output.includes('Active sessions cannot be deleted.'));
  terminal.write('\x1b');
  await sleep(500);
  assert.equal((await sessions.read(session.id)).launches, 3);
  console.log('PASS native menu autocomplete, real picker, active deletion guard and cancellation');

  if (process.argv.includes('--with-update')) {
    await submit('/scc:update');
    await wait(async () => Boolean(await readEngineUpdate(home)));
    assert.equal((await sessions.read(session.id)).status, 'running');
    assert.equal((await sessions.read(session.id)).launches, 3);
    await wait(async () => {
      const state = await readEngineUpdate(home);
      if (state?.status === 'failed') throw new Error(`Native update failed: ${state.error}`);
      return state?.status === 'ready';
    }, 180000);
    console.log(
      `PASS background official update to ${(await readEngineUpdate(home)).version}; conversation stayed active`,
    );
  }
  await submit('/scc:restart');
  await wait(async () => (await starts()).length >= 4);
  assert.equal((await starts()).at(-1).sessionId, session.id);
  assert.equal((await sessions.read(session.id)).permissionMode, 'default');
  assert.equal((await sessions.read(session.id)).name, session.name);
  console.log('PASS native restart preserves the session ID, name and permission mode');

  await openPicker();
  terminal.write('\x1b[B\r');
  await wait(async () => (await starts()).at(-1)?.sessionId === earlier.session_id);
  assert.notEqual((await sessions.read(session.id)).status, 'running');
  await openPicker();
  terminal.write('\x1b[B\r');
  await wait(async () => (await starts()).at(-1)?.sessionId === session.id);
  assert.equal((await sessions.read(session.id)).status, 'running');
  assert.notEqual((await sessions.read(earlier.session_id)).status, 'running');
  assert.equal((await stops()).length, 0, 'A local command unexpectedly started an agent turn.');
  assert.ok(
    !output.includes('$.process.run'),
    'A restart leaked an aborted-command error into the conversation.',
  );
  console.log('PASS real session switching and return, without an agent response or Stop event');
  terminal.write('\x03');
  await sleep(500);
  terminal.write('\x03');
  assert.ok([0, 130].includes((await terminal.exited).code));
  console.log('PASS clean terminal shutdown');
} finally {
  terminal.stop();
  await terminal.exited;
  await rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
}
