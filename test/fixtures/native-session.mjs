import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export async function writeNativeSession(args, active = false) {
  const root = process.env.CLAUDE_CONFIG_DIR;
  const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const id = value('--session-id') || value('--resume');
  if (!root || !id || args.includes('--no-session-persistence')) return;
  const directory = path.join(root, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, `${id}.jsonl`);
  if (!existsSync(file)) {
    await writeFile(
      file,
      JSON.stringify({
        type: 'user',
        sessionId: id,
        uuid: randomUUID(),
        parentUuid: null,
        timestamp: new Date().toISOString(),
        cwd: process.cwd(),
        isSidechain: false,
        entrypoint: 'cli',
        message: { role: 'user', content: 'Fixture conversation' },
      }) + '\n',
    );
  }
  const name = value('--name');
  if (name)
    await appendFile(
      file,
      JSON.stringify({ type: 'custom-title', sessionId: id, customTitle: name }) + '\n',
    );
  if (active) {
    const registry = path.join(root, 'fixture-active');
    await mkdir(registry, { recursive: true });
    const record = path.join(registry, `${process.pid}.json`);
    await writeFile(
      record,
      JSON.stringify({
        sessionId: id,
        pid: process.pid,
        cwd: process.cwd(),
        name,
        kind: 'interactive',
        status: 'idle',
        startedAt: Date.now(),
      }),
    );
    process.once('exit', () => {
      try {
        unlinkSync(record);
      } catch {
        /* Already removed. */
      }
    });
  }
}

export async function activeNativeSessions() {
  if (!process.env.CLAUDE_CONFIG_DIR) return [];
  const root = path.join(process.env.CLAUDE_CONFIG_DIR, 'fixture-active');
  let files;
  try {
    files = await readdir(root);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const rows = [];
  for (const file of files) {
    try {
      const row = JSON.parse(await readFile(path.join(root, file), 'utf8'));
      process.kill(row.pid, 0);
      rows.push(row);
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
    }
  }
  return rows;
}
