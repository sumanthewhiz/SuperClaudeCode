import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { z } from 'zod';
import { isErrno, UserError } from './errors.js';
import { nativeSessionStateSchema, sessionConfigurationSchema, sessionSchema } from './schema.js';
import type { NativeSessionState, Session, SessionConfiguration } from './schema.js';
import { applyNativeState } from './session-config.js';
import { atomicJson, readJson } from './storage.js';
import { ClaudeSessionCatalog } from './native-sessions.js';
import type {
  ActiveNativeSession,
  NativeSession,
  NativeSessionCatalog,
  SessionListOptions,
} from './native-sessions.js';
import { samePath } from './paths.js';

const metadataSchema = sessionSchema
  .extend({
    name: sessionSchema.shape.name.optional(),
    launchName: sessionSchema.shape.name.optional(),
  })
  .transform(({ launchName, ...record }) =>
    sessionSchema.parse({ ...record, name: record.name || launchName || record.id.slice(0, 8) }),
  );

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isErrno(error, 'ESRCH');
  }
}

export class SessionStore {
  readonly root: string;
  private readonly sequenceFile: string;

  constructor(
    home: string,
    private readonly native: NativeSessionCatalog | null = new ClaudeSessionCatalog(home),
  ) {
    this.root = path.join(home, 'sessions');
    this.sequenceFile = path.join(home, 'session-sequence.json');
  }

  async nextDefaultName(base: string, reserve: boolean): Promise<string> {
    const next = async (): Promise<number> => {
      try {
        return (
          (await readJson(
            this.sequenceFile,
            z
              .number()
              .int()
              .min(0)
              .max(Number.MAX_SAFE_INTEGER - 1),
          )) + 1
        );
      } catch (error) {
        if (isErrno(error, 'ENOENT')) return 1;
        throw error;
      }
    };
    const format = (number: number): string => {
      const suffix = ` ${number}`;
      return sessionSchema.shape.name.parse(`${base.slice(0, 200 - suffix.length)}${suffix}`);
    };
    if (!reserve) return format(await next());

    await mkdir(path.dirname(this.sequenceFile), { recursive: true, mode: 0o700 });
    const release = await lockfile.lock(this.sequenceFile, {
      realpath: false,
      retries: { retries: 40, minTimeout: 25, maxTimeout: 100 },
    });
    try {
      const number = await next();
      const name = format(number);
      await atomicJson(this.sequenceFile, number);
      return name;
    } finally {
      await release();
    }
  }

  file(id: string): string {
    const valid = sessionSchema.shape.id.parse(id);
    return path.join(this.root, `${valid}.json`);
  }

  private async readMetadata(id: string): Promise<Session> {
    const session = await readJson(this.file(id), metadataSchema);
    if (session.id !== id) throw new UserError(`Session filename and ID disagree: ${id}`);
    if (session.status === 'running' && (!session.pid || !isAlive(session.pid))) {
      session.status = 'interrupted';
      delete session.pid;
    }
    return session;
  }

  private fromNative(
    native: NativeSession,
    metadata?: Session,
    active?: ActiveNativeSession,
  ): Session {
    return {
      ...metadata,
      id: native.sessionId,
      name: native.customTitle || native.summary || active?.name || native.sessionId.slice(0, 8),
      cwd: native.cwd || metadata?.cwd || active?.cwd || '',
      createdAt: new Date(
        native.createdAt ?? active?.startedAt ?? native.lastModified,
      ).toISOString(),
      updatedAt: new Date(native.lastModified).toISOString(),
      status: active
        ? 'running'
        : metadata?.status === 'running'
          ? 'interrupted'
          : metadata?.status || 'completed',
      pid: active?.pid,
      exitCode: metadata?.exitCode ?? null,
      launches: metadata?.launches ?? 0,
      namePending: undefined,
    };
  }

  async read(id: string): Promise<Session> {
    let metadata: Session | undefined;
    try {
      metadata = await this.readMetadata(id);
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) throw error;
    }
    const native = await this.native?.read(id);
    if (native) {
      const session = this.fromNative(native, metadata);
      if (metadata?.status === 'running') {
        session.status = metadata.status;
        session.pid = metadata.pid;
      }
      return session;
    }
    if (metadata) return metadata;
    throw Object.assign(new UserError(`No session matches "${id}".`), { code: 'ENOENT' });
  }

  private async metadata(): Promise<Session[]> {
    let files: string[];
    try {
      files = await readdir(this.root);
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return [];
      throw error;
    }
    const sessions = await Promise.all(
      files
        .filter((name) => /^[0-9a-f-]{36}\.json$/i.test(name))
        .map(async (name) => {
          try {
            return await this.readMetadata(name.slice(0, -5));
          } catch (error) {
            if (isErrno(error, 'ENOENT')) return undefined;
            throw error;
          }
        }),
    );
    return sessions
      .filter((row): row is Session => row !== undefined)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async list(options: SessionListOptions = {}): Promise<Session[]> {
    if (!this.native) return this.metadata();
    const [native, metadata, active] = await Promise.all([
      this.native.list({ ...options, includeProgrammatic: options.includeProgrammatic !== false }),
      this.metadata(),
      this.native.active(),
    ]);
    const records = new Map(metadata.map((row) => [row.id, row]));
    const running = new Map(active.map((row) => [row.id, row]));
    const rows = new Map(
      native.map((row) => [
        row.sessionId,
        this.fromNative(row, records.get(row.sessionId), running.get(row.sessionId)),
      ]),
    );
    for (const row of active) {
      if (rows.has(row.id)) continue;
      if (options.dir && !samePath(row.cwd, options.dir)) continue;
      const info = await this.native.read(row.id);
      const previous = records.get(row.id);
      const time = row.startedAt ?? Date.now();
      rows.set(
        row.id,
        this.fromNative(
          info || {
            sessionId: row.id,
            summary: row.name || row.id.slice(0, 8),
            cwd: row.cwd,
            createdAt: time,
            lastModified: time,
          },
          previous,
          row,
        ),
      );
    }
    return [...rows.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async isActive(id: string): Promise<boolean> {
    if (this.native) return (await this.native.active()).some((row) => row.id === id);
    return (await this.readMetadata(id)).status === 'running';
  }

  async isLocked(id: string): Promise<boolean> {
    return lockfile.check(this.file(id), { realpath: false });
  }

  async find(prefix: string): Promise<Session> {
    if (!/^[0-9a-f-]{4,36}$/i.test(prefix)) {
      throw new UserError('Use a session UUID or at least four characters of its ID.');
    }
    const matches = (await this.list()).filter((session) =>
      session.id.startsWith(prefix.toLowerCase()),
    );
    if (matches.length === 0) throw new UserError(`No session matches "${prefix}".`);
    if (matches.length !== 1)
      throw new UserError(`Session ID "${prefix}" is ambiguous. Use more characters.`);
    return matches[0]!;
  }

  async save(session: Session): Promise<void> {
    const value = sessionSchema.parse(session);
    if (this.native) {
      const metadata: Record<string, unknown> = { ...value, launchName: value.name };
      delete metadata.name;
      delete metadata.namePending;
      await atomicJson(this.file(session.id), metadata);
    } else await atomicJson(this.file(session.id), value);
  }

  private configurationFile(id: string): string {
    sessionSchema.shape.id.parse(id);
    return path.join(path.dirname(this.root), 'session-configs', `${id}.json`);
  }

  async configuration(id: string): Promise<SessionConfiguration | undefined> {
    try {
      return await readJson(this.configurationFile(id), sessionConfigurationSchema);
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return undefined;
      throw error;
    }
  }

  private async withConfiguration<T>(
    id: string,
    operation: (file: string) => Promise<T>,
  ): Promise<T> {
    const file = this.configurationFile(id);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const release = await lockfile.lock(file, {
      realpath: false,
      retries: { retries: 40, minTimeout: 25, maxTimeout: 100 },
    });
    try {
      return await operation(file);
    } finally {
      await release();
    }
  }

  async saveConfiguration(id: string, value: SessionConfiguration): Promise<void> {
    await this.withConfiguration(id, (file) =>
      atomicJson(file, sessionConfigurationSchema.parse(value)),
    );
  }

  async captureConfiguration(
    id: string,
    runId: string,
    state: NativeSessionState,
  ): Promise<boolean> {
    sessionSchema.shape.id.parse(id);
    z.uuid().parse(runId);
    const captured = nativeSessionStateSchema.parse(state);
    if (!(await this.configuration(id))) return false;
    return this.withConfiguration(id, async (file) => {
      try {
        await this.readMetadata(id);
      } catch (error) {
        if (isErrno(error, 'ENOENT')) return false;
        throw error;
      }
      const current = await this.configuration(id);
      if (!current || current.runId !== runId) return false;
      applyNativeState(current, captured);
      await atomicJson(file, sessionConfigurationSchema.parse(current));
      return true;
    });
  }

  async lock(id: string): Promise<() => Promise<void>> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    try {
      return await lockfile.lock(this.file(id), { realpath: false, retries: 0 });
    } catch (error) {
      if (isErrno(error, 'ELOCKED')) {
        throw new UserError(`Session ${id.slice(0, 8)} is in use. Close its other terminal first.`);
      }
      throw error;
    }
  }

  async rename(prefix: string, name: string): Promise<Session> {
    const session = await this.find(prefix);
    const title = sessionSchema.shape.name.parse(name.trim());
    if (this.native) {
      await this.native.rename(session.id, title, session.cwd);
      return { ...session, name: title };
    }
    const release = await this.lock(session.id);
    try {
      const latest = await this.read(session.id);
      latest.name = title;
      latest.namePending = true;
      latest.updatedAt = new Date().toISOString();
      await this.save(latest);
      return latest;
    } finally {
      await release();
    }
  }

  async forget(prefix: string): Promise<void> {
    const session = await this.find(prefix);
    const release = await this.lock(session.id);
    try {
      await this.withConfiguration(session.id, async (file) => {
        await rm(this.file(session.id), { force: true });
        await rm(file, { force: true });
      });
    } finally {
      await release();
    }
  }

  async deleteInactive(prefix: string): Promise<void> {
    const session = await this.find(prefix);
    if (session.status === 'running' || (await this.isActive(session.id)))
      throw new UserError('Active sessions cannot be deleted.');
    const release = await this.lock(session.id);
    try {
      if (await this.isActive(session.id))
        throw new UserError('Active sessions cannot be deleted.');
      await this.native?.delete(session.id, session.cwd);
      await this.withConfiguration(session.id, async (file) => {
        await rm(this.file(session.id), { force: true });
        await rm(file, { force: true });
      });
      await rm(path.join(path.dirname(this.root), 'events', `${session.id}.jsonl`), {
        force: true,
      });
    } finally {
      await release();
    }
  }
}
