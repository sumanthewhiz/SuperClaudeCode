import { access, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UserError } from './errors.js';

export const bundledPluginPath = fileURLToPath(new URL('../plugins/superclaude/', import.meta.url));
export const entryPath = fileURLToPath(new URL('./cli.js', import.meta.url));

export function stateHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SUPERCLAUDE_HOME) return path.resolve(env.SUPERCLAUDE_HOME);
  if (process.platform === 'win32') {
    return path.join(
      env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'),
      'SuperClaudeCode',
    );
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'superclaude');
}

export async function directory(input: string): Promise<string> {
  const resolved = path.resolve(input);
  try {
    if ((await stat(resolved)).isDirectory()) return await realpath(resolved);
  } catch {
    // The user-facing error includes the requested path, not filesystem internals.
  }
  throw new UserError(`Directory does not exist: ${resolved}`);
}

export async function readableFile(input: string): Promise<string> {
  const resolved = path.resolve(input);
  try {
    if (!(await stat(resolved)).isFile()) throw new Error('Not a file');
    await access(resolved, constants.R_OK);
    return await realpath(resolved);
  } catch {
    throw new UserError(`File is not readable: ${resolved}`);
  }
}

export function samePath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
