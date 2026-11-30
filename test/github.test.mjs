import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  defaultGithubServer,
  githubEndpoint,
  githubToken,
  listedMcpServers,
} from '../dist/github.js';
import { Launcher } from '../dist/launcher.js';
import { fixture, fakeClaude } from './helpers.mjs';

test('interactive plans include GitHub by default while print mode stays lean', async (t) => {
  const f = await fixture(t);
  await f.store.update((config) => {
    config.claudePath = fakeClaude;
  });
  const launcher = new Launcher(f.store, f.sessions);
  const interactive = await launcher.plan({ cwd: f.cwd });
  assert.equal(interactive.profile.mcpServers.github.url, githubEndpoint);
  assert.equal(interactive.builtinGithub, true);
  const print = await launcher.plan({ cwd: f.cwd, print: true });
  assert.equal(print.profile.mcpServers.github, undefined);
  assert.equal(
    (await launcher.plan({ cwd: f.cwd, github: false })).profile.mcpServers.github,
    undefined,
  );
  assert.equal(
    (await launcher.plan({ cwd: f.cwd, print: true, github: true })).builtinGithub,
    true,
  );
});

test('GitHub authentication uses existing public credentials without accepting enterprise environment tokens', async () => {
  assert.equal(await githubToken({ GH_TOKEN: 'local-test-value', PATH: '' }), 'local-test-value');
  assert.equal(
    await githubToken({ GH_TOKEN: 'local-test-value', GH_HOST: 'example.invalid', PATH: '' }),
    undefined,
  );
  assert.equal(
    await githubToken({
      GITHUB_TOKEN: 'local-test-value',
      GITHUB_SERVER_URL: 'https://example.invalid',
      PATH: '',
    }),
    undefined,
  );
  assert.equal(
    await githubToken({
      SUPERCLAUDE_GITHUB_TOKEN: 'selected-test-value',
      GH_HOST: 'example.invalid',
      PATH: '',
    }),
    'selected-test-value',
  );
});

test('custom GitHub definitions are preserved and do not receive automatic credentials', async (t) => {
  const f = await fixture(t);
  await f.store.update((config) => {
    config.claudePath = fakeClaude;
  });
  await f.manager.addMcp('github', { type: 'http', url: 'https://example.invalid/mcp' });
  const launcher = new Launcher(f.store, f.sessions, async (_target, args) => {
    const file = args[args.indexOf('--mcp-config') + 1];
    const config = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(config.mcpServers.github.url, 'https://example.invalid/mcp');
    assert.equal(config.mcpServers.github.headers, undefined);
    return { code: 0, signal: null };
  });
  assert.equal((await launcher.plan({ cwd: f.cwd, print: true })).builtinGithub, false);
  await launcher.launch({ cwd: f.cwd, print: true });
  await f.manager.removeMcp('github');
  const profile = (await f.store.read()).profiles.default;
  assert.equal(profile.github, false);
  assert.equal(listedMcpServers(profile).github, undefined);
});

test('a default GitHub registration stores no credential values', async (t) => {
  const f = await fixture(t);
  const config = await f.store.read();
  assert.deepEqual(listedMcpServers(config.profiles.default).github, defaultGithubServer());
  assert.equal(config.profiles.default.mcpServers.github, undefined);
});
