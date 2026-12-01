#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { Command, CommanderError, Option } from 'commander';
import pc from 'picocolors';
import { doctor } from './doctor.js';
import { messageOf, UserError } from './errors.js';
import { Launcher } from './launcher.js';
import type { LaunchOptions } from './launcher.js';
import { getProfile, Manager } from './manager.js';
import type { ProfilePatch } from './manager.js';
import { bundledPluginPath, readableFile, stateHome } from './paths.js';
import { resolveClaude, runInherited } from './process.js';
import { effortSchema, mcpServerSchema, permissionModeSchema } from './schema.js';
import type { Config } from './schema.js';
import { SessionStore } from './sessions.js';
import { ConfigStore, redactConfig } from './storage.js';
import { json, showChecks, table } from './ui.js';
import { normalizeArguments } from './routing.js';
import { listedMcpServers } from './github.js';

interface ProfileOption {
  profile?: string;
}
interface ListOptions extends ProfileOption {
  json?: boolean;
}
interface McpOptions extends ProfileOption {
  transport: 'stdio' | 'http' | 'sse';
  command?: string;
  url?: string;
  argsJson?: string;
  env?: string[];
  header?: string[];
  replace?: boolean;
}

function pairs(values: string[], kind: string): Record<string, string> {
  const entries = values.map((value) => {
    const index = value.indexOf('=');
    if (index < 1) throw new UserError(`${kind} must use NAME=value syntax.`);
    return [value.slice(0, index), value.slice(index + 1)];
  });
  return Object.fromEntries(entries);
}

function append(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function jsonArray(raw: string): string[] {
  let result: unknown;
  try {
    result = JSON.parse(raw);
  } catch {
    throw new UserError('--args-json must be a JSON array of strings.');
  }
  if (!Array.isArray(result) || !result.every((value) => typeof value === 'string')) {
    throw new UserError('--args-json must be a JSON array of strings.');
  }
  return result as string[];
}

function profileOption(command: Command): Command {
  return command.option('--profile <name>', 'Profile to change (default: selected profile)');
}

function launchOptions(command: Command): Command {
  return command
    .option('--profile <name>', 'Profile for this session')
    .option('--config <file>', 'Explicit project configuration overlay')
    .option('--agent <name>', 'Reusable SuperClaudeCode agent')
    .option('--model <model>', 'Claude model alias or ID')
    .addOption(new Option('--effort <level>', 'Reasoning effort').choices(effortSchema.options))
    .addOption(
      new Option('--permission-mode <mode>', 'Native Claude permission mode').choices(
        permissionModeSchema.options,
      ),
    )
    .option('--name <name>', 'Display name for this session')
    .option('-p, --print', 'Print a response and exit; stdout is untouched')
    .option('--native-terminal', 'Use the native terminal without local /scc keyboard controls')
    .option('--github', 'Enable the default GitHub MCP server (default interactively)')
    .option('--no-github', 'Omit the GitHub MCP server for this launch')
    .option('--no-plugins', 'Omit wrapper-managed plugins for this launch')
    .option(
      '--integration',
      'Enable in-session management in print mode (on by default interactively)',
    )
    .option('--no-integration', 'Omit the built-in in-session management plugin')
    .option('--monitor', 'Opt in to asynchronous local activity hooks')
    .option('--no-monitor', 'Disable detailed activity hooks for this session')
    .addOption(new Option('--output-format <format>').choices(['text', 'json', 'stream-json']))
    .option('--verbose', 'Enable native verbose output')
    .option('--tools <tools>', 'Native built-in tool selection; empty string disables built-ins')
    .option('--allowed-tools <tools>', 'Native permission allow rule; repeatable', append)
    .option('--disallowed-tools <tools>', 'Native permission deny rule; repeatable', append)
    .option('--add-dir <path>', 'Additional native working directory; repeatable', append)
    .option('--max-turns <count>', 'Native print-mode turn limit', Number)
    .option('--max-budget-usd <amount>', 'Native print-mode budget', Number)
    .option('--strict-mcp', 'Load only explicit MCP configurations, as enforced by Claude')
    .option('--dry-run', 'Show the launch plan without starting Claude or saving a session');
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  argv = normalizeArguments(argv);
  const split = argv.indexOf('--');
  const wrapperArgs = split < 0 ? argv : argv.slice(0, split);
  const nativeArgs = split < 0 ? [] : argv.slice(split + 1);
  const store = new ConfigStore(stateHome());
  const manager = new Manager(store);
  const sessions = new SessionStore(store.home);
  const launcher = new Launcher(store, sessions);
  const metadata = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  const program = new Command()
    .name('superclaude')
    .description('SuperClaudeCode: integrated chat, workspaces, agents, tools and automation.')
    .version(metadata.version)
    .enablePositionalOptions()
    .showHelpAfterError('(Run superclaude --help.)')
    .exitOverride();
  const passthrough = new Set<Command>();
  program.hook('preAction', (_parent, command) => {
    if (nativeArgs.length && !passthrough.has(command)) {
      throw new UserError(
        'Arguments after -- are supported by chat, sessions resume and native only.',
      );
    }
  });
  const hub = async (): Promise<void> => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      program.outputHelp();
      return;
    }
    const { runHub } = await import('./hub.js');
    await runHub({ store, sessions, manager, launcher });
  };
  program.action(() => program.outputHelp());
  program.command('hub').description('Open the interactive terminal launcher').action(hub);

  const chat = launchOptions(
    program
      .command('chat')
      .aliases(['claude', 'run'])
      .description('Start an integrated SuperClaudeCode conversation'),
  )
    .argument('[prompt]', 'Optional initial prompt; quote it as one argument')
    .option('-w, --workspace <name>', 'Registered workspace')
    .option('-C, --cwd <path>', 'Directory for this launch (overrides the default workspace)')
    .option('-r, --resume <id>', 'Resume a wrapper session by UUID or prefix')
    .option('-c, --continue', 'Resume the latest wrapper session in this workspace')
    .option('--ephemeral', 'Do not persist this print-mode session in either application')
    .action(async (prompt: string | undefined, options: LaunchOptions) => {
      process.exitCode = await launcher.launch({
        ...options,
        prompt,
        rawArgs: split < 0 ? undefined : nativeArgs,
      });
    });
  passthrough.add(chat);

  const native = program
    .command('native')
    .description('Forward directly to Claude; no wrapper profiles or session tracking')
    .argument('[arguments...]')
    .helpOption(false)
    .allowUnknownOption()
    .passThroughOptions()
    .action(async (args: string[]) => {
      const config = await store.read();
      const result = await runInherited(
        await resolveClaude(config.claudePath),
        [...args, ...nativeArgs],
        process.cwd(),
      );
      process.exitCode = result.code;
    });
  passthrough.add(native);

  program
    .command('doctor')
    .description('Check Claude installation, sign-in and local configuration')
    .option('--json', 'Machine-readable checks')
    .action(async (options: ListOptions) => {
      const checks = await doctor(store);
      if (options.json) json(checks);
      else showChecks(checks);
      if (checks.some((check) => check.status === 'error')) process.exitCode = 1;
    });

  const workspace = program.command('workspace').alias('ws').description('Manage named workspaces');
  const listWorkspaces = async (options: ListOptions = {}): Promise<void> => {
    const config = await store.read();
    const rows = Object.entries(config.workspaces).map(([name, entry]) => ({
      name,
      ...entry,
      default: config.defaultWorkspace === name,
    }));
    if (options.json) json(rows);
    else
      table(
        ['WORKSPACE', 'PATH', 'PROFILE'],
        rows.map((row) => [
          `${row.default ? '* ' : ''}${row.name}`,
          row.path,
          row.profile || '(default)',
        ]),
      );
  };
  workspace.action(() => listWorkspaces());
  workspace.command('list').option('--json').action(listWorkspaces);
  workspace
    .command('add <name> [path]')
    .description('Register an existing directory (does not change its files)')
    .option('--profile <name>', 'Assign a profile')
    .action(async (name: string, root: string | undefined, options: ProfileOption) => {
      await manager.addWorkspace(name, root || process.cwd(), options.profile);
      console.log(`Registered workspace ${name}.`);
    });
  workspace
    .command('use <name>')
    .description('Set the default workspace')
    .action(async (name: string) => {
      await manager.useWorkspace(name);
      console.log(`Default workspace: ${name}`);
    });
  workspace
    .command('clear')
    .description('Use the current directory by default')
    .action(async () => {
      await store.update((config) => {
        delete config.defaultWorkspace;
      });
      console.log('Default workspace cleared; chat uses the current directory.');
    });
  workspace
    .command('remove <name>')
    .description('Unregister only; never delete workspace files')
    .action(async (name: string) => {
      await manager.removeWorkspace(name);
      console.log(`Unregistered ${name}; workspace files were not changed.`);
    });

  const profile = program.command('profile').description('Manage reusable Claude launch profiles');
  const listProfiles = async (options: ListOptions = {}): Promise<void> => {
    const config = await store.read();
    if (options.json) {
      json({
        defaultProfile: config.defaultProfile,
        profiles: (redactConfig(config) as Config).profiles,
      });
    } else {
      table(
        ['PROFILE', 'MODEL', 'PERMISSIONS', 'MCP', 'PLUGINS'],
        Object.entries(config.profiles).map(([name, entry]) => [
          `${config.defaultProfile === name ? '* ' : ''}${name}`,
          entry.model || '(Claude default)',
          entry.permissionMode,
          Object.keys(entry.mcpServers).length,
          entry.plugins.length + Number(entry.bundledPlugin),
        ]),
      );
    }
  };
  profile.action(() => listProfiles());
  profile.command('list').option('--json').action(listProfiles);
  profile
    .command('create <name>')
    .option('--from <profile>', 'Clone a profile')
    .action(async (name: string, options: { from?: string }) => {
      await manager.createProfile(name, options.from);
      console.log(`Created profile ${name}.`);
    });
  profile.command('use <name>').action(async (name: string) => {
    await manager.useProfile(name);
    console.log(`Default profile: ${name}`);
  });
  profile
    .command('show [name]')
    .description('Show a profile with sensitive MCP fields redacted')
    .action(async (name?: string) => {
      const config = redactConfig(await store.read()) as Config;
      json(getProfile(config, name));
    });
  profile
    .command('set <name>')
    .option('--model <model>')
    .option('--agent <name>')
    .option('--clear-agent')
    .addOption(new Option('--effort <level>').choices(effortSchema.options))
    .addOption(new Option('--permission-mode <mode>').choices(permissionModeSchema.options))
    .option('--system-prompt-file <path>', 'Append this text file to Claude instructions')
    .option('--strict-mcp', 'Ignore ambient MCP configuration')
    .option('--no-strict-mcp', 'Allow ambient MCP configuration')
    .option('--bundled-plugin', 'Enable the bundled commands')
    .option('--no-bundled-plugin', 'Disable the bundled commands')
    .option('--github', 'Enable the default GitHub MCP server')
    .option('--no-github', 'Disable the default GitHub MCP server')
    .option('--monitoring', 'Enable asynchronous activity hooks for this profile')
    .option('--no-monitoring', 'Disable detailed activity hooks')
    .option('--clear-model')
    .option('--clear-effort')
    .option('--clear-system-prompt')
    .action(async (name: string, options: ProfilePatch) => {
      if (!Object.keys(options).length)
        throw new UserError('Specify at least one profile setting.');
      await manager.setProfile(name, options);
      console.log(`Updated profile ${name}.`);
    });
  profile.command('remove <name>').action(async (name: string) => {
    await manager.removeProfile(name);
    console.log(`Removed profile ${name}.`);
  });

  const mcp = program.command('mcp').description('Configure profile-scoped MCP servers');
  const listMcp = async (options: ListOptions = {}): Promise<void> => {
    const config = redactConfig(await store.read()) as Config;
    const selected = getProfile(config, options.profile);
    const servers = listedMcpServers(selected);
    if (options.json) json(servers);
    else
      table(
        ['SERVER', 'TRANSPORT'],
        Object.entries(servers).map(([name, server]) => [name, server.type || 'stdio']),
      );
  };
  mcp.action(() => listMcp());
  profileOption(mcp.command('list')).option('--json').action(listMcp);
  profileOption(mcp.command('add <name>'))
    .addOption(new Option('--transport <type>').choices(['stdio', 'http', 'sse']).default('stdio'))
    .option('--command <executable>', 'stdio executable, without embedded arguments')
    .option('--args-json <json>', 'stdio arguments as a JSON string array')
    .option('--env <NAME=value>', 'stdio environment entry; repeatable', append, [])
    .option('--url <url>', 'HTTP or SSE endpoint')
    .option('--header <NAME=value>', 'Remote header; repeatable', append, [])
    .option('--replace', 'Replace an existing server')
    .action(async (name: string, options: McpOptions) => {
      if (options.transport === 'stdio' && (options.url || options.header?.length)) {
        throw new UserError('stdio uses --command, --args-json and --env, not --url or --header.');
      }
      if (
        options.transport !== 'stdio' &&
        (options.command || options.argsJson || options.env?.length)
      ) {
        throw new UserError('Remote transports use --url and --header, not stdio options.');
      }
      const server =
        options.transport === 'stdio'
          ? {
              type: 'stdio',
              command: options.command,
              args: jsonArray(options.argsJson || '[]'),
              env: pairs(options.env || [], '--env'),
            }
          : {
              type: options.transport,
              url: options.url,
              headers: pairs(options.header || [], '--header'),
            };
      await manager.addMcp(name, mcpServerSchema.parse(server), options.profile, options.replace);
      console.log(`Configured MCP server ${name}.`);
    });
  profileOption(mcp.command('import <file>'))
    .description('Import a Claude-format {mcpServers:{...}} JSON file')
    .option('--replace', 'Replace colliding server names')
    .action(async (file: string, options: ProfileOption & { replace?: boolean }) => {
      console.log(
        `Imported ${await manager.importMcp(file, options.profile, options.replace)} MCP server(s).`,
      );
    });
  profileOption(mcp.command('remove <name>')).action(
    async (name: string, options: ProfileOption) => {
      await manager.removeMcp(name, options.profile);
      console.log(`Removed MCP server ${name}.`);
    },
  );

  const plugin = program
    .command('plugin')
    .alias('plugins')
    .description('Load local Claude-native plugins');
  const listPlugins = async (options: ListOptions = {}): Promise<void> => {
    const selected = getProfile(await store.read(), options.profile);
    const rows = [
      ...(selected.bundledPlugin ? [{ path: bundledPluginPath, bundled: true }] : []),
      ...selected.plugins.map((root) => ({ path: root, bundled: false })),
    ];
    if (options.json) json(rows);
    else
      table(
        ['PLUGIN PATH', 'SOURCE'],
        rows.map((row) => [row.path, row.bundled ? 'bundled' : 'local']),
      );
  };
  plugin.action(() => listPlugins());
  profileOption(plugin.command('list')).option('--json').action(listPlugins);
  profileOption(plugin.command('add <path>'))
    .description('Register a trusted local plugin; files are not copied')
    .action(async (root: string, options: ProfileOption) => {
      console.log(`Registered plugin ${await manager.addPlugin(root, options.profile)}.`);
    });
  profileOption(plugin.command('remove <path>'))
    .description('Unregister only; never delete plugin files')
    .action(async (root: string, options: ProfileOption) => {
      await manager.removePlugin(root, options.profile);
      console.log('Unregistered plugin; its files were not changed.');
    });

  const session = program
    .command('sessions')
    .alias('session')
    .description('Manage native Claude Code sessions and their SCC execution settings');
  const listSessions = async (
    options: { json?: boolean; workspace?: string; all?: boolean } = {},
  ): Promise<void> => {
    let rows = await sessions.list();
    if (options.workspace) rows = rows.filter((entry) => entry.workspace === options.workspace);
    if (!options.all) rows = rows.slice(0, 20);
    if (options.json) json(rows);
    else
      table(
        ['ID', 'NAME', 'STATUS', 'PROFILE', 'UPDATED'],
        rows.map((row) => [row.id.slice(0, 8), row.name, row.status, row.profile, row.updatedAt]),
      );
  };
  session.action(() => listSessions());
  session
    .command('list')
    .option('--json')
    .option('--all', 'Include more than 20 sessions')
    .option('--workspace <name>')
    .action(listSessions);
  const resume = launchOptions(session.command('resume <id> [prompt]')).action(
    async (id: string, prompt: string | undefined, options: LaunchOptions) => {
      process.exitCode = await launcher.launch({
        ...options,
        resume: id,
        prompt,
        rawArgs: split < 0 ? undefined : nativeArgs,
      });
    },
  );
  passthrough.add(resume);
  session
    .command('rename <id> <name>')
    .description('Rename the native Claude session immediately')
    .action(async (id: string, name: string) => {
      await sessions.rename(id, name);
      console.log('Session renamed.');
    });
  session
    .command('forget <id>')
    .description('Remove wrapper metadata only; Claude transcript remains intact')
    .action(async (id: string) => {
      await sessions.forget(id);
      console.log('Wrapper session forgotten; the native Claude transcript was not changed.');
    });

  const config = program
    .command('config')
    .description('Inspect wrapper settings; never edits Claude global settings');
  config.command('path').action(() => console.log(store.file));
  config
    .command('show')
    .description('Print configuration with sensitive MCP fields redacted')
    .action(async () => {
      json(redactConfig(await store.read()));
    });
  config
    .command('set-claude <path>')
    .description('Use a specific existing Claude executable or cli.js')
    .action(async (file: string) => {
      const target = await readableFile(file);
      await resolveClaude(target, { ...process.env, SUPERCLAUDE_BIN: undefined });
      await store.update((next) => {
        next.claudePath = target;
      });
      console.log(`Claude executable: ${target}`);
    });
  config
    .command('reset-claude')
    .description('Return to automatic executable discovery')
    .action(async () => {
      await store.update((next) => {
        delete next.claudePath;
      });
      console.log('Claude executable override cleared.');
    });
  if (!['chat', 'claude', 'run'].includes(wrapperArgs[0] || '')) {
    const { registerProductCommands } = await import('./commands.js');
    registerProductCommands(program, {
      store,
      sessions,
      manager,
      nativeArgs,
      allowPassthrough: (command) => passthrough.add(command),
    });
  }
  await program.parseAsync(wrapperArgs, { from: 'user' });
}

async function main(): Promise<void> {
  try {
    await runCli();
  } catch (error) {
    if (error instanceof CommanderError) {
      process.exitCode = error.exitCode;
    } else if (
      error instanceof Error &&
      ['ExitPromptError', 'AbortPromptError'].includes(error.name)
    ) {
      process.stderr.write('\n');
      process.exitCode = 130;
    } else {
      console.error(pc.red(`Error: ${messageOf(error)}`));
      process.exitCode = 1;
    }
  }
}

await main();
