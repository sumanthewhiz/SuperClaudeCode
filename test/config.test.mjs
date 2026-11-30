import assert from 'node:assert/strict';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { ConfigStore, redactConfig } from '../dist/storage.js';
import { fixture } from './helpers.mjs';

test('reading defaults and invalid mutations never create or clobber configuration', async (t) => {
  const { store, manager, home, cwd } = await fixture(t);
  assert.equal((await store.read()).defaultProfile, 'default');
  await assert.rejects(access(home), { code: 'ENOENT' });
  await assert.rejects(manager.addWorkspace('Bad Name', cwd));
  await assert.rejects(access(home), { code: 'ENOENT' });
  await manager.addWorkspace('repo', cwd);
  const before = await readFile(store.file, 'utf8');
  await assert.rejects(manager.addWorkspace('repo', cwd), /already exists/);
  assert.equal(await readFile(store.file, 'utf8'), before);
});

test('concurrent config transactions retain every update', async (t) => {
  const { home, cwd, store } = await fixture(t);
  await Promise.all(
    Array.from({ length: 10 }, (_, index) =>
      new ConfigStore(home).update((config) => {
        config.workspaces[`repo-${index}`] = { path: cwd };
      }),
    ),
  );
  assert.equal(Object.keys((await store.read()).workspaces).length, 10);
});

test('malformed and unsupported configuration is left untouched', async (t) => {
  const { home, store } = await fixture(t);
  await mkdir(home);
  for (const data of ['{broken', '{"version":99}', '{"version":1,"privateField":"do not echo"}']) {
    await writeFile(store.file, data);
    await assert.rejects(
      store.update(() => {}),
      /The file was not changed/,
    );
    assert.equal(await readFile(store.file, 'utf8'), data);
  }
});

test('workspace unregistration never deletes project files and clears the default', async (t) => {
  const { manager, store, cwd } = await fixture(t);
  await writeFile(path.join(cwd, 'keep.txt'), 'user content');
  await manager.addWorkspace('repo', cwd, 'plan');
  await manager.useWorkspace('repo');
  await manager.removeWorkspace('repo');
  assert.equal((await store.read()).defaultWorkspace, undefined);
  assert.equal(await readFile(path.join(cwd, 'keep.txt'), 'utf8'), 'user content');
});

test('profiles clone independently and referenced profiles cannot be removed', async (t) => {
  const { manager, store, cwd } = await fixture(t);
  await manager.createProfile('custom', 'default');
  await manager.setProfile('custom', { model: 'sonnet', permissionMode: 'plan' });
  await manager.addWorkspace('repo', cwd, 'custom');
  await assert.rejects(manager.removeProfile('custom'), /assigned to workspace/);
  await assert.rejects(manager.removeProfile('default'), /different default/);
  assert.equal((await store.read()).profiles.default.model, undefined);
});

test('MCP imports are atomic, validate transport shape and preserve environment references', async (t) => {
  const { manager, store, root } = await fixture(t);
  await manager.addMcp('local', {
    command: 'node',
    args: ['server.mjs'],
    env: { SETTING: '${SETTING}' },
  });
  const file = path.join(root, 'servers.json');
  await writeFile(
    file,
    JSON.stringify({
      mcpServers: {
        remote: { type: 'http', url: 'https://example.invalid/mcp' },
        local: { command: 'different' },
      },
    }),
  );
  await assert.rejects(manager.importMcp(file), /already exist/);
  assert.equal((await store.read()).profiles.default.mcpServers.remote, undefined);
  assert.equal(await manager.importMcp(file, undefined, true), 2);
  await assert.rejects(manager.addMcp('bad', { type: 'http', command: 'node' }));
  await manager.addMcp('referenced', { command: 'node', env: { SETTING: '${SETTING}' } });
  assert.equal(
    (await store.read()).profiles.default.mcpServers.referenced.env.SETTING,
    '${SETTING}',
  );
});

test('diagnostic configuration redacts MCP values without modifying stored configuration', async (t) => {
  const { manager, store } = await fixture(t);
  await manager.addMcp('local', {
    command: 'node',
    args: ['private argument'],
    env: { SETTING: 'private value' },
  });
  await manager.addMcp('remote', {
    type: 'http',
    url: 'https://example.invalid/mcp?private=value',
    headers: { 'X-Setting': 'private header' },
  });
  const original = await store.read();
  const rendered = JSON.stringify(redactConfig(original));
  assert.doesNotMatch(rendered, /private argument|private value|private header|private=value/);
  assert.equal(original.profiles.default.mcpServers.local.env.SETTING, 'private value');
});

test('plugins are validated, duplicate names refused, and removal leaves files in place', async (t) => {
  const { manager, root } = await fixture(t);
  const first = path.join(root, 'one');
  const second = path.join(root, 'two');
  for (const plugin of [first, second]) {
    await mkdir(path.join(plugin, '.claude-plugin'), { recursive: true });
    await writeFile(
      path.join(plugin, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'sample' }),
    );
  }
  await manager.addPlugin(first);
  await assert.rejects(manager.addPlugin(second), /already enabled/);
  await manager.removePlugin(first);
  await access(path.join(first, '.claude-plugin', 'plugin.json'));
  await assert.rejects(manager.addPlugin(root), /No Claude plugin/);
});
