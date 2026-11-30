import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Command } from 'commander';
import { Option } from 'commander';
import { z } from 'zod';
import { compareJobs, JobStore, loadCases, runCases } from './automation.js';
import type { RunCasesOptions } from './automation.js';
import { contextSnapshot, sessionEvents } from './context.js';
import { UserError } from './errors.js';
import type { Manager } from './manager.js';
import { readableFile } from './paths.js';
import { resolveClaude, runInherited } from './process.js';
import { readProject } from './project.js';
import { agentSchema, nameSchema, profileSchema } from './schema.js';
import type { SessionStore } from './sessions.js';
import { readJson } from './storage.js';
import type { ConfigStore } from './storage.js';
import { json, table } from './ui.js';
import { watchState } from './watch.js';

interface Context {
  store: ConfigStore;
  sessions: SessionStore;
  manager: Manager;
  nativeArgs: string[];
  allowPassthrough(command: Command): void;
}

async function cancellable<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    return await run(controller.signal);
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
    if (controller.signal.aborted) process.exitCode = 130;
  }
}

export function registerProductCommands(program: Command, context: Context): void {
  const { store, sessions, manager } = context;
  const child = (name: string): Command => {
    const command = program.commands.find((entry) => entry.name() === name);
    if (!command) throw new Error(`Command not registered: ${name}`);
    return command;
  };
  const forward = (parent: Command, name: string, description: string, prefix: string[]): void => {
    parent.enablePositionalOptions();
    const command = parent
      .command(`${name} [arguments...]`)
      .description(description)
      .helpOption(false)
      .allowUnknownOption()
      .passThroughOptions()
      .action(async (args: string[]) => {
        const config = await store.read();
        const result = await runInherited(
          await resolveClaude(config.claudePath),
          [...prefix, ...args, ...context.nativeArgs],
          process.cwd(),
        );
        process.exitCode = result.code;
      });
    context.allowPassthrough(command);
  };

  program
    .command('status')
    .description('Show the current wrapper context')
    .option('--json')
    .action(async (options: { json?: boolean }) => {
      const snapshot = await contextSnapshot(store);
      if (options.json) json(snapshot);
      else table(['SETTING', 'VALUE'], Object.entries(snapshot));
    });
  forward(program, 'auth', 'Sign in, sign out or inspect authentication through this CLI', [
    'auth',
  ]);
  forward(program, 'update', 'Update the underlying Claude engine without leaving this CLI', [
    'update',
  ]);
  forward(program, 'marketplace', 'Manage Claude-native plugin marketplaces through this CLI', [
    'plugin',
    'marketplace',
  ]);

  const plugin = child('plugin');
  for (const action of ['install', 'uninstall', 'update', 'enable', 'disable', 'validate']) {
    forward(plugin, action, `${action} a Claude-native plugin`, ['plugin', action]);
  }
  forward(plugin, 'installed', 'List plugins installed by the native package manager', [
    'plugin',
    'list',
  ]);

  const agent = program
    .command('agent')
    .alias('agents')
    .description('Manage reusable coding agents');
  const listAgents = async (options: { json?: boolean } = {}): Promise<void> => {
    const config = await store.read();
    const rows = Object.entries(config.agents).map(([name, item]) => ({
      name,
      description: item.description,
      model: item.model || 'inherit',
      tools: item.tools || 'native defaults',
    }));
    if (options.json) json(rows);
    else
      table(
        ['AGENT', 'DESCRIPTION', 'MODEL'],
        rows.map((item) => [item.name, item.description, item.model]),
      );
  };
  agent.action(() => listAgents());
  agent.command('list').option('--json').action(listAgents);
  agent
    .command('create <name>')
    .requiredOption('--description <text>')
    .requiredOption('--instructions-file <file>')
    .option('--tools <names>', 'Comma-separated native tool names')
    .addOption(new Option('--model <model>').choices(['inherit', 'sonnet', 'opus', 'haiku']))
    .option('--replace')
    .action(
      async (
        name: string,
        options: {
          description: string;
          instructionsFile: string;
          tools?: string;
          model?: 'inherit' | 'sonnet' | 'opus' | 'haiku';
          replace?: boolean;
        },
      ) => {
        await manager.createAgent(
          name,
          {
            description: options.description,
            prompt: await readFile(await readableFile(options.instructionsFile), 'utf8'),
            ...(options.tools === undefined
              ? {}
              : {
                  tools: options.tools
                    .split(',')
                    .map((tool) => tool.trim())
                    .filter(Boolean),
                }),
            ...(options.model ? { model: options.model } : {}),
          },
          options.replace,
        );
        console.log(`Created agent ${name}. Select it with scc --agent ${name}.`);
      },
    );
  agent
    .command('import <name> <file>')
    .option('--replace')
    .action(async (name: string, file: string, options: { replace?: boolean }) => {
      await manager.createAgent(
        name,
        await readJson(await readableFile(file), agentSchema),
        options.replace,
      );
      console.log(`Imported agent ${name}.`);
    });
  agent.command('show <name>').action(async (name: string) => {
    const config = await store.read();
    if (!Object.hasOwn(config.agents, name)) throw new UserError(`Unknown agent "${name}".`);
    json(config.agents[name]);
  });
  agent.command('remove <name>').action(async (name: string) => {
    await manager.removeAgent(name);
    console.log(`Removed agent ${name}.`);
  });
  agent
    .command('scaffold <file>')
    .description('Write a portable, independently authored agent template')
    .action(async (file: string) => {
      await writeFile(
        path.resolve(file),
        `${JSON.stringify(
          {
            description: 'Review a focused change for correctness and missing tests.',
            prompt:
              'Read the project instructions and the changed code. Report concrete correctness issues with file references. Do not change files. Distinguish verified issues from uncertainty.',
            tools: ['Read', 'Grep', 'Glob'],
            model: 'inherit',
          },
          null,
          2,
        )}\n`,
        { flag: 'wx' },
      );
      console.log(`Created ${path.resolve(file)}.`);
    });

  child('profile')
    .command('import <name> <file>')
    .description('Import a validated profile, resolving local paths relative to its file')
    .action(async (name: string, file: string) => {
      nameSchema.parse(name);
      const source = await readableFile(file);
      const profile = await readJson(source, profileSchema);
      profile.plugins = profile.plugins.map((pluginPath) =>
        path.resolve(path.dirname(source), pluginPath),
      );
      if (profile.systemPromptFile)
        profile.systemPromptFile = path.resolve(path.dirname(source), profile.systemPromptFile);
      await store.update((config) => {
        if (Object.hasOwn(config.profiles, name))
          throw new UserError('A profile with this name already exists.');
        config.profiles[name] = profile;
      });
      console.log(`Imported profile ${name}.`);
    });
  child('config')
    .command('init [file]')
    .description('Create an explicit, portable project overlay')
    .action(async (file = 'superclaude.json') => {
      await writeFile(
        path.resolve(file),
        `${JSON.stringify({ version: 1, settings: {} }, null, 2)}\n`,
        { flag: 'wx' },
      );
      console.log(`Created ${path.resolve(file)}. Apply with scc --config ${file}.`);
    });
  child('config')
    .command('validate <file>')
    .action(async (file: string) => {
      await readProject(file);
      console.log('Project configuration is valid.');
    });
  child('mcp')
    .command('native [arguments...]')
    .description('Manage advanced native MCP configuration through this CLI')
    .allowUnknownOption()
    .helpOption(false)
    .action(async (args: string[]) => {
      const config = await store.read();
      process.exitCode = (
        await runInherited(
          await resolveClaude(config.claudePath),
          ['mcp', ...args, ...context.nativeArgs],
          process.cwd(),
        )
      ).code;
    });
  const mcpNative = child('mcp').commands.find((entry) => entry.name() === 'native')!;
  context.allowPassthrough(mcpNative);

  child('sessions')
    .command('events <id>')
    .description('Read opt-in local activity metadata; never prompts or tool arguments')
    .action(async (id: string) => {
      const session = await sessions.find(id);
      json(await sessionEvents(store.home, session.id));
    });
  const addWatch = (command: Command, selected?: 'sessions' | 'jobs'): void => {
    if (!selected) command.argument('[kind]', 'sessions or jobs', 'sessions');
    command
      .option('--once', 'Render one snapshot and exit')
      .option('--json')
      .option('--interval <seconds>', 'Refresh interval', Number, 2)
      .action(async (...args: unknown[]) => {
        const kind = z.enum(['sessions', 'jobs']).parse(selected || args[0]);
        const options = (selected ? args[0] : args[1]) as {
          once?: boolean;
          json?: boolean;
          interval: number;
        };
        const interval = z.number().min(0.2).max(3600).parse(options.interval);
        await cancellable((signal) => watchState(store, kind, { ...options, interval, signal }));
      });
  };
  addWatch(
    program.command('watch').description('Monitor local sessions or jobs without model calls'),
  );
  addWatch(child('sessions').command('watch'), 'sessions');

  const jobs = program.command('jobs').description('Inspect saved batch and evaluation runs');
  const listJobs = async (options: { json?: boolean } = {}): Promise<void> => {
    const rows = await new JobStore(store.home).list();
    if (options.json) json(rows);
    else
      table(
        ['JOB', 'NAME', 'KIND', 'STATUS', 'CASES'],
        rows.map((job) => [job.id.slice(0, 8), job.name, job.kind, job.status, job.cases.length]),
      );
  };
  jobs.action(() => listJobs());
  jobs.command('list').option('--json').action(listJobs);
  jobs
    .command('show <id>')
    .action(async (id: string) => json(await new JobStore(store.home).find(id)));
  addWatch(jobs.command('watch'), 'jobs');

  const batch = program
    .command('batch')
    .description('Run a JSON/JSONL task dataset with bounded parallelism');
  const evaluation = program
    .command('eval')
    .description('Run and compare deterministic task evaluations');
  for (const [parent, evaluate] of [
    [batch, false],
    [evaluation, true],
  ] as const) {
    parent
      .command('plan <file>')
      .description('Validate and preview cases without execution')
      .action(async (file: string) => {
        const suite = await loadCases(file, evaluate);
        json({
          name: suite.name,
          cases: suite.cases.map((item) => ({
            id: item.id,
            profile: item.profile,
            cwd: item.cwd,
            workspace: item.workspace,
            checks: item.expect ? Object.keys(item.expect) : [],
          })),
        });
      });
    const run = parent
      .command('run <file>')
      .description('Execute the dataset using normal Claude usage')
      .option('--concurrency <count>', 'Maximum parallel cases (1-8)', Number, 1)
      .option('--timeout-seconds <seconds>', 'Opt-in per-case timeout', Number)
      .option('--max-turns <count>', 'Opt-in native per-case turn limit', Number)
      .option('--profile <name>')
      .option('--config <file>')
      .option('--output <directory>')
      .option('--json', 'Print the saved job manifest')
      .action(async (file: string, options: RunCasesOptions & { json?: boolean }) => {
        const job = await cancellable((signal) =>
          runCases(store, file, {
            ...options,
            evaluation: evaluate,
            signal,
            rawArgs: context.nativeArgs,
            onProgress: (id, status) => process.stderr.write(`${id}: ${status}\n`),
          }),
        );
        if (options.json) json(job);
        else console.log(`${job.status}: ${job.id}\nResults: ${job.outputDirectory}`);
        process.exitCode = job.status === 'completed' ? 0 : job.status === 'cancelled' ? 130 : 1;
      });
    context.allowPassthrough(run);
  }
  evaluation
    .command('check <file>')
    .description('Score saved responses without invoking Claude')
    .requiredOption('--responses <directory>', 'Files named CASE-ID.txt')
    .option('--json')
    .action(async (file: string, options: { responses: string; json?: boolean }) => {
      const job = await runCases(store, file, { evaluation: true, responses: options.responses });
      if (options.json) json(job);
      else console.log(`${job.status}: ${job.id}`);
      process.exitCode = job.status === 'completed' ? 0 : 1;
    });
  evaluation
    .command('compare <baseline> <candidate>')
    .description('Compare saved job statuses by case ID')
    .action(async (baseline: string, candidate: string) => {
      const catalog = new JobStore(store.home);
      json(compareJobs(await catalog.find(baseline), await catalog.find(candidate)));
    });
}
