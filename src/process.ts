import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { UserError } from './errors.js';

export interface Executable {
  command: string;
  prefixArgs: string[];
  source: string;
}

export const minimumClaudeVersion = '2.1.333';
const checkedCommands = new Set<string>();

export function supportsLocalCommands(text: string): boolean {
  const match = /^\s*(\d+)\.(\d+)\.(\d+)/.exec(text);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number) as [number, number, number];
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 333)));
}

export async function requireLocalCommands(target: Executable, cwd: string): Promise<void> {
  if (checkedCommands.has(target.source)) return;
  const result = await capture(target, ['--version'], cwd);
  if (result.code !== 0 || !supportsLocalCommands(result.stdout)) {
    throw new UserError(
      `Local /scc commands require Claude Code ${minimumClaudeVersion} or later. Re-run the SuperClaudeCode installer, or install the latest Claude and select it with scc config set-claude.`,
    );
  }
  checkedCommands.add(target.source);
}

async function exists(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, process.platform === 'win32' ? constants.R_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function executable(file: string): Promise<Executable> {
  if (/\.[cm]?js$/i.test(file)) {
    return { command: process.execPath, prefixArgs: [file], source: file };
  }
  if (/\.(cmd|bat|ps1)$/i.test(file)) {
    const npmEntry = path.join(
      path.dirname(file),
      'node_modules',
      '@anthropic-ai',
      'claude-code',
      'cli.js',
    );
    try {
      if ((await stat(npmEntry)).isFile()) {
        return { command: process.execPath, prefixArgs: [npmEntry], source: npmEntry };
      }
    } catch {
      // Unknown shell shims are deliberately not evaluated.
    }
    throw new UserError(
      `Cannot safely launch the shell shim ${file}. Set SUPERCLAUDE_BIN to claude.exe or the official cli.js.`,
    );
  }
  return { command: file, prefixArgs: [], source: file };
}

export async function resolveClaude(
  configured?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Executable> {
  const override = env.SUPERCLAUDE_BIN || configured;
  if (override) {
    const file = path.resolve(override);
    try {
      if ((await stat(file)).isFile()) return await executable(file);
    } catch (error) {
      if (error instanceof UserError) throw error;
    }
    throw new UserError(`Claude executable does not exist: ${file}`);
  }

  const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd', 'claude'] : ['claude'];
  const candidates = (env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean)
    .flatMap((entry) => names.map((name) => path.join(entry.replace(/^"|"$/g, ''), name)));
  candidates.push(
    path.join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude'),
    path.join(homedir(), '.claude-cli', 'CurrentVersion', 'claude.exe'),
  );
  for (const candidate of candidates) {
    if (await exists(candidate)) return executable(candidate);
  }
  throw new UserError(
    'Claude Code was not found. Install it from https://code.claude.com/docs/en/setup, then run scc doctor; or set SUPERCLAUDE_BIN.',
  );
}

export interface ProcessResult {
  code: number;
  signal: NodeJS.Signals | null;
  keepActive?: boolean;
}

function terminateChild(child: ChildProcess, env: NodeJS.ProcessEnv, signal: NodeJS.Signals): void {
  if (child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn(
      path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'],
      { stdio: 'ignore', windowsHide: true },
    );
    killer.on('error', () => child.kill());
  } else child.kill(signal);
}

export function runInherited(
  target: Executable,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(target.command, [...target.prefixArgs, ...args], {
      cwd,
      env,
      shell: false,
      stdio: 'inherit',
    });
    let stopping = false;
    const terminate = (signal: NodeJS.Signals): void => {
      if (stopping || child.exitCode !== null || !child.pid) return;
      stopping = true;
      terminateChild(child, env, signal);
    };
    // Console Ctrl+C reaches both foreground processes. Let Claude cancel a turn
    // without killing the wrapper; piped jobs still forward programmatic SIGINT.
    const onInterrupt = (): void => {
      if (!process.stdin.isTTY) terminate('SIGINT');
    };
    const onTerminate = (): void => terminate('SIGTERM');
    process.on('SIGINT', onInterrupt);
    process.on('SIGTERM', onTerminate);
    const cleanup = (): void => {
      process.removeListener('SIGINT', onInterrupt);
      process.removeListener('SIGTERM', onTerminate);
    };
    child.once('error', (error) => {
      cleanup();
      reject(new UserError(`Could not start Claude Code: ${error.message}`));
    });
    child.once('close', (code, signal) => {
      cleanup();
      resolve({ code: code ?? (signal === 'SIGINT' ? 130 : 143), signal });
    });
  });
}

export function capture(
  target: Executable,
  args: string[],
  cwd: string,
  timeout = 15_000,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
  limit = 1024 * 1024,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new UserError('Operation cancelled.'));
      return;
    }
    const child = spawn(target.command, [...target.prefixArgs, ...args], {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let failure: string | undefined;
    const stop = (message: string): void => {
      if (failure) return;
      failure = message;
      terminateChild(child, env, 'SIGTERM');
    };
    const abort = (): void => stop('Operation cancelled.');
    signal?.addEventListener('abort', abort, { once: true });
    const timer =
      timeout > 0
        ? setTimeout(() => stop(`Claude Code timed out after ${timeout / 1000} seconds.`), timeout)
        : undefined;
    child.stdout.on('data', (data: Buffer) => {
      if (failure) return;
      stdout += data.toString();
      if (stdout.length > limit) stop('Claude Code exceeded the output size limit.');
    });
    child.stderr.on('data', (data: Buffer) => {
      if (failure) return;
      stderr += data.toString();
      if (stderr.length > limit) stop('Claude Code exceeded the output size limit.');
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(new UserError(`Could not run Claude Code: ${error.message}`));
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (failure) reject(new UserError(failure));
      else resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}
