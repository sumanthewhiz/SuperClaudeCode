import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConfigStore } from '../dist/storage.js';
import { stateHome } from '../dist/paths.js';
import { resolveClaude } from '../dist/process.js';

const project = fileURLToPath(new URL('../', import.meta.url));
const target = await resolveClaude((await new ConfigStore(stateHome()).read()).claudePath);
const root = await mkdtemp(path.join(tmpdir(), 'superclaude-live-'));
const home = path.join(root, 'state');
const cwd = path.join(root, 'workspace');
await mkdir(cwd);
const env = {
  ...process.env,
  SUPERCLAUDE_BIN: target.source,
  SUPERCLAUDE_HOME: home,
  NO_COLOR: '1',
  FORCE_COLOR: undefined,
};

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(project, 'dist', 'cli.js'), ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let expired = false;
    child.stdout.on('data', (data) => {
      stdout += data;
    });
    child.stderr.on('data', (data) => {
      stderr += data;
    });
    const timer = setTimeout(() => {
      expired = true;
      if (process.platform === 'win32' && child.pid) {
        const killer = spawn(
          path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'],
          { stdio: 'ignore' },
        );
        killer.on('error', () => child.kill());
      } else child.kill('SIGTERM');
    }, 120_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (expired) reject(new Error('Live Claude test exceeded 120 seconds.'));
      else if (code !== 0) {
        const diagnostics = stdout.split(/\r?\n/).flatMap((line) => {
          try {
            const event = JSON.parse(line);
            return event.type === 'result'
              ? [
                  JSON.stringify({
                    subtype: event.subtype,
                    result: event.result,
                    errors: event.errors,
                  }),
                ]
              : [];
          } catch {
            return [];
          }
        });
        reject(
          new Error(
            `Claude exited ${code}: ${stderr || diagnostics.join('\n') || stdout.slice(-4000)}`,
          ),
        );
      } else resolve(stdout);
    });
  });
}

let failed = false;
try {
  const checks = JSON.parse(await run(['doctor', '--json']));
  assert.equal(checks.find((check) => check.name === 'Authentication')?.status, 'ok');
  console.log('PASS installed Claude Code and existing sign-in');

  await run(['plugin', 'validate', path.join(project, 'plugins', 'superclaude')]);
  console.log('PASS bundled plugin accepted by native Claude');

  const nativeOptions = [
    '--tools',
    '',
    '--setting-sources',
    '',
    '--disable-slash-commands',
    '--output-format',
    'json',
    '--max-turns',
    '4',
  ];
  let sessionId;
  if (!process.argv.includes('--integration-only')) {
    const response = JSON.parse(
      await run([
        '--print',
        '--monitor',
        '--name',
        'SuperClaudeCode integration check',
        '--no-plugins',
        '--strict-mcp',
        'Remember the label SUNRISE-42. Reply with exactly SUPERCLAUDE_OK. Do not call tools.',
        '--',
        ...nativeOptions,
      ]),
    );
    assert.equal(response.is_error, false, JSON.stringify(response));
    assert.equal(response.result.trim(), 'SUPERCLAUDE_OK');
    sessionId = response.session_id;
    const record = JSON.parse(
      await readFile(path.join(home, 'sessions', `${sessionId}.json`), 'utf8'),
    );
    assert.equal(record.id, sessionId);
    console.log('PASS real authenticated response and native session identity');

    const marker = path.join(root, 'tool-called.txt');
    await run([
      'mcp',
      'add',
      'wrapper-test',
      '--command',
      process.execPath,
      '--args-json',
      JSON.stringify([path.join(project, 'test', 'fixtures', 'mcp-server.mjs'), marker]),
    ]);
    const toolResponse = JSON.parse(
      await run([
        'chat',
        '--print',
        '--ephemeral',
        '--strict-mcp',
        'Call the ping tool provided by wrapper-test, then reply with exactly its returned text.',
        '--',
        ...nativeOptions,
        '--allowedTools',
        'mcp__wrapper-test__ping',
      ]),
    );
    assert.equal(toolResponse.is_error, false, JSON.stringify(toolResponse));
    assert.equal(toolResponse.result.trim(), 'SUPERCLAUDE_MCP_OK');
    assert.match(await readFile(marker, 'utf8'), /ping/);
    assert.deepEqual(await readdir(path.join(home, 'runtime')), []);
    console.log('PASS real MCP tool call, profile injection and runtime cleanup');
    await run(['mcp', 'remove', 'wrapper-test']);
  }

  const integratedOptions = [
    '--tools',
    '',
    '--setting-sources',
    '',
    '--output-format',
    'stream-json',
    '--verbose',
    '--max-turns',
    '6',
    '--allowedTools',
    'mcp__superclaude__scc_status,mcp__superclaude__scc_list,mcp__superclaude__scc_configure',
  ];
  const events = (
    await run([
      '--print',
      '--ephemeral',
      '--integration',
      '--strict-mcp',
      '/scc:status',
      '--',
      ...integratedOptions,
    ])
  )
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const initialization = events.find(
    (event) => event.type === 'system' && event.subtype === 'init',
  );
  assert.ok(
    initialization?.mcp_servers?.some(
      (server) => server.name === 'superclaude' && server.status === 'connected',
    ),
    'Built-in management MCP service did not connect.',
  );
  assert.equal(events.findLast((event) => event.type === 'result')?.num_turns, 0);
  assert.equal(events.findLast((event) => event.type === 'result')?.total_cost_usd, 0);
  assert.equal(events.findLast((event) => event.type === 'result')?.is_error, false);
  console.log('PASS native local command without a model turn; management MCP connected');

  const configured = (
    await run([
      '--print',
      '--ephemeral',
      '--integration',
      '--strict-mcp',
      '/scc:configure profile create smoke-check --from plan',
      '--',
      ...integratedOptions,
    ])
  )
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.equal(configured.findLast((event) => event.type === 'result')?.is_error, false);
  assert.equal(configured.findLast((event) => event.type === 'result')?.num_turns, 0);
  assert.equal(
    JSON.parse(await readFile(path.join(home, 'config.json'), 'utf8')).profiles['smoke-check']
      .permissionMode,
    'plan',
  );
  console.log('PASS configuration change made inside the conversation');

  if (sessionId) {
    const resumed = JSON.parse(
      await run([
        '--resume',
        sessionId,
        '--print',
        '--monitor',
        '--strict-mcp',
        '--no-plugins',
        'What label was I asked to remember? Reply with only the label. Do not use tools.',
        '--',
        ...nativeOptions,
      ]),
    );
    assert.equal(resumed.is_error, false);
    assert.equal(resumed.result.trim(), 'SUNRISE-42');
    assert.equal(
      JSON.parse(await readFile(path.join(home, 'sessions', `${sessionId}.json`), 'utf8')).launches,
      2,
    );
    console.log('PASS native conversation resume with retained context');

    let activity = [];
    for (let attempt = 0; attempt < 10 && !activity.length; attempt++) {
      try {
        activity = (await readFile(path.join(home, 'events', `${sessionId}.jsonl`), 'utf8'))
          .trim()
          .split(/\r?\n/)
          .map((line) => JSON.parse(line));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (!activity.length) await sleep(300);
    }
    assert.ok(activity.length, 'The opt-in activity hook did not run.');
    assert.ok(
      activity.every((event) =>
        Object.keys(event).every((key) => ['time', 'sessionId', 'event', 'tool'].includes(key)),
      ),
    );
    assert.deepEqual(await readdir(path.join(home, 'runtime')), []);
    assert.equal(
      (await readdir(path.join(home, 'sessions'))).filter((name) => name.endsWith('.json')).length,
      1,
    );
    console.log('PASS asynchronous metadata-only activity hooks and cleanup');
  }
} catch (error) {
  failed = true;
  throw error;
} finally {
  try {
    await rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  } catch (error) {
    if (!failed) throw error;
    console.error(`Test cleanup also needs attention: ${root}: ${error.message}`);
  }
}
