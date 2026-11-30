import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runHub } from '../dist/hub.js';
import { fixture } from './helpers.mjs';

function prompts(answers) {
  const pending = [...answers];
  return {
    select: async () => {
      assert.ok(pending.length, 'Unexpected terminal prompt');
      return pending.shift();
    },
    input: async () => {
      assert.ok(pending.length, 'Unexpected text prompt');
      return pending.shift();
    },
    finished: () => assert.equal(pending.length, 0),
  };
}

test('terminal launcher uses explicitly selected workspace and profile', async (t) => {
  const f = await fixture(t);
  await f.manager.addWorkspace('repo', f.cwd, 'plan');
  const ui = prompts(['chat', 'repo', 'plan', 'exit']);
  const launches = [];
  await runHub(
    {
      ...f,
      launcher: {
        launch: async (options) => {
          launches.push(options);
          return 0;
        },
      },
    },
    ui,
  );
  assert.deepEqual(launches, [{ workspace: 'repo', profile: 'plan' }]);
  ui.finished();
});

test('terminal launcher registers a workspace and configures a remote MCP server', async (t) => {
  const f = await fixture(t);
  const ui = prompts([
    'workspace',
    f.cwd,
    'repo',
    'mcp',
    'default',
    'remote',
    'http',
    'https://example.invalid/mcp',
    'exit',
  ]);
  await runHub({ ...f, launcher: { launch: async () => 0 } }, ui);
  const config = await f.store.read();
  assert.equal(config.workspaces.repo.path, f.cwd);
  assert.equal(config.profiles.default.mcpServers.remote.type, 'http');
  ui.finished();
});
