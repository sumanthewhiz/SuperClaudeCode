import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { deleteSession, getSessionInfo, listSessions } from '@anthropic-ai/claude-agent-sdk';
import { NativeTerminal } from '../dist/terminal-host.js';
import { ConfigStore } from '../dist/storage.js';
import { SessionStore } from '../dist/sessions.js';
import { stateHome, bundledPluginPath } from '../dist/paths.js';
import { capture, resolveClaude } from '../dist/process.js';
import { latestClaudeVersion, readEngineUpdate } from '../dist/engine-update.js';
import { readScreen, screenEnvironment } from '../test/screen-helpers.mjs';

if (process.platform !== 'win32') throw new Error('This live check requires Windows.');
const project = fileURLToPath(new URL('../', import.meta.url));
const target = await resolveClaude((await new ConfigStore(stateHome()).read()).claudePath);
const version = (await capture(target, ['--version'], project)).stdout.match(/\d+\.\d+\.\d+/)[0];
assert.equal(
  version,
  await latestClaudeVersion(),
  'Use the current official Claude release for this no-op update check.',
);
const root = await mkdtemp(path.join(os.tmpdir(), 'scc-session-sync-'));
const home = path.join(root, 'state');
const store = new ConfigStore(home);
await store.update((config) => {
  config.claudePath = target.source;
  config.profiles.default.github = false;
  config.profiles.default.strictMcp = true;
});
const sessions = new SessionStore(home);
const nativeId = randomUUID();
const nativeTitle = 'Native renamed conversation';
const wrapperTitle = 'SCC conversation renamed natively';
const screen = screenEnvironment(root);
const marker = path.join(root, 'lifecycle.jsonl');
const settings = path.join(root, 'settings.json');
await writeFile(marker, '');
const hook = {
  hooks: [
    {
      type: 'command',
      command: `"${process.execPath}" "${path.join(project, 'test', 'fixtures', 'stop-marker.mjs')}"`,
      timeout: 10,
    },
  ],
};
await writeFile(settings, JSON.stringify({ hooks: { SessionStart: [hook], Stop: [hook] } }));
const env = {
  ...process.env,
  ...screen,
  SUPERCLAUDE_BIN: target.source,
  SUPERCLAUDE_HOME: home,
  SUPERCLAUDE_NODE: process.execPath,
  SUPERCLAUDE_ENTRY: path.join(project, 'dist', 'cli.js'),
  SUPERCLAUDE_COMMAND_SCRIPT: path.join(bundledPluginPath, 'scripts', 'local-command.cjs'),
  SCC_TERMINAL_MARKER: marker,
};
const normalize = (text) =>
  stripVTControlCharacters(text)
    .replace(/[^a-z0-9]/gi, '')
    .toLowerCase();
let terminal;
let output = '';
let closed;
const wait = async (check, timeout = 60000) => {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await check()) return;
    if (closed) throw new Error(`Terminal exited ${closed.code}: ${output.slice(-2200)}`);
    await sleep(150);
  }
  throw new Error(`Timed out: ${output.slice(-3000)}`);
};
const launch = (args) => {
  output = '';
  closed = undefined;
  terminal = new NativeTerminal(
    { command: process.execPath, prefixArgs: [], source: process.execPath },
    [
      path.join(project, 'test', 'fixtures', 'screen-driver.mjs'),
      path.join(project, 'dist', 'cli.js'),
      ...args,
    ],
    root,
    env,
    130,
    38,
  );
  terminal.on('data', (data) => {
    output += data;
  });
  terminal.on('diagnostic', (data) => {
    output += data;
  });
  terminal.exited.then((result) => {
    closed = result;
  });
};
const ready = async () => {
  let trusted = false;
  await wait(async () => {
    const text = normalize(output);
    if (!trusted && text.includes('yesitrustthisfolder') && text.includes('entertoconfirm')) {
      trusted = true;
      terminal.write(text.includes('noexityesitrustthisfolder') ? '\x1b[B\r' : '\r');
    }
    return text.includes('localcommandsnomodelturns');
  }, 90000);
};
const submit = async (text) => {
  await sleep(500);
  terminal.write(text);
  await sleep(200);
  terminal.write('\r');
};
const lines = async () => (await readScreen(screen)).lines;
const picker = async () => {
  await submit('/scc:resume');
  await wait(async () => (await lines()).some((line) => /\[(?:ACTIVE|inactive)\]/.test(line)));
};
const select = async (id) => {
  const rows = await lines();
  const selected = rows.findIndex((line) => /^\s*> \[/.test(line));
  const desired = rows.findIndex(
    (line) => /\[(?:ACTIVE|inactive)\]/.test(line) && line.includes(id.slice(0, 8)),
  );
  assert.ok(selected >= 0 && desired >= 0, rows.join('\n'));
  const distance = desired - selected;
  if (distance) terminal.write((distance > 0 ? '\x1b[B' : '\x1b[A').repeat(Math.abs(distance)));
  await wait(async () =>
    (await lines()).some((line) => /^\s*> \[/.test(line) && line.includes(id.slice(0, 8))),
  );
};
const quit = async () => {
  await submit('/exit');
  await wait(() => Boolean(closed));
  assert.equal(closed.code, 0, output.slice(-2200));
};
try {
  launch([
    'native',
    '--',
    '--session-id',
    nativeId,
    '--name',
    'Native original conversation',
    '--permission-mode',
    'default',
    '--tools',
    '',
    '--strict-mcp-config',
    '--mcp-config',
    '{"mcpServers":{}}',
    '--plugin-dir',
    bundledPluginPath,
    '--setting-sources',
    '',
    '/scc:help',
  ]);
  await ready();
  await submit(`/rename ${nativeTitle}`);
  await wait(
    async () => (await getSessionInfo(nativeId, { dir: root }))?.customTitle === nativeTitle,
  );
  await assert.rejects(readFile(sessions.file(nativeId)), { code: 'ENOENT' });
  await quit();
  console.log('PASS native-only conversation and native rename, without an SCC catalog record');

  launch([
    '--no-github',
    '--strict-mcp',
    '--permission-mode',
    'default',
    '--tools',
    '',
    '--name',
    'SCC original conversation',
    '/scc:help',
    '--',
    '--setting-sources',
    '',
    '--settings',
    settings,
  ]);
  await ready();
  const current = (await sessions.list({ dir: root })).find((row) => row.id !== nativeId);
  assert.ok(current);
  await submit(`/rename ${wrapperTitle}`);
  await wait(
    async () => (await getSessionInfo(current.id, { dir: root }))?.customTitle === wrapperTitle,
  );
  await picker();
  let rendered = (await lines()).join('\n');
  assert.ok(rendered.includes(nativeTitle) && rendered.includes(wrapperTitle), rendered);
  assert.ok(!rendered.includes('SCC original conversation'));
  terminal.write('\x1b');
  await sleep(500);
  await submit('/resume');
  await wait(async () => (await lines()).some((line) => line.includes(nativeTitle)));
  terminal.write('\x1b');
  await sleep(500);
  console.log('PASS native /resume and /scc:resume use the same live titles and catalog');

  await submit(`/resume ${nativeId}`);
  await wait(async () => {
    try {
      return (await sessions.read(nativeId)).launches === 1 && (await sessions.isActive(nativeId));
    } catch {
      return false;
    }
  });
  await sleep(1000);
  await picker();
  await select(current.id);
  terminal.write('\r');
  await wait(
    async () =>
      (await sessions.read(current.id)).launches === 2 && (await sessions.isActive(current.id)),
  );
  await sleep(1000);
  assert.equal((await sessions.read(current.id)).name, wrapperTitle);
  console.log(
    'PASS native resume selection uses the controller and returns to the same SCC session',
  );

  await picker();
  await select(nativeId);
  terminal.write('x');
  await wait(async () => (await lines()).some((line) => line.includes('Permanently delete')));
  terminal.write('y');
  await wait(async () => (await getSessionInfo(nativeId, { dir: root })) === undefined);
  await wait(async () =>
    (await lines()).some((line) => line.includes('Session and local Claude history deleted.')),
  );
  assert.equal(await sessions.configuration(nativeId), undefined);
  await assert.rejects(readFile(sessions.file(nativeId)), { code: 'ENOENT' });
  terminal.write('\x1b');
  await sleep(500);
  await submit('/resume');
  await sleep(1000);
  rendered = (await lines()).join('\n');
  assert.ok(!rendered.includes(nativeTitle), rendered);
  assert.ok(!(await listSessions({ dir: root })).some((row) => row.sessionId === nativeId));
  terminal.write('\x1b');
  await sleep(500);
  console.log('PASS confirmed deletion removes the conversation from both native and SCC lists');

  const launches = (await sessions.read(current.id)).launches;
  let offset = output.length;
  await submit('/scc:update');
  await wait(async () => (await readEngineUpdate(home))?.status === 'current');
  await wait(() =>
    normalize(output.slice(offset)).includes('alreadyuptodatenoupdateorrestartisneeded'),
  );
  assert.equal((await sessions.read(current.id)).launches, launches);
  assert.equal((await readEngineUpdate(home)).log, undefined);
  assert.ok(!output.slice(offset).includes('Run /scc:restart'));
  console.log('PASS same-version update does not download, restart or advertise a restart');

  offset = output.length;
  await submit('/scc:restart');
  await wait(() =>
    normalize(output.slice(offset)).includes(
      `restartcompleterestoredsession${current.id.slice(0, 8)}`,
    ),
  );
  assert.equal((await sessions.read(current.id)).launches, launches + 1);
  assert.equal((await sessions.read(current.id)).name, wrapperTitle);
  assert.equal(await sessions.isActive(current.id), true);
  const lifecycle = (await readFile(marker, 'utf8'))
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.ok(
    lifecycle.every((event) => event.event !== 'Stop'),
    'A management command triggered a model turn.',
  );
  console.log('PASS restart success is visible after restoring the same session and native name');
  await quit();
} finally {
  if (terminal) {
    terminal.stop();
    await terminal.exited;
  }
  for (const row of await listSessions({ dir: root, includeWorktrees: false })) {
    if (row.cwd === root) await deleteSession(row.sessionId, { dir: root });
  }
  await rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
}
