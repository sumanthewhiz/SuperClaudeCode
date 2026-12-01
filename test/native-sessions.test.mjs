import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { SessionStore } from '../dist/sessions.js';
import { Launcher } from '../dist/launcher.js';
import { atomicJson } from '../dist/storage.js';
import { profileSchema } from '../dist/schema.js';
import { fixture, fakeClaude, project } from './helpers.mjs';

function catalog(cwd) {
  const rows = new Map();
  const running = new Map();
  const deleted = [];
  return {
    rows,
    running,
    deleted,
    seed(name) {
      const row = {
        sessionId: randomUUID(),
        summary: name,
        customTitle: name,
        cwd,
        lastModified: Date.now(),
      };
      rows.set(row.sessionId, row);
      return row;
    },
    list: async ({ dir }) => [...rows.values()].filter((row) => !dir || row.cwd === dir),
    read: async (id) => rows.get(id),
    active: async () => [...running.values()],
    rename: async (id, name) => {
      rows.get(id).customTitle = name;
    },
    delete: async (id) => {
      deleted.push(id);
      rows.delete(id);
    },
  };
}

async function metadata(f, id, name) {
  const now = new Date().toISOString();
  await f.sessions.save({
    id,
    name,
    cwd: f.cwd,
    profile: 'default',
    createdAt: now,
    updatedAt: now,
    status: 'completed',
    exitCode: 0,
    launches: 1,
    namePending: true,
  });
}

test('the native catalog is authoritative for membership and renamed titles', async (t) => {
  const f = await fixture(t);
  const native = catalog(f.cwd);
  const owned = native.seed('Native title');
  const foreign = native.seed('Started outside SCC');
  const orphan = randomUUID();
  await metadata(f, owned.sessionId, 'Stale wrapper title');
  await metadata(f, orphan, 'Deleted outside SCC');
  const store = new SessionStore(f.home, native);
  const rows = await store.list();
  assert.deepEqual(
    new Set(rows.map((row) => row.id)),
    new Set([owned.sessionId, foreign.sessionId]),
  );
  assert.equal((await store.read(owned.sessionId)).name, 'Native title');
  assert.equal((await store.read(owned.sessionId)).namePending, undefined);
  native.rows.get(owned.sessionId).customTitle = 'Renamed in Claude';
  assert.equal((await store.find(owned.sessionId)).name, 'Renamed in Claude');
  await store.rename(owned.sessionId, 'Renamed through SCC');
  assert.equal(native.rows.get(owned.sessionId).customTitle, 'Renamed through SCC');
  assert.equal(
    (await store.list()).find((row) => row.id === owned.sessionId).name,
    'Renamed through SCC',
  );
  await f.store.update((config) => {
    config.claudePath = fakeClaude;
  });
  const plan = await new Launcher(f.store, store).plan({ resume: foreign.sessionId, print: true });
  assert.equal(plan.id, foreign.sessionId);
  assert.equal(plan.cwd, f.cwd);
  assert.equal(plan.name, 'Started outside SCC');
  assert.ok(
    !plan.args.includes('--name'),
    'An old cached name must not overwrite the native title.',
  );
  const longTitle = 'Native conversation '.repeat(20).trim();
  native.rows.get(foreign.sessionId).customTitle = longTitle;
  const launcher = new Launcher(f.store, store, async () => ({ code: 0, signal: null }));
  await launcher.launch({ resume: foreign.sessionId, print: true });
  assert.equal((await store.read(foreign.sessionId)).name, longTitle);
  const saved = JSON.parse(await readFile(store.file(foreign.sessionId), 'utf8'));
  assert.equal(saved.name, undefined);
  assert.equal(saved.launchName, longTitle);
});

test('confirmed deletion removes native history before the SCC sidecars', async (t) => {
  const f = await fixture(t);
  const native = catalog(f.cwd);
  const row = native.seed('Delete this conversation');
  await metadata(f, row.sessionId, row.summary);
  const store = new SessionStore(f.home, native);
  await store.saveConfiguration(row.sessionId, {
    version: 1,
    runId: randomUUID(),
    profile: profileSchema.parse({}),
    options: { rawArgs: [] },
  });
  const activity = path.join(f.home, 'events', `${row.sessionId}.jsonl`);
  await atomicJson(activity, { event: 'SessionStart' });
  await store.deleteInactive(row.sessionId);
  assert.deepEqual(native.deleted, [row.sessionId]);
  assert.equal(await native.read(row.sessionId), undefined);
  assert.deepEqual(await store.list(), []);
  assert.equal(await store.configuration(row.sessionId), undefined);
  await assert.rejects(readFile(store.file(row.sessionId)), { code: 'ENOENT' });
  await assert.rejects(readFile(activity), { code: 'ENOENT' });
});

test('native active sessions are protected even without an SCC owner record', async (t) => {
  const f = await fixture(t);
  const native = catalog(f.cwd);
  const row = native.seed('Running in native Claude');
  native.running.set(row.sessionId, { id: row.sessionId, pid: process.pid, cwd: f.cwd });
  const store = new SessionStore(f.home, native);
  assert.equal((await store.list())[0].status, 'running');
  await assert.rejects(store.deleteInactive(row.sessionId), /Active sessions/);
  assert.deepEqual(native.deleted, []);
});

test('a session becoming active during deletion and native deletion failures retain SCC state', async (t) => {
  const f = await fixture(t);
  const native = catalog(f.cwd);
  const row = native.seed('Race');
  await metadata(f, row.sessionId, row.summary);
  let reads = 0;
  native.active = async () =>
    ++reads >= 3 ? [{ id: row.sessionId, pid: process.pid, cwd: f.cwd }] : [];
  const store = new SessionStore(f.home, native);
  await assert.rejects(store.deleteInactive(row.sessionId), /Active sessions/);
  assert.deepEqual(native.deleted, []);
  native.active = async () => [];
  native.delete = async () => {
    throw new Error('Native history could not be removed');
  };
  await assert.rejects(store.deleteInactive(row.sessionId), /Native history could not/);
  assert.ok(await readFile(store.file(row.sessionId), 'utf8'));
  assert.ok(await native.read(row.sessionId));
});

test('the official SDK observes native renames and deletion removes transcripts and subagents', async (t) => {
  const f = await fixture(t);
  const id = randomUUID();
  await metadata(f, id, 'Stale SCC name');
  const seeded = spawnSync(
    process.execPath,
    [fakeClaude, '--session-id', id, '--name', 'Native name'],
    {
      cwd: f.cwd,
      env: f.env,
      encoding: 'utf8',
    },
  );
  assert.equal(seeded.status, 0, seeded.stderr);
  const directory = path.join(
    f.env.CLAUDE_CONFIG_DIR,
    'projects',
    f.cwd.replace(/[^a-zA-Z0-9]/g, '-'),
  );
  const subagents = path.join(directory, id, 'subagents');
  await mkdir(subagents, { recursive: true });
  await writeFile(path.join(subagents, 'agent-fixture.jsonl'), '{}\n');
  const code = `
    import assert from 'node:assert/strict';
    import { listSessions, renameSession, getSessionInfo } from '@anthropic-ai/claude-agent-sdk';
    import { SessionStore } from './dist/sessions.js';
    const id = process.argv[1], cwd = process.argv[2];
    const store = new SessionStore(process.env.SUPERCLAUDE_HOME);
    assert.equal((await store.find(id)).name, 'Native name');
    await renameSession(id, 'Renamed in native Claude', { dir: cwd });
    assert.equal((await store.list({ dir: cwd, includeProgrammatic: false }))[0].name, 'Renamed in native Claude');
    await store.rename(id, 'Renamed in SCC');
    assert.equal((await getSessionInfo(id)).customTitle, 'Renamed in SCC');
    await store.deleteInactive(id);
    assert.equal(await getSessionInfo(id), undefined);
    assert.deepEqual(await listSessions({ dir: cwd }), []);
    assert.deepEqual(await store.list({ dir: cwd }), []);
  `;
  const checked = spawnSync(process.execPath, ['--input-type=module', '-e', code, id, f.cwd], {
    cwd: project,
    env: f.env,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(checked.status, 0, checked.stderr);
  await assert.rejects(readFile(path.join(directory, `${id}.jsonl`)), { code: 'ENOENT' });
  await assert.rejects(readdir(path.join(directory, id)), { code: 'ENOENT' });
  await assert.rejects(readFile(f.sessions.file(id)), { code: 'ENOENT' });
});
