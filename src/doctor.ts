import { stat } from 'node:fs/promises';
import { messageOf } from './errors.js';
import { inspectPlugin } from './manager.js';
import { bundledPluginPath, readableFile } from './paths.js';
import { capture, minimumClaudeVersion, resolveClaude, supportsLocalCommands } from './process.js';
import type { ConfigStore } from './storage.js';

export interface Check {
  name: string;
  status: 'ok' | 'warn' | 'error';
  detail: string;
}

export async function doctor(store: ConfigStore): Promise<Check[]> {
  const checks: Check[] = [
    {
      name: 'Node.js',
      status: Number(process.versions.node.split('.')[0]) >= 22 ? 'ok' : 'error',
      detail: process.version,
    },
  ];
  const config = await store.read();
  checks.push({ name: 'Configuration', status: 'ok', detail: store.file });
  try {
    const target = await resolveClaude(config.claudePath);
    const [version, auth] = await Promise.all([
      capture(target, ['--version'], process.cwd()),
      capture(target, ['auth', 'status'], process.cwd()),
    ]);
    checks.push({
      name: 'Claude Code',
      status: version.code === 0 && supportsLocalCommands(version.stdout) ? 'ok' : 'error',
      detail: `${version.stdout.trim()} (${target.source}); local commands require ${minimumClaudeVersion}+.`,
    });
    let loggedIn = false;
    let method = 'unknown';
    try {
      const data: unknown = JSON.parse(auth.stdout);
      if (data && typeof data === 'object' && 'loggedIn' in data) {
        loggedIn = data.loggedIn === true;
        if ('authMethod' in data && typeof data.authMethod === 'string') method = data.authMethod;
      }
    } catch {
      // Never echo raw authentication responses: they can contain account data.
    }
    checks.push({
      name: 'Authentication',
      status: auth.code === 0 && loggedIn ? 'ok' : 'error',
      detail: loggedIn
        ? `Signed in (${method}); native credentials are not copied.`
        : 'Run scc auth login.',
    });
  } catch (error) {
    checks.push({ name: 'Claude Code', status: 'error', detail: messageOf(error) });
  }
  for (const [name, workspace] of Object.entries(config.workspaces)) {
    let found = false;
    try {
      found = (await stat(workspace.path)).isDirectory();
    } catch {
      // Report stale registrations without changing them.
    }
    checks.push({
      name: `Workspace: ${name}`,
      status: found ? 'ok' : 'warn',
      detail: workspace.path,
    });
  }
  for (const [name, profile] of Object.entries(config.profiles)) {
    try {
      if (profile.systemPromptFile) await readableFile(profile.systemPromptFile);
      for (const plugin of [
        ...(profile.bundledPlugin ? [bundledPluginPath] : []),
        ...profile.plugins,
      ]) {
        await inspectPlugin(plugin);
      }
      checks.push({
        name: `Profile: ${name}`,
        status: 'ok',
        detail: `${profile.permissionMode}; ${Object.keys(profile.mcpServers).length} MCP server(s); local files available.`,
      });
    } catch (error) {
      checks.push({ name: `Profile: ${name}`, status: 'error', detail: messageOf(error) });
    }
  }
  return checks;
}
