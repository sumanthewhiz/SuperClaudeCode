import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigStore } from '../dist/storage.js';
import { Manager } from '../dist/manager.js';
import { SessionStore } from '../dist/sessions.js';

export const project = fileURLToPath(new URL('../', import.meta.url));
export const cli = path.join(project, 'dist', 'cli.js');
export const fakeClaude = path.join(project, 'test', 'fixtures', 'fake-claude.mjs');

export async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'superclaude-test-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const cwd = path.join(root, 'workspace with spaces & symbols');
  await mkdir(cwd);
  const home = path.join(root, 'wrapper state');
  const store = new ConfigStore(home);
  const manager = new Manager(store);
  const sessions = new SessionStore(home, null);
  const env = {
    ...process.env,
    SUPERCLAUDE_HOME: home,
    SUPERCLAUDE_BIN: fakeClaude,
    CLAUDE_CONFIG_DIR: path.join(root, 'native state'),
    NO_COLOR: '1',
    FORCE_COLOR: undefined,
  };
  return { root, cwd, home, store, manager, sessions, env };
}
