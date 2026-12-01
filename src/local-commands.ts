import { contextSnapshot, listContext } from './context.js';
import { UserError } from './errors.js';
import { readEngineUpdate } from './engine-update.js';
import { requestSessionControl } from './handoff.js';
import { entryPath, stateHome } from './paths.js';
import { capture } from './process.js';
import { ConfigStore } from './storage.js';
import { json, table } from './ui.js';
import { nativeSessionStateSchema, permissionModeSchema } from './schema.js';
import { SessionStore } from './sessions.js';

export function splitCommandArguments(text: string): string[] {
  const result: string[] = [];
  let token = '';
  let quote = '';
  let started = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    if (quote) {
      if (character === quote && text[index + 1] === quote) {
        token += character;
        index++;
      } else if (character === quote) quote = '';
      else token += character;
    } else if (character === '"' || character === "'") {
      quote = character;
      started = true;
    } else if (/\s/.test(character)) {
      if (started) result.push(token);
      token = '';
      started = false;
    } else {
      token += character;
      started = true;
    }
  }
  if (quote) throw new UserError('Close the quoted argument before running this command.');
  if (started) result.push(token);
  return result;
}

export async function runLocalCommand(
  name: string,
  argumentsText: string,
  store = new ConfigStore(stateHome()),
): Promise<void> {
  if (name === '_capture') {
    const id = process.env.SUPERCLAUDE_SESSION_ID;
    const runId = process.env.SUPERCLAUDE_RUN_ID;
    if (!id || !runId) return;
    await new SessionStore(store.home).captureConfiguration(
      id,
      runId,
      nativeSessionStateSchema.parse(JSON.parse(argumentsText)),
    );
    return;
  }
  if (name === '_resume') {
    const id = process.env.SUPERCLAUDE_SESSION_ID;
    if (!id) throw new UserError('This conversation has no terminal controller.');
    await requestSessionControl(store.home, id, { action: 'resume', targetId: argumentsText });
    return;
  }
  const args = splitCommandArguments(argumentsText);
  if (name === 'update') {
    if (args.length) throw new UserError('Use /scc:update without arguments.');
    const id = process.env.SUPERCLAUDE_SESSION_ID;
    if (!id) throw new UserError('Start the update from an interactive SuperClaudeCode terminal.');
    await requestSessionControl(store.home, id, {
      action: 'update',
      currentVersion: process.env.SUPERCLAUDE_CURRENT_VERSION,
    });
    const update = await readEngineUpdate(store.home);
    if (!update) throw new UserError('The update did not start. The current session is unchanged.');
    if (update.status === 'current') {
      console.log(
        `Claude Code ${update.version} is already up to date. No update or restart is needed.`,
      );
      return;
    }
    if (update.status === 'ready') {
      console.log(
        `Claude Code ${update.version} is ready. Run /scc:restart to restore this conversation with it.`,
      );
      return;
    }
    console.log(
      `Downloading Claude Code ${update.targetVersion || 'latest'} in the background.\nLog: ${update.log}\nA notification will appear here when it finishes.`,
    );
    return;
  }
  if (name === 'configure') {
    if (!args.length) {
      console.log(
        'Use exact CLI arguments; no model interprets this command.\n\n' +
          '/scc:configure profile create review --from plan\n' +
          '/scc:configure profile set review --model sonnet\n' +
          '/scc:configure workspace add api "C:\\src\\my api"\n\n' +
          'Allowed groups: workspace, profile, agent, mcp, plugin, config.\n' +
          'Use --help after a group for its options. Saved settings apply to subsequent launches.',
      );
      return;
    }
    if (
      !['workspace', 'profile', 'agent', 'mcp', 'plugin', 'config'].includes(args[0]!) ||
      args[1] === 'native' ||
      args.includes('--')
    ) {
      throw new UserError(
        'Use a workspace, profile, agent, mcp, plugin or config command. Native passthrough is not available here.',
      );
    }
    const result = await capture(
      { command: process.execPath, prefixArgs: [entryPath], source: entryPath },
      args,
      process.cwd(),
      120000,
      { ...process.env, SUPERCLAUDE_HOME: store.home },
    );
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exitCode = result.code;
    return;
  }
  if (name === 'resume' || name === 'auto' || name === 'restart') {
    if (
      name !== 'auto'
        ? args.length !== 0
        : args.length > 1 || (args[0] && !['on', 'off'].includes(args[0]))
    ) {
      throw new UserError(
        name !== 'auto'
          ? `Use /scc:${name} without arguments.`
          : 'Use /scc:auto on, /scc:auto off, or /scc:auto.',
      );
    }
    if (name === 'restart') {
      const update = await readEngineUpdate(store.home);
      if (update?.status === 'running')
        throw new UserError(
          'The Claude update is still downloading. This conversation is unchanged; restart after it completes.',
        );
      if (update?.status === 'failed')
        throw new UserError(
          `The Claude update failed: ${update.error}. This conversation is unchanged. Run /scc:update to retry.`,
        );
    }
    const id = process.env.SUPERCLAUDE_SESSION_ID;
    if (!id) throw new UserError('This command requires an interactive SuperClaudeCode terminal.');
    const currentMode =
      name === 'auto' && process.env.SUPERCLAUDE_CURRENT_PERMISSION_MODE
        ? permissionModeSchema.parse(process.env.SUPERCLAUDE_CURRENT_PERMISSION_MODE)
        : undefined;
    const message = await requestSessionControl(store.home, id, {
      action: name,
      ...(args[0] ? { mode: args[0] as 'on' | 'off' } : {}),
      ...(currentMode ? { currentMode } : {}),
    });
    if (message) console.log(message);
    return;
  }
  if (args.length) throw new UserError(`/scc:${name} does not accept arguments.`);
  switch (name) {
    case 'help':
      console.log(
        'SuperClaudeCode - local commands (no model turns)\n\n' +
          '/scc:resume       Scroll, switch or delete inactive sessions\n' +
          '/scc:auto on|off  Change native permission mode for this conversation\n' +
          '/scc:update       Download the latest Claude release in the background\n' +
          '/scc:restart      Reopen this same conversation with the ready runtime\n' +
          '/scc:status       Show the active workspace, profile and session\n' +
          '/scc:workspaces   List registered workspaces\n' +
          '/scc:profiles     List reusable launch profiles\n' +
          '/scc:sessions     List active and inactive sessions\n' +
          '/scc:tools        Show MCP and plugin registrations\n' +
          '/scc:agents       List reusable agents\n' +
          '/scc:jobs         List saved automation results\n' +
          '/scc:configure    Apply exact configuration CLI arguments\n\n' +
          'AI-powered skills (normal Claude usage):\n' +
          '/scc:workspace    Orient to the repository\n' +
          '/scc:review       Review changes\n' +
          '/scc:handoff      Write a continuation summary',
      );
      return;
    case 'status':
      table(['SETTING', 'VALUE'], Object.entries(await contextSnapshot(store)));
      {
        const update = await readEngineUpdate(store.home);
        if (update) json({ claudeUpdate: update });
      }
      return;
    case 'tools':
      json({ mcp: await listContext(store, 'mcp'), plugins: await listContext(store, 'plugins') });
      return;
    case 'workspaces':
    case 'profiles':
    case 'sessions':
    case 'agents':
    case 'jobs':
      json(await listContext(store, name));
      return;
    default:
      throw new UserError(`Unknown local command: ${name}`);
  }
}
