import type { SDKSessionInfo } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { ConfigStore } from './storage.js';
import { capture, resolveClaude } from './process.js';
import { UserError } from './errors.js';

export type NativeSession = SDKSessionInfo;
export interface SessionListOptions {
  includeProgrammatic?: boolean;
  dir?: string;
}
export interface ActiveNativeSession {
  id: string;
  pid: number;
  cwd: string;
  name?: string;
  startedAt?: number;
}

export interface NativeSessionCatalog {
  list(options: SessionListOptions): Promise<NativeSession[]>;
  read(id: string): Promise<NativeSession | undefined>;
  active(): Promise<ActiveNativeSession[]>;
  rename(id: string, name: string, cwd: string): Promise<void>;
  delete(id: string, cwd: string): Promise<void>;
}

export class ClaudeSessionCatalog implements NativeSessionCatalog {
  constructor(private readonly home: string) {}

  async list(options: SessionListOptions): Promise<NativeSession[]> {
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    return sdk.listSessions({ ...options, includeWorktrees: false });
  }

  async read(id: string): Promise<NativeSession | undefined> {
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    return sdk.getSessionInfo(id);
  }

  async active(): Promise<ActiveNativeSession[]> {
    const config = await new ConfigStore(this.home).read();
    const target = await resolveClaude(config.claudePath);
    const result = await capture(target, ['agents', '--json'], process.cwd(), 15000);
    if (result.code !== 0)
      throw new UserError('Could not read active Claude sessions. No session was deleted.');
    const rows = z
      .array(
        z
          .object({
            sessionId: z.uuid().optional(),
            pid: z.number().int().positive().optional(),
            cwd: z.string().optional(),
            name: z.string().optional(),
            startedAt: z.number().optional(),
          })
          .passthrough(),
      )
      .parse(JSON.parse(result.stdout));
    return rows.flatMap((row) =>
      row.sessionId && row.pid
        ? [
            {
              id: row.sessionId,
              pid: row.pid,
              cwd: row.cwd || '',
              name: row.name,
              startedAt: row.startedAt,
            },
          ]
        : [],
    );
  }

  async rename(id: string, name: string, cwd: string): Promise<void> {
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    await sdk.renameSession(id, name, cwd ? { dir: cwd } : undefined);
  }

  async delete(id: string, cwd: string): Promise<void> {
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    await sdk.deleteSession(id, cwd ? { dir: cwd } : undefined);
    if (await sdk.getSessionInfo(id))
      throw new UserError(
        'Another native copy of this session still exists. Its SCC settings were retained.',
      );
  }
}
