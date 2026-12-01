import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { InputRouter } from '../dist/input-router.js';
import { PickerState } from '../dist/session-picker.js';
import { NativeTerminal } from '../dist/terminal-host.js';
import { fixture, cli, project } from './helpers.mjs';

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
      await until(() => output.includes('SuperClaudeCode - Resume session'));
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
      await until(() => output.includes('SuperClaudeCode - Resume session'));
      term.write('x');
      await until(() => output.includes('Active sessions cannot be deleted.'));
      assert.equal((await f.sessions.read(current)).status, 'running');
      term.write('\x1b[Bx');
      await until(() => output.includes('Delete this session from SuperClaudeCode?'));
      term.write('y');
      await until(
        async () => !(await f.sessions.list()).some((session) => session.id === deletable),
      );
      await until(() =>
        output
          .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
          .replace(/\s/g, '')
          .includes('SessiondeletedfromSuperClaudeCode.'),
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
