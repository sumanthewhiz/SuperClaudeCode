import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { NativeSessionState, SessionConfiguration } from './schema.js';
import { UserError } from './errors.js';

const variadic = new Set(['--tools', '--allowedTools', '--disallowedTools', '--add-dir']);
const switches = new Set([
  '--dangerously-skip-permissions',
  '--strict-mcp-config',
  '--print',
  '-p',
]);

export function withoutNativeArguments(args: string[], names: string[]): string[] {
  const removed = new Set(names);
  const result: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    const flag = argument.split('=')[0]!;
    if (!removed.has(flag)) {
      result.push(argument);
      continue;
    }
    if (argument.includes('=') || switches.has(flag)) continue;
    if (variadic.has(flag)) {
      while (index + 1 < args.length && !args[index + 1]!.startsWith('-')) index++;
    } else if (index + 1 < args.length) index++;
  }
  return result;
}

export async function nativeSettings(
  args: string[],
  cwd: string,
): Promise<Record<string, unknown> | undefined> {
  let value: string | undefined;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--settings') value = args[++index];
    else if (args[index]!.startsWith('--settings='))
      value = args[index]!.slice('--settings='.length);
  }
  if (value === undefined) return undefined;
  try {
    const content = value.trimStart().startsWith('{')
      ? value
      : await readFile(path.resolve(cwd, value), 'utf8');
    return z.record(z.string(), z.unknown()).parse(JSON.parse(content));
  } catch {
    throw new UserError(
      'Cannot read the selected native settings. The saved session configuration was not changed.',
    );
  }
}

export function applyNativeState(
  configuration: SessionConfiguration,
  state: NativeSessionState,
): void {
  if (state.model) {
    configuration.profile.model = state.model;
    configuration.options.rawArgs = withoutNativeArguments(configuration.options.rawArgs, [
      '--model',
    ]);
  }
  if (state.permissionMode) {
    configuration.profile.permissionMode = state.permissionMode;
    configuration.options.rawArgs = withoutNativeArguments(configuration.options.rawArgs, [
      '--permission-mode',
      '--dangerously-skip-permissions',
    ]);
  }
  if (state.effort) {
    configuration.profile.effort = state.effort;
    configuration.options.rawArgs = withoutNativeArguments(configuration.options.rawArgs, [
      '--effort',
    ]);
  }
  if (state.permissions) configuration.permissions = state.permissions;
}

export function launchSettings(
  configuration: SessionConfiguration,
): Record<string, unknown> | undefined {
  const captured = configuration.permissions;
  const hasPermissions = captured && Object.values(captured).some((values) => values.length);
  if (!configuration.settings && !hasPermissions) return undefined;
  const settings = structuredClone(configuration.settings || {});
  if (hasPermissions) {
    const existing = z
      .object({
        allow: z.array(z.string()).optional(),
        deny: z.array(z.string()).optional(),
        ask: z.array(z.string()).optional(),
        additionalDirectories: z.array(z.string()).optional(),
      })
      .passthrough()
      .parse(settings.permissions || {});
    for (const key of ['allow', 'deny', 'ask', 'additionalDirectories'] as const) {
      existing[key] = [...new Set([...(existing[key] || []), ...captured[key]])];
    }
    settings.permissions = existing;
  }
  return settings;
}
