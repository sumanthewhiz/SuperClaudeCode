import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import pc from 'picocolors';
import { z } from 'zod';
import { UserError } from './errors.js';
import { getProfile, getWorkspace, inspectPlugin } from './manager.js';
import { bundledPluginPath, directory, entryPath, readableFile, samePath } from './paths.js';
import { mergeProfile, readProject } from './project.js';
import { requireLocalCommands, resolveClaude, runInherited } from './process.js';
import type { Executable, ProcessResult } from './process.js';
import { profileSchema, sessionSchema } from './schema.js';
import type { Profile, Session, SessionConfiguration } from './schema.js';
import type { SessionStore } from './sessions.js';
import type { ConfigStore } from './storage.js';
import { defaultGithubServer, githubToken } from './github.js';
import { launchSettings, nativeSettings, withoutNativeArguments } from './session-config.js';

const MCP_PATH = '<generated-mcp-config>';
const HOOKS_PATH = '<generated-session-settings>';

export interface LaunchOptions {
  workspace?: string;
  cwd?: string;
  profile?: string;
  config?: string;
  agent?: string;
  model?: string;
  effort?: Profile['effort'];
  permissionMode?: Profile['permissionMode'];
  name?: string;
  prompt?: string;
  print?: boolean;
  ephemeral?: boolean;
  plugins?: boolean;
  integration?: boolean;
  monitor?: boolean;
  strictMcp?: boolean;
  resume?: string;
  continue?: boolean;
  dryRun?: boolean;
  rawArgs?: string[];
  outputFormat?: 'text' | 'json' | 'stream-json';
  verbose?: boolean;
  tools?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  addDir?: string[];
  maxTurns?: number;
  maxBudgetUsd?: number;
  nativeTerminal?: boolean;
  github?: boolean;
  enginePath?: string;
  restartNotice?: boolean;
}

export interface LaunchPlan {
  executable: Executable;
  cwd: string;
  workspace?: string;
  profileName: string;
  profile: Profile;
  id: string | null;
  name: string;
  previous?: Session;
  print: boolean;
  args: string[];
  mcpConfigIndex?: number;
  hooksConfigIndex?: number;
  projectConfig?: string;
  builtinGithub: boolean;
  configuration: SessionConfiguration;
  settings?: Record<string, unknown>;
}

function validateNativeArgs(args: string[]): void {
  const managed = [
    '--session-id',
    '--resume',
    '--continue',
    '--fork-session',
    '--no-session-persistence',
    '--name',
    '--worktree',
    '--help',
    '--version',
  ];
  for (const arg of args) {
    const flag = arg.split('=')[0]!;
    if (managed.includes(flag) || /^-[rcwnhv]/.test(flag)) {
      throw new UserError(
        `"${flag}" changes managed session identity or does not start a chat. Use the wrapper's --resume, --continue, --name or --ephemeral option, or scc native -- <Claude arguments>.`,
      );
    }
    if (arg === '--') throw new UserError('Only one -- argument separator is supported.');
  }
}

export class Launcher {
  constructor(
    readonly config: ConfigStore,
    readonly sessions: SessionStore,
    private readonly runner: typeof runInherited = runInherited,
  ) {}

  async plan(options: LaunchOptions): Promise<LaunchPlan> {
    if (options.cwd && options.workspace)
      throw new UserError('Choose --cwd or --workspace, not both.');
    if (options.resume && options.continue)
      throw new UserError('Choose --resume or --continue, not both.');
    if (options.resume && (options.cwd || options.workspace)) {
      throw new UserError(
        'A resumed session uses its saved workspace. Omit --cwd and --workspace.',
      );
    }
    if (options.ephemeral && (options.resume || options.continue)) {
      throw new UserError('Ephemeral chats cannot resume a saved session.');
    }
    const config = await this.config.read();
    let previous = options.resume ? await this.sessions.find(options.resume) : undefined;
    let workspaceName = options.cwd ? undefined : (options.workspace ?? config.defaultWorkspace);
    let workspace = workspaceName ? getWorkspace(config, workspaceName) : undefined;
    let cwd: string;
    if (previous) {
      if (!previous.cwd)
        throw new UserError(
          'This native session has no saved working directory. Resume it with scc native -- --resume first.',
        );
      cwd = await directory(previous.cwd);
      workspaceName = previous.workspace;
      workspace = undefined;
    } else {
      cwd = await directory(options.cwd ?? workspace?.path ?? process.cwd());
    }
    if (options.continue) {
      previous = (await this.sessions.list()).find((session) => samePath(session.cwd, cwd));
      if (!previous)
        throw new UserError('No saved Claude session exists in this workspace to continue.');
      workspaceName = previous.workspace;
    }
    const saved = previous ? await this.sessions.configuration(previous.id) : undefined;
    const useSavedProfile = Boolean(
      saved && options.profile === undefined && options.config === undefined,
    );
    const requested = options;
    options = {
      ...saved?.options,
      ...Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)),
    };
    let raw = options.rawArgs || [];
    validateNativeArgs(raw);
    const projectFile = options.config ?? previous?.projectConfig;
    const project = projectFile && !useSavedProfile ? await readProject(projectFile) : undefined;
    const profileName =
      options.profile ??
      previous?.profile ??
      project?.profile ??
      workspace?.profile ??
      config.defaultProfile;
    const profile = useSavedProfile
      ? structuredClone(saved!.profile)
      : mergeProfile(structuredClone(getProfile(config, profileName)), project?.settings || {});
    if (options.agent) profile.agent = options.agent;
    if (options.model) profile.model = options.model;
    if (options.effort) profile.effort = options.effort;
    if (options.permissionMode || (!useSavedProfile && previous?.permissionMode))
      profile.permissionMode = options.permissionMode || previous!.permissionMode!;
    if (options.strictMcp !== undefined) profile.strictMcp = options.strictMcp;
    if (options.monitor !== undefined) profile.monitoring = options.monitor;
    profileSchema.parse(profile);
    if (requested.rawArgs === undefined && saved) {
      const replaced: string[] = [];
      if (requested.model !== undefined) replaced.push('--model');
      if (requested.effort !== undefined) replaced.push('--effort');
      if (requested.permissionMode !== undefined)
        replaced.push('--permission-mode', '--dangerously-skip-permissions');
      if (requested.tools !== undefined) replaced.push('--tools');
      if (requested.allowedTools !== undefined) replaced.push('--allowedTools');
      if (requested.disallowedTools !== undefined) replaced.push('--disallowedTools');
      if (requested.addDir !== undefined) replaced.push('--add-dir');
      raw = withoutNativeArguments(raw, replaced);
    }
    const print = options.print === true || raw.includes('-p') || raw.includes('--print');
    const hasGithub = Object.hasOwn(profile.mcpServers, 'github');
    const useGithub = options.github ?? (profile.github && (!print || hasGithub));
    const builtinGithub = useGithub && !hasGithub;
    const integration =
      options.plugins !== false && (options.integration ?? (!print && profile.bundledPlugin));
    const agentDefinition = profile.agent
      ? useSavedProfile && requested.agent === undefined
        ? saved!.agentDefinition
        : { ...config.agents, ...project?.agents }[profile.agent]
      : undefined;
    if (profile.agent && !agentDefinition)
      throw new UserError(`Unknown agent "${profile.agent}". Run scc agent list.`);
    const settings =
      requested.rawArgs !== undefined ? await nativeSettings(raw, cwd) : saved?.settings;
    const rawSettings = raw.some((arg) => arg.split('=')[0] === '--settings');
    if (profile.monitoring && rawSettings)
      throw new UserError('Use --monitor or native --settings, not both.');
    raw = withoutNativeArguments(raw, ['--settings']);
    const configuration: SessionConfiguration = {
      version: 1,
      runId: randomUUID(),
      profile: structuredClone(profile),
      ...(agentDefinition ? { agentDefinition: structuredClone(agentDefinition) } : {}),
      ...(settings ? { settings: structuredClone(settings) } : {}),
      ...(saved?.permissions ? { permissions: structuredClone(saved.permissions) } : {}),
      options: {
        github: useGithub,
        plugins: options.plugins !== false,
        integration,
        ...(options.tools !== undefined ? { tools: options.tools } : {}),
        ...(options.allowedTools !== undefined ? { allowedTools: [...options.allowedTools] } : {}),
        ...(options.disallowedTools !== undefined
          ? { disallowedTools: [...options.disallowedTools] }
          : {}),
        ...(options.addDir !== undefined ? { addDir: [...options.addDir] } : {}),
        rawArgs: raw.filter((arg) => arg !== '-p' && arg !== '--print'),
      },
    };
    if (builtinGithub) profile.mcpServers.github = defaultGithubServer();
    if (!useGithub) delete profile.mcpServers.github;
    if (options.integration && options.plugins === false) {
      throw new UserError('--integration and --no-plugins cannot be combined.');
    }
    if (profile.monitoring && options.ephemeral) {
      throw new UserError(
        'Detailed monitoring needs a persistent session. Omit --monitor or --ephemeral.',
      );
    }
    if (integration) {
      if (Object.hasOwn(profile.mcpServers, 'superclaude')) {
        throw new UserError(
          'MCP server name "superclaude" is reserved while the built-in integration is enabled.',
        );
      }
      profile.mcpServers.superclaude = {
        type: 'stdio',
        command: process.execPath,
        args: [
          path.join(bundledPluginPath, 'scripts', 'control.cjs'),
          '--owner-pid',
          String(process.pid),
          '--state',
          this.config.home,
        ],
      };
    }
    if (options.ephemeral && !print) {
      throw new UserError(
        '--ephemeral requires --print; interactive chats need native persistence.',
      );
    }
    const id = options.ephemeral ? null : (previous?.id ?? randomUUID());
    const name = sessionSchema.shape.name.parse(
      options.name ??
        previous?.name ??
        `${workspaceName || path.basename(cwd) || 'Claude'} session`,
    );
    const args: string[] = [];
    let mcpConfigIndex: number | undefined;
    let hooksConfigIndex: number | undefined;
    if (previous) args.push('--resume', previous.id);
    else if (id) args.push('--session-id', id);
    if (id && (!previous || options.name !== undefined || previous.namePending))
      args.push('--name', name);
    if (options.ephemeral) args.push('--no-session-persistence');
    if (profile.permissionMode !== 'inherit')
      args.push('--permission-mode', profile.permissionMode);
    if (profile.model) args.push('--model', profile.model);
    if (profile.effort) args.push('--effort', profile.effort);
    if (profile.agent) {
      args.push(
        '--agents',
        JSON.stringify({ [profile.agent]: agentDefinition }),
        '--agent',
        profile.agent,
      );
    }
    if (profile.systemPromptFile) {
      args.push('--append-system-prompt-file', await readableFile(profile.systemPromptFile));
    }
    if (Object.keys(profile.mcpServers).length || profile.strictMcp) {
      mcpConfigIndex = args.length + 1;
      args.push('--mcp-config', MCP_PATH);
    }
    if (profile.strictMcp) args.push('--strict-mcp-config');
    const sessionSettings = launchSettings(configuration);
    if (profile.monitoring || sessionSettings) {
      hooksConfigIndex = args.length + 1;
      args.push('--settings', HOOKS_PATH);
    }
    if (options.plugins !== false) {
      const plugins = [...(integration ? [bundledPluginPath] : []), ...profile.plugins];
      for (const plugin of plugins) args.push('--plugin-dir', (await inspectPlugin(plugin)).path);
    }
    if (options.print) args.push('--print');
    if (options.outputFormat) args.push('--output-format', options.outputFormat);
    if (options.verbose) args.push('--verbose');
    if (options.tools !== undefined) args.push('--tools', options.tools);
    for (const value of options.allowedTools || []) args.push('--allowedTools', value);
    for (const value of options.disallowedTools || []) args.push('--disallowedTools', value);
    for (const value of options.addDir || []) args.push('--add-dir', value);
    if (options.maxTurns !== undefined)
      args.push('--max-turns', String(z.number().int().positive().parse(options.maxTurns)));
    if (options.maxBudgetUsd !== undefined)
      args.push('--max-budget-usd', String(z.number().positive().parse(options.maxBudgetUsd)));
    args.push(...raw);
    if (options.prompt !== undefined) args.push('--', options.prompt);
    return {
      executable: await resolveClaude(
        options.enginePath || config.claudePath,
        options.enginePath ? {} : process.env,
      ),
      cwd,
      workspace: workspaceName,
      profileName,
      profile,
      id,
      name,
      previous,
      print,
      args,
      mcpConfigIndex,
      hooksConfigIndex,
      projectConfig: project?.file ?? (useSavedProfile ? previous?.projectConfig : undefined),
      builtinGithub,
      configuration,
      settings: sessionSettings,
    };
  }

  async launch(options: LaunchOptions): Promise<number> {
    if (
      this.runner === runInherited &&
      !options.nativeTerminal &&
      !options.dryRun &&
      !options.print &&
      !options.rawArgs?.some((arg) => arg === '-p' || arg === '--print') &&
      process.platform === 'win32' &&
      process.stdin.isTTY &&
      process.stdout.isTTY
    ) {
      const { runWorkspaceConsole } = await import('./console.js');
      return runWorkspaceConsole(this.config, this.sessions, options);
    }
    const plan = await this.plan(options);
    if (!options.dryRun && !plan.print && !process.stdin.isTTY) {
      throw new UserError('Interactive chat needs a terminal. Use --print for scripts and pipes.');
    }
    if (!options.dryRun && plan.configuration.options.integration)
      await requireLocalCommands(plan.executable, plan.cwd);
    if (plan.id && !plan.previous && options.name === undefined) {
      plan.name = await this.sessions.nextDefaultName(plan.name, !options.dryRun);
      plan.args[plan.args.indexOf('--name') + 1] = plan.name;
    }
    if (options.dryRun) {
      process.stdout.write(
        `${JSON.stringify(
          {
            executable: plan.executable.command,
            args: [...plan.executable.prefixArgs, ...plan.args],
            cwd: plan.cwd,
            profile: plan.profileName,
            projectConfig: plan.projectConfig,
            agent: plan.profile.agent,
            permissionMode: plan.profile.permissionMode,
            sessionId: plan.id,
            resuming: Boolean(plan.previous),
            mcpServers: Object.keys(plan.profile.mcpServers),
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }
    let runtime: string | undefined;
    let release: (() => Promise<void>) | undefined;
    let record: Session | undefined;
    let result: ProcessResult | undefined;
    try {
      const token = plan.builtinGithub ? await githubToken() : undefined;
      let args = plan.args;
      if (plan.mcpConfigIndex !== undefined || plan.hooksConfigIndex !== undefined) {
        const root = path.join(this.config.home, 'runtime');
        await mkdir(root, { recursive: true, mode: 0o700 });
        runtime = await mkdtemp(path.join(root, 'launch-'));
        if (process.platform !== 'win32') await chmod(runtime, 0o700);
        args = [...args];
        if (plan.mcpConfigIndex !== undefined) {
          const file = path.join(runtime, 'mcp.json');
          const servers = structuredClone(plan.profile.mcpServers);
          if (token && plan.builtinGithub) {
            servers.github = {
              ...defaultGithubServer(),
              headers: { Authorization: 'Bearer ${SUPERCLAUDE_GITHUB_TOKEN}' },
            };
          }
          await writeFile(file, JSON.stringify({ mcpServers: servers }), {
            encoding: 'utf8',
            mode: 0o600,
          });
          args[plan.mcpConfigIndex] = file;
        }
        if (plan.hooksConfigIndex !== undefined) {
          const file = path.join(runtime, 'settings.json');
          const settings = structuredClone(plan.settings || {});
          const hook = {
            type: 'command',
            command: '"${SUPERCLAUDE_NODE}" "${SUPERCLAUDE_EVENT_SCRIPT}"',
            async: true,
            timeout: 5,
          };
          const hooks = Object.fromEntries(
            [
              'SessionStart',
              'UserPromptSubmit',
              'PostToolUse',
              'PostToolUseFailure',
              'Stop',
              'SessionEnd',
            ].map((event) => [event, [{ hooks: [hook] }]]),
          );
          if (plan.profile.monitoring) {
            const existing = z.record(z.string(), z.array(z.unknown())).parse(settings.hooks || {});
            for (const [event, entries] of Object.entries(hooks))
              existing[event] = [...(existing[event] || []), ...entries];
            settings.hooks = existing;
          }
          await writeFile(file, JSON.stringify(settings), { encoding: 'utf8', mode: 0o600 });
          args[plan.hooksConfigIndex] = file;
        }
      }
      if (plan.id) {
        release = await this.sessions.lock(plan.id);
        let latest: Session | undefined;
        if (plan.previous) {
          latest = await this.sessions.read(plan.id);
          if (await this.sessions.isActive(plan.id))
            throw new UserError('This session is still active in another process.');
        }
        if (latest?.status === 'running' && latest.pid !== process.pid) {
          throw new UserError('This session is still active in another process.');
        }
        const now = new Date().toISOString();
        record = {
          id: plan.id,
          name: plan.name,
          cwd: plan.cwd,
          workspace: plan.workspace,
          profile: plan.profileName,
          projectConfig: plan.projectConfig,
          agent: plan.profile.agent,
          createdAt: latest?.createdAt ?? now,
          permissionMode: options.permissionMode ?? latest?.permissionMode,
          namePending: latest?.namePending,
          updatedAt: now,
          status: 'running',
          pid: process.pid,
          exitCode: null,
          launches: (latest?.launches ?? 0) + 1,
        };
        await this.sessions.save(record);
        await this.sessions.saveConfiguration(plan.id, plan.configuration);
      }
      if (process.stderr.isTTY && !plan.print) {
        if (this.runner === runInherited) {
          const { showSplash } = await import('./splash.js');
          showSplash();
        }
        process.stderr.write(
          `\n${pc.bold(pc.cyan('SuperClaudeCode'))}  ${plan.profileName}  ${plan.cwd}\n${pc.dim(
            `${plan.previous ? 'Resuming' : 'Session'} ${plan.id?.slice(0, 8)} | /scc:help for workspace, profile and session tools.`,
          )}\n\n`,
        );
      }
      result = await this.runner(plan.executable, args, plan.cwd, {
        ...process.env,
        ...(token ? { SUPERCLAUDE_GITHUB_TOKEN: token } : {}),
        SUPERCLAUDE_HOME: this.config.home,
        SUPERCLAUDE_ENTRY: entryPath,
        SUPERCLAUDE_NODE: process.execPath,
        SUPERCLAUDE_COMMAND_SCRIPT: path.join(bundledPluginPath, 'scripts', 'local-command.cjs'),
        SUPERCLAUDE_UPDATE_FILE: path.join(this.config.home, 'engine-update.json'),
        SUPERCLAUDE_EVENT_SCRIPT: path.join(bundledPluginPath, 'scripts', 'event.cjs'),
        SUPERCLAUDE_SESSION_ID: plan.id || '',
        SUPERCLAUDE_RUN_ID: plan.configuration.runId,
        SUPERCLAUDE_SESSION_EFFORT: plan.profile.effort || '',
        SUPERCLAUDE_RESTART_SESSION_ID: options.restartNotice && plan.previous ? plan.id || '' : '',
        SUPERCLAUDE_PROFILE: plan.profileName,
        SUPERCLAUDE_WORKSPACE: plan.workspace || '',
        SUPERCLAUDE_PROJECT_CONFIG: plan.projectConfig || '',
        SUPERCLAUDE_CONTEXT: JSON.stringify({
          cwd: plan.cwd,
          workspace: plan.workspace || null,
          profile: plan.profileName,
          projectConfig: plan.projectConfig || null,
          sessionId: plan.id,
          permissionMode: plan.profile.permissionMode,
          model: plan.profile.model || 'Claude default',
          effort: plan.profile.effort || null,
          agent: plan.profile.agent || null,
          mcpServers: Object.keys(plan.profile.mcpServers),
          plugins: args.filter((argument) => argument === '--plugin-dir').length,
        }),
      });
      return result.code;
    } finally {
      try {
        if (record) {
          const latestConfiguration = await this.sessions.configuration(record.id);
          if (latestConfiguration)
            record.permissionMode = latestConfiguration.profile.permissionMode;
          if (result && (result.code === 0 || result.code === 130)) delete record.namePending;
          record.exitCode = result?.code ?? 1;
          record.status =
            result?.signal || result?.code === 130 || result?.code === 143
              ? 'interrupted'
              : result?.code === 0
                ? 'completed'
                : 'failed';
          record.updatedAt = new Date().toISOString();
          if (result?.keepActive) record.status = 'running';
          else delete record.pid;
          await this.sessions.save(record);
        }
      } finally {
        try {
          await release?.();
        } finally {
          if (runtime) await rm(runtime, { recursive: true, force: true });
        }
      }
    }
  }
}
