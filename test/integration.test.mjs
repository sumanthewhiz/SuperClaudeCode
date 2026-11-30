import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { callBridge } from '../dist/bridge.js';
import { contextSnapshot, sessionEvents } from '../dist/context.js';
import { Launcher } from '../dist/launcher.js';
import { normalizeArguments } from '../dist/routing.js';
import { fixture, fakeClaude, cli, project } from './helpers.mjs';

function run(f, args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: f.cwd,
    env: f.env,
    encoding: 'utf8',
    timeout: 20000,
  });
}

test('root prompts and flags enter chat directly, while management commands retain their meaning', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(normalizeArguments([]), ['chat']);
  const result = run(f, ['--print', '--ephemeral', 'hello']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.args.at(-1), 'hello');
  assert.deepEqual(data.plugins, []);
  const auth = run(f, ['auth', 'status']);
  assert.equal(auth.status, 0, auth.stderr);
  assert.equal(JSON.parse(auth.stdout).loggedIn, true);
  await assert.rejects(access(f.home), { code: 'ENOENT' });
});

test('interactive management can be explicitly enabled in print mode without changing permission rules', async (t) => {
  const f = await fixture(t);
  const result = run(f, ['--print', '--ephemeral', '--integration', 'inspect context']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.deepEqual(data.plugins, ['scc']);
  assert.ok(!data.args.includes('--settings'));
  assert.ok(!data.args.includes('--append-system-prompt'));
  assert.ok(!data.args.includes('--allowedTools'));
  assert.equal(data.mcp.mcpServers.superclaude.command, process.execPath);
});

test('strict MCP mode retains the built-in management service without changing saved profiles', async (t) => {
  const f = await fixture(t);
  const result = run(f, [
    '--print',
    '--ephemeral',
    '--integration',
    '--strict-mcp',
    'inspect context',
  ]);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.ok(data.args.includes('--strict-mcp-config'));
  assert.ok(data.mcp.mcpServers.superclaude.args.includes('--owner-pid'));
  assert.deepEqual((await f.store.read()).profiles.default.mcpServers, {});
});

test('management service exits when its input channel closes', async (t) => {
  const f = await fixture(t);
  const child = spawn(
    process.execPath,
    [path.join(project, 'plugins', 'superclaude', 'scripts', 'control.cjs')],
    {
      cwd: f.cwd,
      env: { ...f.env, SUPERCLAUDE_ENTRY: cli },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  child.stdout.resume();
  child.stderr.resume();
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Management service remained alive after EOF.'));
    }, 5000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (status) => {
      clearTimeout(timer);
      resolve(status);
    });
    child.stdin.end();
  });
  assert.equal(code, 0);
});

test('public MCP integration initializes and performs a typed configuration operation', async (t) => {
  const f = await fixture(t);
  const client = new Client({ name: 'superclaude-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(project, 'plugins', 'superclaude', 'scripts', 'control.cjs')],
    cwd: f.cwd,
    env: Object.fromEntries(
      Object.entries({
        ...f.env,
        SUPERCLAUDE_ENTRY: cli,
        SUPERCLAUDE_NODE: process.execPath,
      }).filter(([, value]) => typeof value === 'string'),
    ),
    stderr: 'pipe',
  });
  await client.connect(transport);
  try {
    const listed = await client.listTools();
    for (const tool of listed.tools) {
      assert.equal(tool.inputSchema.type, 'object');
      assert.ok(!['oneOf', 'allOf', 'anyOf'].some((key) => key in tool.inputSchema));
    }
    assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), [
      'scc_configure',
      'scc_list',
      'scc_status',
    ]);
    assert.equal(
      listed.tools.find((tool) => tool.name === 'scc_status').annotations.readOnlyHint,
      true,
    );
    const changed = await client.callTool({
      name: 'scc_configure',
      arguments: { action: 'profile.create', name: 'focused', from: 'plan' },
    });
    assert.notEqual(changed.isError, true);
    assert.equal((await f.store.read()).profiles.focused.permissionMode, 'plan');
    const status = await client.callTool({ name: 'scc_status', arguments: {} });
    assert.equal(JSON.parse(status.content[0].text).product, 'SuperClaudeCode');
  } finally {
    await client.close();
    await transport.close();
  }
});

test('bridge configuration rejects unknown operations and redacts MCP settings', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    callBridge(f.store, 'scc_configure', { action: 'execute', command: 'unused' }),
  );
  await f.manager.addMcp('RemoteTool', {
    type: 'http',
    url: 'https://example.invalid/mcp',
    headers: { 'X-Setting': 'private value' },
  });
  const result = await callBridge(f.store, 'scc_list', { kind: 'mcp' });
  assert.doesNotMatch(JSON.stringify(result), /private value/);
});

test('project overlays resolve paths and agent definitions without mutating shared profiles', async (t) => {
  const f = await fixture(t);
  await f.store.update((config) => {
    config.claudePath = fakeClaude;
  });
  const prompt = path.join(f.root, 'guidance.txt');
  await writeFile(prompt, 'Keep changes focused.');
  const configFile = path.join(f.root, 'superclaude.json');
  await writeFile(
    configFile,
    JSON.stringify({
      version: 1,
      settings: { model: 'sonnet', agent: 'reviewer', systemPromptFile: 'guidance.txt' },
      agents: {
        reviewer: {
          description: 'Reviews changes',
          prompt: 'Inspect correctness without editing.',
        },
      },
    }),
  );
  const plan = await new Launcher(f.store, f.sessions).plan({ cwd: f.cwd, config: configFile });
  assert.equal(plan.args[plan.args.indexOf('--append-system-prompt-file') + 1], prompt);
  assert.equal(plan.args[plan.args.indexOf('--agent') + 1], 'reviewer');
  assert.equal(
    JSON.parse(plan.args[plan.args.indexOf('--agents') + 1]).reviewer.description,
    'Reviews changes',
  );
  assert.equal((await f.store.read()).profiles.default.model, undefined);
  assert.deepEqual((await f.store.read()).agents, {});
});

test('reusable agents can be selected and referenced agents cannot be removed', async (t) => {
  const f = await fixture(t);
  await f.manager.createAgent('reviewer', {
    description: 'Reviews changes',
    prompt: 'Read and report correctness issues.',
  });
  await f.manager.setProfile('default', { agent: 'reviewer' });
  await assert.rejects(f.manager.removeAgent('reviewer'), /selected by a profile/);
  const result = run(f, ['--print', '--ephemeral', 'review']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(JSON.parse(result.stdout).args.includes('--agents'));
});

test('monitoring is opt-in and generated hooks are asynchronous and observational only', async (t) => {
  const f = await fixture(t);
  await f.store.update((config) => {
    config.claudePath = fakeClaude;
  });
  const launcher = new Launcher(f.store, f.sessions, async (_target, args) => {
    const settings = JSON.parse(await readFile(args[args.indexOf('--settings') + 1], 'utf8'));
    assert.equal(settings.hooks.PreToolUse, undefined);
    assert.equal(settings.hooks.PermissionRequest, undefined);
    assert.ok(Object.values(settings.hooks).every((entries) => entries[0].hooks[0].async === true));
    return { code: 0, signal: null };
  });
  assert.ok(!(await launcher.plan({ cwd: f.cwd, print: true })).args.includes('--settings'));
  await launcher.launch({ cwd: f.cwd, print: true, monitor: true });
  await assert.rejects(
    launcher.plan({ cwd: f.cwd, print: true, monitor: true, ephemeral: true }),
    /persistent session/,
  );
});

test('in-session status reports the actual launch overrides, not newly edited profile defaults', async (t) => {
  const f = await fixture(t);
  await f.store.update((config) => {
    config.claudePath = fakeClaude;
  });
  let environment;
  const launcher = new Launcher(f.store, f.sessions, async (_target, _args, _cwd, env) => {
    environment = env;
    return { code: 0, signal: null };
  });
  await launcher.launch({
    cwd: f.cwd,
    print: true,
    ephemeral: true,
    model: 'opus',
    permissionMode: 'plan',
  });
  await f.manager.setProfile('default', { model: 'sonnet' });
  const status = await contextSnapshot(f.store, environment);
  assert.equal(status.model, 'opus');
  assert.equal(status.permissionMode, 'plan');
  assert.equal(status.cwd, f.cwd);
  assert.equal(status.plugins, 0);
});

test('activity hook records metadata without prompts, arguments, results or permission decisions', async (t) => {
  const f = await fixture(t);
  const id = randomUUID();
  const response = spawnSync(
    process.execPath,
    [path.join(project, 'plugins', 'superclaude', 'scripts', 'event.cjs')],
    {
      env: { ...f.env, SUPERCLAUDE_SESSION_ID: id },
      input: JSON.stringify({
        session_id: id,
        hook_event_name: 'PostToolUse',
        tool_name: 'Read',
        tool_input: { path: 'private-input' },
        tool_response: 'private-output',
        prompt: 'private-prompt',
      }),
      encoding: 'utf8',
    },
  );
  assert.equal(response.status, 0);
  assert.equal(response.stdout, '');
  const events = await sessionEvents(f.home, id);
  assert.equal(events[0].tool, 'Read');
  assert.doesNotMatch(JSON.stringify(events), /private-|permissionDecision/);
});
