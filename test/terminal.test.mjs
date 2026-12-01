import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { InputRouter } from '../dist/input-router.js';
import { PickerState, pickSession } from '../dist/session-picker.js';
import { NativeTerminal, TerminalOutput } from '../dist/terminal-host.js';
import { TerminalKeys } from '../dist/terminal-keys.js';
import { fixture, cli, project, fakeClaude } from './helpers.mjs';
import { readScreen, screenEnvironment } from './screen-helpers.mjs';

test('local slash controls are intercepted but ordinary prompts and namespaced skills pass unchanged', () => {
  const router = new InputRouter();
  const ordinary = Buffer.from('Explain /scc auto on in this text\r');
  assert.deepEqual(router.feed(ordinary), [{ type: 'input', data: ordinary }]);
  assert.equal(
    router.feed(Buffer.from('/scc resume\r')).find((event) => event.type === 'command').command
      .kind,
    'resume',
  );
  const skill = Buffer.from('/scc:status\r');
  const skillEvents = router.feed(skill);
  assert.ok(!skillEvents.some((event) => event.type === 'command'));
  assert.equal(
    Buffer.concat(
      skillEvents.filter((event) => event.type === 'input').map((event) => event.data),
    ).toString(),
    skill.toString(),
  );
  const auto = router.feed(Buffer.from('/scc auto on\r')).find((event) => event.type === 'command');
  assert.deepEqual(auto.command, { kind: 'auto', enabled: true });
  const off = router.feed(Buffer.from('/scc auto off\r')).find((event) => event.type === 'command');
  assert.deepEqual(off.command, { kind: 'auto', enabled: false });
});

test('the managed terminal preserves native command discovery and autocomplete input', () => {
  const router = new InputRouter(false);
  const keys = Buffer.from('/scc:r\t\r/scc:auto on\r');
  const events = router.feed(keys);
  assert.ok(events.every((event) => event.type === 'input'));
  assert.equal(Buffer.concat(events.map((event) => event.data)).toString(), keys.toString());
});

test('native input is forwarded immediately, including standalone Esc and split escape sequences', () => {
  const router = new InputRouter(false);
  for (const input of ['\x1b', '[A', '\x1b[200~', 'pasted text', '\x1b[201~', '\x1b[27u', '\r']) {
    const data = Buffer.from(input);
    assert.deepEqual(router.feed(data), [{ type: 'input', data }]);
  }
});

test('terminal output preserves fragmented Unicode and complete control sequences', () => {
  const decoder = new TerminalOutput();
  const source = Buffer.from(
    'hello \u{1f642}\x1b[?9001h\x1b[?1049h\x1b[4;12Htext\x1b]8;;https://example.invalid\x1b\\link\x1b]8;;\x1b\\',
  );
  const actual = Buffer.concat([...source].map((byte) => decoder.feed(Buffer.from([byte]))));
  assert.equal(actual.toString(), source.toString().replace('\x1b[?9001h', ''));
  assert.equal(decoder.alternateScreen, true);
  assert.equal(decoder.feed(Buffer.from('a\x1b[12;')).toString(), 'a');
  assert.equal(decoder.feed(Buffer.from('4H')).toString(), '\x1b[12;4H');
  decoder.feed(Buffer.from('\x1b[?1049l'));
  assert.equal(decoder.alternateScreen, false);
});

test('picker keys distinguish Esc, split arrows, enhanced keyboards and pasted text', () => {
  const keys = new TerminalKeys();
  assert.deepEqual(keys.feed(Buffer.from('\x1b')), []);
  assert.deepEqual(keys.feed(Buffer.from('[B')), ['down']);
  assert.deepEqual(keys.flushEscape(), []);
  keys.feed(Buffer.from('\x1b'));
  assert.deepEqual(keys.flushEscape(), ['escape']);
  assert.deepEqual(keys.feed(Buffer.from('\x1b[27u\x1b[27;1:3u\x1b[27;1;27~')), [
    'escape',
    'escape',
  ]);
  assert.deepEqual(keys.feed(Buffer.from('\x1b[27;1;27;1;0;1_')), ['escape']);
  assert.deepEqual(keys.feed(Buffer.from('\x01\x1b[97;5u')), ['all', 'all']);
  assert.deepEqual(keys.feed(Buffer.from('\x1b[200~xy')), []);
  assert.deepEqual(keys.feed(Buffer.from('y\x1b[201~\r')), ['return']);
});

function pickerStreams() {
  const input = new PassThrough();
  const output = new PassThrough();
  output.columns = 80;
  output.rows = 24;
  let contents = '';
  output.on('data', (data) => {
    contents += data;
  });
  return { input, output, contents: () => contents };
}

test('Esc closes a picker that is still loading without a later blank-screen redraw', async () => {
  const io = pickerStreams();
  let loaded;
  const rows = new Promise((resolve) => {
    loaded = resolve;
  });
  const picker = pickSession({ list: () => rows }, undefined, undefined, io);
  io.input.write('\x1b');
  assert.equal(await picker, undefined);
  const closed = io.contents();
  loaded([]);
  await sleep(20);
  assert.equal(io.contents(), closed);
  assert.equal(io.input.listenerCount('data'), 0);
});

test('cancelling during confirmed deletion does not redraw a closed picker', async () => {
  const io = pickerStreams();
  let deleted;
  const deletion = new Promise((resolve) => {
    deleted = resolve;
  });
  const picker = pickSession(
    {
      list: async () => [{ id: 'old', name: 'Old session', status: 'completed', cwd: 'C:\\src' }],
      deleteInactive: () => deletion,
    },
    undefined,
    undefined,
    io,
  );
  await sleep(10);
  io.input.write('xy');
  io.input.write('\x1b[27u');
  assert.equal(await picker, undefined);
  const closed = io.contents();
  deleted();
  await sleep(20);
  assert.equal(io.contents(), closed);
  assert.equal(io.input.listenerCount('data'), 0);
});

test('the picker switches native catalog scope and refreshes renamed rows', async () => {
  const io = pickerStreams();
  const scopes = [];
  let name = 'Original native name';
  const source = {
    list: async (options) => {
      scopes.push(options);
      return [{ id: 'one', name, status: 'completed', cwd: 'C:\\src' }];
    },
  };
  const picker = pickSession(source, undefined, undefined, io, 'C:\\src');
  await until(() => io.contents().includes(name));
  assert.deepEqual(scopes[0], { includeProgrammatic: false, dir: 'C:\\src' });
  io.input.write('\x01');
  await until(() => scopes.length >= 2 && !scopes.at(-1).dir);
  name = 'Renamed in native Claude';
  await until(() => io.contents().includes(name), 5000);
  io.input.write('\x1b');
  assert.equal(await picker, undefined);
  assert.equal(io.input.listenerCount('data'), 0);
});
test('pasted multiline controls never execute locally; a submitted single-line command does', () => {
  const router = new InputRouter();
  const paste = Buffer.from('\x1b[200~/scc auto on\r\nexample\x1b[201~\r');
  assert.ok(router.feed(paste).every((event) => event.type === 'input'));
  const command = Buffer.from('\x1b[200~/scc resume\x1b[201~');
  assert.ok(router.feed(command).every((event) => event.type === 'preview'));
  assert.equal(router.feed(Buffer.from('\r'))[0].type, 'command');
});

test('picker navigation is bounded and active deletion never enters confirmation', () => {
  const active = { id: 'current', status: 'running' };
  const state = new PickerState([active, { id: 'older', status: 'completed' }], 'current');
  assert.equal(state.requestDelete(), false);
  assert.equal(state.confirming, undefined);
  state.move(10);
  assert.equal(state.index, 1);
  assert.equal(state.requestDelete(), true);
  assert.equal(state.confirming, 'older');
  state.move(-10);
  assert.equal(state.index, 0);
});

async function until(predicate, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(50);
  }
  throw new Error('Timed out waiting for the terminal state.');
}

test(
  'the Windows relay preserves the cursor column across native line feeds',
  { skip: process.platform !== 'win32', timeout: 20000 },
  async (t) => {
    const f = await fixture(t);
    const screen = screenEnvironment(f.root);
    const module = pathToFileURL(path.join(project, 'dist', 'terminal-host.js')).href;
    const code = `import {TerminalOutput} from ${JSON.stringify(module)};
process.stdout.write(new TerminalOutput().feed(Buffer.from('\\x1b[2J\\x1b[H\\x1b[2;3HA\\nB')));
setInterval(() => {}, 1000);`;
    const terminal = new NativeTerminal(
      { command: process.execPath, prefixArgs: [], source: process.execPath },
      [
        path.join(project, 'test', 'fixtures', 'screen-driver.mjs'),
        '--input-type=module',
        '-e',
        code,
      ],
      f.cwd,
      { ...f.env, ...screen },
      80,
      24,
    );
    terminal.on('data', () => {});
    try {
      let state;
      await until(async () => {
        try {
          state = await readScreen(screen);
        } catch (error) {
          if (error.code === 'ENOENT') return false;
          throw error;
        }
        return state.lines[1]?.[2] === 'A';
      });
      assert.equal(state.lines[2], '   B', state.lines.join('\n'));
    } finally {
      terminal.stop();
      await terminal.exited;
    }
  },
);

test(
  'terminal host supplies real TTY handles and preserves quoted Unicode arguments',
  { skip: process.platform !== 'win32', timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    const report = path.join(f.root, 'tty-report.json');
    const term = new NativeTerminal(
      { command: process.execPath, prefixArgs: [], source: process.execPath },
      [
        '-e',
        'require("node:fs").writeFileSync(process.env.SCC_TTY_REPORT,JSON.stringify({input:process.stdin.isTTY,output:process.stdout.isTTY,value:process.argv[1]}));console.log("TTY_OK")',
        'quotes " & caf\u00e9',
      ],
      project,
      { ...process.env, SCC_TTY_REPORT: report },
    );
    let output = '';
    term.on('data', (data) => {
      output += data;
    });
    const timer = setTimeout(() => term.stop(), 10000);
    try {
      const result = await term.exited;
      assert.equal(result.code, 0);
      assert.deepEqual(JSON.parse(await readFile(report, 'utf8')), {
        input: true,
        output: true,
        value: 'quotes " & caf\u00e9',
      });
      assert.ok(!output.includes('\x1b[?9001h'));
    } finally {
      clearTimeout(timer);
      term.stop();
    }
  },
);

test(
  'selecting an active session hands it off from another terminal without duplicate owners',
  { skip: process.platform !== 'win32', timeout: 45000 },
  async (t) => {
    const f = await fixture(t);
    const trace = path.join(f.root, 'handoff-trace.jsonl');
    await writeFile(trace, '');
    const env = {
      ...f.env,
      SUPERCLAUDE_BIN: path.join(project, 'test', 'fixtures', 'terminal-claude.mjs'),
      SCC_TERMINAL_TRACE: trace,
    };
    const target = { command: process.execPath, prefixArgs: [], source: process.execPath };
    const first = new NativeTerminal(target, [cli, '--no-github', '--no-plugins'], f.cwd, env);
    first.on('data', () => {});
    let second;
    try {
      await until(async () =>
        (await f.sessions.list()).some((session) => session.status === 'running'),
      );
      const firstId = (await f.sessions.list())[0].id;
      await until(async () => (await readFile(trace, 'utf8')).includes(firstId));
      second = new NativeTerminal(target, [cli, '--no-github', '--no-plugins'], f.cwd, env);
      let output = '';
      second.on('data', (data) => {
        output += data;
      });
      await until(
        async () =>
          (await f.sessions.list()).filter((session) => session.status === 'running').length === 2,
      );
      const secondId = (await f.sessions.list()).find((session) => session.id !== firstId).id;
      await until(async () => (await readFile(trace, 'utf8')).includes(secondId));
      second.write('/scc:r\t\r');
      await until(() => output.includes('[ACTIVE]') && output.includes(firstId.slice(0, 8)));
      second.write('\x1b[B\r');
      await until(async () => (await f.sessions.read(firstId)).launches === 2);
      assert.equal((await f.sessions.read(firstId)).status, 'running');
      assert.notEqual((await f.sessions.read(secondId)).status, 'running');
      assert.equal((await first.exited).code, 0);
      await until(
        async () =>
          (await readFile(trace, 'utf8'))
            .trim()
            .split(/\r?\n/)
            .map((line) => JSON.parse(line))
            .filter((event) => event.event === 'start' && event.id === firstId).length === 2,
      );
      second.write('/exit\r');
      assert.equal((await second.exited).code, 0);
    } finally {
      first.stop();
      second?.stop();
      await first.exited;
      if (second) await second.exited;
      await sleep(150);
    }
  },
);

test(
  'real keyboard flow switches sessions, protects active entries and changes native auto flags',
  { skip: process.platform !== 'win32', timeout: 45000 },
  async (t) => {
    const f = await fixture(t);
    const earlier = randomUUID();
    const deletable = randomUUID();
    const now = new Date().toISOString();
    for (const [id, name, updatedAt] of [
      [earlier, 'Earlier conversation', '2026-01-01T00:00:00.000Z'],
      [deletable, 'Delete this record', '2026-01-02T00:00:00.000Z'],
    ]) {
      await f.sessions.save({
        id,
        name,
        cwd: f.cwd,
        profile: 'default',
        createdAt: now,
        updatedAt,
        status: 'completed',
        exitCode: 0,
        launches: 1,
      });
      const seeded = spawnSync(process.execPath, [fakeClaude, '--session-id', id, '--name', name], {
        cwd: f.cwd,
        env: f.env,
        encoding: 'utf8',
      });
      assert.equal(seeded.status, 0, seeded.stderr);
    }
    const trace = path.join(f.root, 'terminal-events.jsonl');
    await writeFile(trace, '');
    const env = {
      ...f.env,
      SUPERCLAUDE_BIN: path.join(project, 'test', 'fixtures', 'terminal-claude.mjs'),
      SCC_TERMINAL_TRACE: trace,
      SUPERCLAUDE_GITHUB_TOKEN: 'test-value',
    };
    const term = new NativeTerminal(
      { command: process.execPath, prefixArgs: [], source: process.execPath },
      [cli, '--no-github', '--no-plugins'],
      f.cwd,
      env,
      100,
      30,
    );
    let output = '';
    let diagnostic = '';
    term.on('data', (data) => {
      output += data;
    });
    term.on('diagnostic', (data) => {
      diagnostic += data;
    });
    const history = async () =>
      (await readFile(trace, 'utf8'))
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    try {
      await until(async () => (await history()).some((event) => event.event === 'start'));
      const current = (await history()).find((event) => event.event === 'start').id;
      assert.ok(output.includes('Super Claude Code') && output.includes('by Suman'));
      term.write('/scc:r\t\r');
      await until(() => output.includes('[ACTIVE]') && output.includes('Delete this record'));
      term.write('x');
      await until(() => output.includes('Active sessions cannot be deleted.'));
      assert.equal((await f.sessions.read(current)).status, 'running');
      term.write('\x1b[Bx');
      await until(() => output.includes('Permanently delete this Claude Code session'));
      term.write('y');
      await until(
        async () => !(await f.sessions.list()).some((session) => session.id === deletable),
      );
      await until(() =>
        output
          .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
          .replace(/\s/g, '')
          .includes('SessionandlocalClaudehistorydeleted.'),
      );
      term.write('\r');
      await until(async () =>
        (await history()).some((event) => event.event === 'start' && event.id === earlier),
      );
      assert.notEqual((await f.sessions.read(current)).status, 'running');
      assert.equal((await f.sessions.read(earlier)).status, 'running');
      term.write('/scc:auto on\r');
      await until(async () =>
        (await history()).some((event) => event.id === earlier && event.mode === 'auto'),
      );
      assert.equal((await f.sessions.read(earlier)).permissionMode, 'auto');
      term.write('/scc:auto off\r');
      await until(async () =>
        (await history()).some((event) => event.id === earlier && event.mode === 'default'),
      );
      assert.equal((await f.sessions.read(earlier)).permissionMode, 'default');
      const beforeRestart = (await f.sessions.read(earlier)).launches;
      term.write('/scc:restart\r');
      await until(async () => (await f.sessions.read(earlier)).launches === beforeRestart + 1);
      await until(
        async () =>
          (await history()).filter((event) => event.event === 'start' && event.id === earlier)
            .length === 4,
      );
      assert.equal((await f.sessions.read(earlier)).permissionMode, 'default');
      assert.equal((await f.sessions.read(earlier)).status, 'running');
      assert.ok(
        !(await history()).some(
          (event) => event.event === 'prompt' && event.text.startsWith('/scc'),
        ),
      );
      term.write('/exit\r');
      assert.equal((await term.exited).code, 0, diagnostic);
    } catch (error) {
      throw new Error(`${error.message}\n${diagnostic}\n${output.slice(-5000)}`, { cause: error });
    } finally {
      term.stop();
      await term.exited;
      await sleep(150);
    }
  },
);
