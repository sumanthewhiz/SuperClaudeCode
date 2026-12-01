import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { z } from 'zod';
import { isErrno, messageOf, UserError } from './errors.js';
import { bundledPluginPath, entryPath } from './paths.js';
import { capture, resolveClaude, supportsLocalCommands } from './process.js';
import { atomicJson, readJson } from './storage.js';
import type { ConfigStore } from './storage.js';

const updateSchema = z
  .object({
    id: z.uuid(),
    status: z.enum(['running', 'ready', 'current', 'failed']),
    pid: z.number().int().positive(),
    startedAt: z.iso.datetime(),
    finishedAt: z.iso.datetime().optional(),
    version: z.string().optional(),
    currentVersion: z.string().optional(),
    targetVersion: z.string().optional(),
    executable: z.string().optional(),
    error: z.string().optional(),
    log: z.string().optional(),
  })
  .strict();
export type EngineUpdate = z.infer<typeof updateSchema>;
const updateFile = (home: string): string => path.join(home, 'engine-update.json');

export function compareVersions(left: string, right: string): number {
  const parse = (value: string): number[] => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:\b|[-+])/.exec(value);
    if (!match) throw new UserError(`Invalid Claude version: ${value}`);
    return match.slice(1).map(Number);
  };
  const a = parse(left),
    b = parse(right);
  for (let index = 0; index < 3; index++)
    if (a[index] !== b[index]) return a[index]! > b[index]! ? 1 : -1;
  return 0;
}

export async function latestClaudeVersion(): Promise<string> {
  const response = await fetch('https://downloads.claude.ai/claude-code-releases/latest', {
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok)
    throw new UserError(`Could not check the latest Claude release (HTTP ${response.status}).`);
  const version = (await response.text()).trim();
  if (!/^\d+\.\d+\.\d+$/.test(version))
    throw new UserError(
      'The official release service returned an invalid version. Nothing was installed.',
    );
  return version;
}

export async function readEngineUpdate(home: string): Promise<EngineUpdate | undefined> {
  let state: EngineUpdate;
  try {
    state = await readJson(updateFile(home), updateSchema);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    throw error;
  }
  if (state.status === 'running') {
    try {
      process.kill(state.pid, 0);
    } catch (error) {
      if (isErrno(error, 'ESRCH'))
        return {
          ...state,
          status: 'failed',
          error: 'The background update stopped before completing.',
        };
    }
  }
  return state;
}

export async function startEngineUpdate(
  store: ConfigStore,
  currentVersion?: string,
  latest: () => Promise<string> = latestClaudeVersion,
): Promise<EngineUpdate> {
  await mkdir(store.home, { recursive: true, mode: 0o700 });
  const release = await lockfile.lock(updateFile(store.home), {
    realpath: false,
    retries: { retries: 40, minTimeout: 25, maxTimeout: 100 },
  });
  try {
    const previous = await readEngineUpdate(store.home);
    if (previous?.status === 'running') return previous;
    if (!currentVersion) {
      const config = await store.read();
      const target = await resolveClaude(config.claudePath);
      const probe = await capture(target, ['--version'], process.cwd());
      currentVersion = probe.stdout.match(/^\s*(\d+\.\d+\.\d+)/)?.[1];
      if (probe.code !== 0 || !currentVersion)
        throw new UserError('Could not determine the current Claude version.');
    }
    const targetVersion = await latest();
    const id = randomUUID();
    const startedAt = new Date().toISOString();
    if (compareVersions(targetVersion, currentVersion) <= 0) {
      const state: EngineUpdate = {
        id,
        status: 'current',
        pid: process.pid,
        startedAt,
        finishedAt: startedAt,
        version: currentVersion,
        currentVersion,
        targetVersion,
      };
      await atomicJson(updateFile(store.home), state);
      return state;
    }
    if (previous?.status === 'ready' && previous.version === targetVersion && previous.executable) {
      try {
        const probe = await capture(
          await resolveClaude(previous.executable, {}),
          ['--version'],
          process.cwd(),
        );
        if (probe.code === 0 && compareVersions(probe.stdout.trim(), targetVersion) === 0)
          return previous;
      } catch {
        // A missing or replaced download needs a fresh install.
      }
    }
    await mkdir(path.join(store.home, 'updates'), { recursive: true, mode: 0o700 });
    const log = path.join(store.home, 'updates', `${id}.log`);
    const output = await open(log, 'wx', 0o600);
    try {
      const child = spawn(
        process.execPath,
        [path.join(bundledPluginPath, 'scripts', 'update-engine.cjs'), store.home, id],
        {
          cwd: store.home,
          env: { ...process.env, SUPERCLAUDE_HOME: store.home, SUPERCLAUDE_ENTRY: entryPath },
          detached: true,
          windowsHide: true,
          stdio: ['ignore', output.fd, output.fd],
        },
      );
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      const state: EngineUpdate = {
        id,
        status: 'running',
        pid: child.pid!,
        startedAt,
        currentVersion,
        targetVersion,
        log,
      };
      await atomicJson(updateFile(store.home), state);
      child.unref();
      return state;
    } finally {
      await output.close();
    }
  } finally {
    await release();
  }
}

async function installLatestClaude(
  store: ConfigStore,
  targetVersion = 'latest',
): Promise<{ executable: string; version: string }> {
  const original = await store.read();
  const target = await resolveClaude(original.claudePath);
  const installed = await capture(target, ['install', targetVersion], store.home, 900000);
  if (installed.stdout) console.log(installed.stdout);
  if (installed.stderr) console.error(installed.stderr);
  if (installed.code !== 0)
    throw new UserError('The official Claude installer failed. See the update log.');
  const executable = path.join(
    homedir(),
    '.local',
    'bin',
    process.platform === 'win32' ? 'claude.exe' : 'claude',
  );
  const probe = await capture(await resolveClaude(executable, {}), ['--version'], store.home);
  const version = probe.stdout.match(/^\s*(\d+\.\d+\.\d+)/)?.[1];
  if (probe.code !== 0 || !version || !supportsLocalCommands(version))
    throw new UserError('The updated Claude executable failed its required-version check.');
  if (targetVersion !== 'latest' && compareVersions(version, targetVersion) < 0)
    throw new UserError('The installer did not activate the requested Claude version.');
  await store.update((config) => {
    if (config.claudePath === original.claudePath) config.claudePath = executable;
  });
  return { executable, version };
}

export async function runEngineUpdate(
  store: ConfigStore,
  id: string,
  install: (
    store: ConfigStore,
    targetVersion?: string,
  ) => Promise<{ executable: string; version: string }> = installLatestClaude,
): Promise<void> {
  z.uuid().parse(id);
  let state: EngineUpdate | undefined;
  for (let attempt = 0; attempt < 100; attempt++) {
    state = await readEngineUpdate(store.home);
    if (state?.id === id && state.status === 'running') break;
    await delay(50);
  }
  if (state?.id !== id || state.status !== 'running')
    throw new UserError('The background update was not registered.');
  let result: Partial<EngineUpdate>;
  try {
    const installed = await install(store, state.targetVersion);
    result = {
      ...installed,
      status:
        state.currentVersion && compareVersions(installed.version, state.currentVersion) <= 0
          ? 'current'
          : 'ready',
    };
  } catch (error) {
    result = { status: 'failed', error: messageOf(error) };
  }
  const release = await lockfile.lock(updateFile(store.home), {
    realpath: false,
    retries: { retries: 40, minTimeout: 25, maxTimeout: 100 },
  });
  try {
    if ((await readEngineUpdate(store.home))?.id === id) {
      await atomicJson(updateFile(store.home), {
        ...state,
        ...result,
        finishedAt: new Date().toISOString(),
      });
    }
  } finally {
    await release();
  }
}
