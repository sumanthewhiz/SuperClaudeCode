import { setTimeout as delay } from 'node:timers/promises';
import pc from 'picocolors';
import { JobStore } from './automation.js';
import type { ConfigStore } from './storage.js';
import { SessionStore } from './sessions.js';
import { sessionEvents } from './context.js';
import { json, table } from './ui.js';

export async function watchState(
  store: ConfigStore,
  kind: 'sessions' | 'jobs',
  options: { once?: boolean; interval?: number; json?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  do {
    const rows =
      kind === 'jobs'
        ? (await new JobStore(store.home).list()).map((job) => ({
            id: job.id.slice(0, 8),
            name: job.name,
            status: job.status,
            detail: `${job.cases.filter((item) => !['pending', 'running'].includes(item.status)).length}/${job.cases.length} cases`,
          }))
        : await Promise.all(
            (await new SessionStore(store.home).list()).map(async (session) => {
              const events = await sessionEvents(store.home, session.id);
              return {
                id: session.id.slice(0, 8),
                name: session.name,
                status: session.status,
                detail: events.at(-1)?.event || session.profile,
              };
            }),
          );
    if (options.json) json(rows);
    else {
      if (process.stdout.isTTY && !options.once) process.stdout.write('\x1b[2J\x1b[H');
      console.log(pc.bold(`SuperClaudeCode ${kind}`));
      table(
        ['ID', 'NAME', 'STATUS', 'ACTIVITY'],
        rows.map((row) => [row.id, row.name, row.status, row.detail]),
      );
    }
    if (options.once || options.signal?.aborted) return;
    try {
      await delay((options.interval ?? 2) * 1000, undefined, { signal: options.signal });
    } catch {
      return;
    }
  } while (!options.signal?.aborted);
}
