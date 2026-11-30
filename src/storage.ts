import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { z } from 'zod';
import { isErrno, messageOf, UserError } from './errors.js';
import { configSchema, defaultConfig } from './schema.js';
import type { Config } from './schema.js';

export async function atomicJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function readJson<T>(file: string, schema: z.ZodType<T>): Promise<T> {
  const content = await readFile(file, 'utf8');
  try {
    return schema.parse(JSON.parse(content));
  } catch (error) {
    const detail = error instanceof z.ZodError ? messageOf(error) : 'Invalid JSON.';
    throw new UserError(`Cannot read ${file}: ${detail} The file was not changed.`);
  }
}

export class ConfigStore {
  readonly file: string;

  constructor(readonly home: string) {
    this.file = path.join(home, 'config.json');
  }

  async read(): Promise<Config> {
    try {
      return await readJson(this.file, configSchema);
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return defaultConfig();
      throw error;
    }
  }

  async update(mutate: (config: Config) => void | Promise<void>): Promise<Config> {
    await mkdir(this.home, { recursive: true, mode: 0o700 });
    const release = await lockfile.lock(this.file, {
      realpath: false,
      retries: { retries: 40, minTimeout: 25, maxTimeout: 100 },
    });
    try {
      const config = await this.read();
      await mutate(config);
      const validated = configSchema.parse(config);
      await atomicJson(this.file, validated);
      return validated;
    } finally {
      await release();
    }
  }
}

export function redactConfig(config: Config): unknown {
  const copy = structuredClone(config);
  for (const profile of Object.values(copy.profiles)) {
    for (const server of Object.values(profile.mcpServers)) {
      if ('env' in server && server.env) {
        server.env = Object.fromEntries(Object.keys(server.env).map((key) => [key, '[redacted]']));
      }
      if ('headers' in server && server.headers) {
        server.headers = Object.fromEntries(
          Object.keys(server.headers).map((key) => [key, '[redacted]']),
        );
      }
      if ('url' in server) {
        try {
          const url = new URL(server.url);
          if (url.username) url.username = 'redacted';
          if (url.password) url.password = 'redacted';
          if (url.search) url.search = '?redacted';
          if (url.hash) url.hash = '#redacted';
          server.url = url.toString();
        } catch {
          server.url = '[configured URL]';
        }
      }
      if ('args' in server && server.args?.length) {
        server.args = ['[redacted; inspect the configuration file locally]'];
      }
    }
  }
  return copy;
}
