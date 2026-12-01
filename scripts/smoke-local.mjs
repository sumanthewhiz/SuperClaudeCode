import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireLocalCommands, resolveClaude } from '../dist/process.js';
import { ConfigStore } from '../dist/storage.js';
import { stateHome } from '../dist/paths.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const target = await resolveClaude((await new ConfigStore(stateHome()).read()).claudePath);
await requireLocalCommands(target, process.cwd());
const root = await mkdtemp(path.join(os.tmpdir(), 'superclaude-local-smoke-'));
const env = {
  ...process.env,
  SUPERCLAUDE_BIN: target.source,
  SUPERCLAUDE_HOME: path.join(root, 'state'),
};
try {
  for (const command of [
    'help',
    'status',
    'workspaces',
    'profiles',
    'sessions',
    'tools',
    'agents',
    'jobs',
    'configure profile create smoke-check --from plan',
    'configure',
    'auto invalid',
    'resume',
    'restart',
    'update',
  ]) {
    const run = spawnSync(
      process.execPath,
      [
        cli,
        '--print',
        '--ephemeral',
        '--integration',
        '--strict-mcp',
        '--no-github',
        '--tools',
        '',
        `/scc:${command}`,
        '--',
        '--setting-sources',
        '',
        '--output-format',
        'stream-json',
        '--verbose',
      ],
      { cwd: root, env, encoding: 'utf8', timeout: 45000 },
    );
    const events = run.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const result = events.findLast((event) => event.type === 'result');
    assert.ok(result, `${command}: ${run.stderr || run.error?.message}`);
    assert.equal(result.num_turns, 0, command);
    assert.equal(result.duration_api_ms, 0, command);
    assert.equal(result.total_cost_usd, 0, command);
    assert.deepEqual(result.modelUsage, {}, command);
    assert.ok(
      events.some((event) => event.local_command_run?.command === `scc:${command.split(' ')[0]}`),
      command,
    );
    if (!['auto invalid', 'resume', 'restart', 'update'].includes(command))
      assert.equal(run.status, 0, `${command}: ${result.result}`);
    console.log(`PASS /scc:${command}: zero model turns, zero API time and zero model cost`);
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
}
