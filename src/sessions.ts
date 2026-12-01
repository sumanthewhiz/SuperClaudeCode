import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { z } from 'zod';
import { isErrno, UserError } from './errors.js';
import { nativeSessionStateSchema, sessionConfigurationSchema, sessionSchema } from './schema.js';
import type { NativeSessionState, Session, SessionConfiguration } from './schema.js';
import { applyNativeState } from './session-config.js';
import { atomicJson, readJson } from './storage.js';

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

  constructor(home: string) {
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

  async read(id: string): Promise<Session> {
    const session = await readJson(this.file(id), sessionSchema);
    if (session.id !== id) throw new UserError(`Session filename and ID disagree: ${id}`);
    if (session.status === 'running' && (!session.pid || !isAlive(session.pid))) {
      session.status = 'interrupted';
      delete session.pid;
    }
    return session;
  }

  async list(): Promise<Session[]> {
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
        .map((name) => this.read(name.slice(0, -5))),
    );
    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async find(prefix: string): Promise<Session> {
    if (!/^[0-9a-f-]{4,36}$/i.test(prefix)) {
      throw new UserError('Use a session UUID or at least four characters of its ID.');
    }
    const matches = (await this.list()).filter((session) =>
      session.id.startsWith(prefix.toLowerCase()),
    );
    if (matches.length === 0) throw new UserError(`No wrapper session matches "${prefix}".`);
    if (matches.length !== 1)
      throw new UserError(`Session ID "${prefix}" is ambiguous. Use more characters.`);
    return matches[0]!;
  }

  async save(session: Session): Promise<void> {
    await atomicJson(this.file(session.id), sessionSchema.parse(session));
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
        await this.read(id);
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
    const release = await this.lock(session.id);
    try {
      const latest = await this.read(session.id);
      latest.name = sessionSchema.shape.name.parse(name);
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
        await rm(this.file(session.id));
        await rm(file, { force: true });
      });
    } finally {
      await release();
    }
  }

  async deleteInactive(prefix: string): Promise<void> {
    const session = await this.find(prefix);
    if (session.status === 'running') throw new UserError('Active sessions cannot be deleted.');
    const release = await this.lock(session.id);
    try {
      if ((await this.read(session.id)).status === 'running')
        throw new UserError('Active sessions cannot be deleted.');
      await this.withConfiguration(session.id, async (file) => {
        await rm(this.file(session.id));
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
