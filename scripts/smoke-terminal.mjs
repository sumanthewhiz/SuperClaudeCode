import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { NativeTerminal } from '../dist/terminal-host.js';
import { SessionStore } from '../dist/sessions.js';

if (process.platform !== 'win32') throw new Error('The terminal smoke test requires Windows.');
const project = fileURLToPath(new URL('../', import.meta.url));
const root = await mkdtemp(path.join(tmpdir(), 'superclaude-native-terminal-'));
const home = path.join(root, 'state');
const marker = path.join(root, 'stops.jsonl');
const settings = path.join(root, 'settings.json');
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
const terminal = new NativeTerminal(
  { command: process.execPath, prefixArgs: [], source: process.execPath },
  [
    path.join(project, 'dist', 'cli.js'),
    '--no-github',
    '--no-plugins',
    '--tools',
    '',
    '--permission-mode',
    'default',
    '--name',
    'SuperClaudeCode terminal verification',
    'Reply with exactly TERMINAL_READY. Do not use tools.',
    '--',
    '--setting-sources',
    '',
    '--settings',
    settings,
  ],
  root,
  { ...process.env, SUPERCLAUDE_HOME: home, SCC_TERMINAL_MARKER: marker },
  120,
  35,
);
let output = '';
let diagnostics = '';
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
    await sleep(100);
  }
  throw new Error(
    `Native terminal did not reach the expected state. ${diagnostics}\n${output.slice(-1800)}`,
  );
};
try {
  let trustAnswered = false;
  await wait(async () => {
    const screen = screenText();
    if (!trustAnswered && screen.includes('yesitrustthisfolder')) {
      trustAnswered = true;
      terminal.write('\r');
    }
    return (await stops()).length >= 1;
  });
  const sessions = new SessionStore(home);
  const [session] = await sessions.list();
  assert.ok(session);
  assert.equal((await starts()).length, 1);
  terminal.write('/scc auto on\r');
  await wait(async () => (await starts()).length >= 2 && sinceMode('auto').includes('automodeon'));
  assert.equal((await sessions.read(session.id)).permissionMode, 'auto');
  terminal.write('/scc auto off\r');
  await wait(
    async () => (await starts()).length >= 3 && sinceMode('default').includes('forshortcuts'),
  );
  assert.ok(!sinceMode('default').includes('automodeon'));
  assert.equal((await sessions.read(session.id)).permissionMode, 'default');
  assert.ok((await lifecycle()).every((event) => event.sessionId === session.id));
  assert.equal((await stops()).length, 1);
  terminal.write('\x03');
  await sleep(500);
  terminal.write('\x03');
  assert.ok([0, 130].includes((await terminal.exited).code));
  console.log(
    'PASS real native terminal, same-session auto on/off, and preserved conversation identity',
  );
} finally {
  terminal.stop();
  await terminal.exited;
  await rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
}
