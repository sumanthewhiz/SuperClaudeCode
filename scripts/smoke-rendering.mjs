import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { NativeTerminal } from '../dist/terminal-host.js';
import { ConfigStore } from '../dist/storage.js';
import { stateHome } from '../dist/paths.js';
import { resolveClaude } from '../dist/process.js';
import { readScreen, screenEnvironment } from '../test/screen-helpers.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
if (process.platform !== 'win32') throw new Error('Rendering verification requires Windows.');
const target = await resolveClaude((await new ConfigStore(stateHome()).read()).claudePath);
const root = await mkdtemp(path.join(os.tmpdir(), 'scc-rendering-'));
const screen = screenEnvironment(root);
const fullscreen = process.argv.includes('--fullscreen');
const recordOnly = process.argv.includes('--record-only');
const direct = process.argv.includes('--direct');
const settings = path.join(root, 'settings.json');
await writeFile(settings, JSON.stringify({ tui: fullscreen ? 'fullscreen' : 'default' }));
const terminal = new NativeTerminal(
  { command: process.execPath, prefixArgs: [], source: process.execPath },
  [
    path.join(project, 'test', 'fixtures', 'screen-driver.mjs'),
    path.join(project, 'dist', 'cli.js'),
    ...(direct ? ['--native-terminal'] : []),
    '--no-github',
    '--strict-mcp',
    '--permission-mode',
    'default',
    '--name',
    'Rendering verification',
    '/scc:help',
    '--',
    '--setting-sources',
    '',
    '--settings',
    settings,
  ],
  root,
  {
    ...process.env,
    ...screen,
    SUPERCLAUDE_BIN: target.source,
    SUPERCLAUDE_HOME: path.join(root, 'state'),
    CLAUDE_CODE_NO_FLICKER: fullscreen ? '1' : '0',
  },
  120,
  35,
);
let output = '';
let closed;
terminal.on('data', (data) => {
  output += data;
});
terminal.on('diagnostic', (data) => {
  output += data;
});
terminal.exited.then((result) => {
  closed = result;
});
const normalized = () =>
  stripVTControlCharacters(output)
    .replace(/[^a-z]/gi, '')
    .toLowerCase();
const wait = async (condition, timeout = 30000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await condition()) return;
    if (closed) throw new Error(`Terminal exited ${closed.code}: ${output.slice(-2000)}`);
    await sleep(100);
  }
  throw new Error(`Timed out: ${output.slice(-2000)}`);
};
const snapshot = async (label) => {
  await sleep(500);
  const state = await readScreen(screen);
  if (recordOnly) console.log(`${label} ${JSON.stringify(state)}`);
  return state.lines;
};
const menu = async (command, description) => {
  terminal.write('\x15');
  for (const character of command) {
    terminal.write(character);
    await sleep(60);
  }
  const lines = await snapshot(command);
  const row = lines.find((line) => line.includes(description));
  if (!recordOnly) {
    assert.ok(row, `Missing menu entry ${command}:\n${lines.join('\n')}`);
    assert.equal(
      row.slice(row.indexOf('/'), row.indexOf(description)).trim(),
      command,
      lines.join('\n'),
    );
  }
  terminal.write('\x15');
};
try {
  let trusted = false;
  await wait(async () => {
    const text = normalized();
    if (!trusted && text.includes('yesitrustthisfolder') && text.includes('entertoconfirm')) {
      trusted = true;
      await sleep(250);
      terminal.write(text.includes('noexityesitrustthisfolder') ? '\x1b[B\r' : '\r');
    }
    return text.includes('localcommandsnomodelturns');
  }, 90000);
  await snapshot('initial');
  await menu('/exit', 'Exit the CLI');
  await menu('/scc:auto', '(scc)');
  for (let attempt = 0; attempt < (direct ? 0 : 3); attempt++) {
    const offset = output.length;
    terminal.write('/scc:resume');
    await sleep(250);
    terminal.write('\r');
    await wait(() => output.slice(offset).includes('SuperClaudeCode - Resume session'));
    await snapshot('picker');
    terminal.write('\x1b');
    const restored = await snapshot('after Esc');
    if (!recordOnly) {
      assert.ok(!restored.some((line) => line.includes('Resume session')), restored.join('\n'));
      assert.ok(
        restored.some((line) => /shortcuts|for agents|Rendering verification/.test(line)),
        restored.join('\n'),
      );
    }
    await menu('/exit', 'Exit the CLI');
  }
  console.log(
    `${recordOnly ? 'RECORDED' : 'PASS'} ${fullscreen ? 'fullscreen' : 'classic'} rendered menus, Esc, repeated picker cancellation and screen restoration`,
  );
} finally {
  terminal.stop();
  await terminal.exited;
  await rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
}
