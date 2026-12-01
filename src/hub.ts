import { input, select } from '@inquirer/prompts';
import path from 'node:path';
import pc from 'picocolors';
import { doctor } from './doctor.js';
import { messageOf } from './errors.js';
import type { Launcher } from './launcher.js';
import type { Manager } from './manager.js';
import { nameSchema } from './schema.js';
import type { SessionStore } from './sessions.js';
import type { ConfigStore } from './storage.js';
import { showChecks, text } from './ui.js';
import { showSplash } from './splash.js';

interface Choice {
  name: string;
  value: string;
  description?: string;
}

export interface HubPrompts {
  select(question: { message: string; choices: Choice[]; default?: string }): Promise<string>;
  input(question: { message: string; default?: string }): Promise<string>;
}

const terminalPrompts: HubPrompts = {
  select: (question) => select(question),
  input: (question) => input(question),
};

export interface HubContext {
  store: ConfigStore;
  sessions: SessionStore;
  manager: Manager;
  launcher: Pick<Launcher, 'launch'>;
}

export async function runHub(
  context: HubContext,
  prompts: HubPrompts = terminalPrompts,
): Promise<void> {
  const { store, sessions, manager, launcher } = context;
  showSplash();
  while (true) {
    const config = await store.read();
    const recent = await sessions.list();
    console.log(
      `\n${pc.bold(pc.cyan('  SUPERCLAUDECODE'))} ${pc.dim(' / local Claude Code companion')}\n`,
    );
    console.log(
      pc.dim(
        `  ${Object.keys(config.workspaces).length} workspaces  |  ${recent.length} sessions  |  profile: ${config.defaultProfile}\n`,
      ),
    );
    const action = await prompts.select({
      message: 'What would you like to do?',
      choices: [
        {
          name: 'Start a Claude Code session',
          value: 'chat',
          description: 'Native streaming chat and approvals.',
        },
        {
          name: 'Resume a session',
          value: 'resume',
          description: 'Continue a wrapper-managed conversation.',
        },
        { name: 'Register a workspace', value: 'workspace' },
        { name: 'Choose default workspace', value: 'use-workspace' },
        { name: 'Choose default profile', value: 'profile' },
        { name: 'Add an MCP server', value: 'mcp' },
        { name: 'Add a local Claude plugin', value: 'plugin' },
        { name: 'Check setup', value: 'doctor' },
        { name: 'Exit', value: 'exit' },
      ],
    });
    if (action === 'exit') return;
    try {
      if (action === 'chat') {
        const workspace = await prompts.select({
          message: 'Workspace',
          default: config.defaultWorkspace ?? '@current',
          choices: [
            { name: `Current directory: ${text(process.cwd())}`, value: '@current' },
            ...Object.entries(config.workspaces).map(([name, entry]) => ({
              name: `${name}  ${text(entry.path)}`,
              value: name,
            })),
          ],
        });
        const profile = await prompts.select({
          message: 'Profile',
          default:
            (workspace !== '@current' && config.workspaces[workspace]?.profile) ||
            config.defaultProfile,
          choices: Object.entries(config.profiles).map(([name, entry]) => ({
            name: `${name}  (${entry.permissionMode}${entry.model ? `, ${text(entry.model)}` : ''})`,
            value: name,
          })),
        });
        const code = await launcher.launch({
          ...(workspace === '@current' ? { cwd: process.cwd() } : { workspace }),
          profile,
        });
        if (code !== 0) console.error(pc.yellow(`Claude Code exited with code ${code}.`));
      } else if (action === 'resume') {
        if (!recent.length) {
          console.log(pc.dim('No saved Claude sessions yet. Start one from this launcher.'));
          continue;
        }
        const id = await prompts.select({
          message: 'Resume which session?',
          choices: recent.slice(0, 30).map((session) => ({
            name: `${session.id.slice(0, 8)}  ${text(session.name)}  [${session.status}]`,
            value: session.id,
            description: text(session.cwd),
          })),
        });
        await launcher.launch({ resume: id });
      } else if (action === 'workspace') {
        const root = await prompts.input({ message: 'Workspace path', default: process.cwd() });
        const suggested = path
          .basename(root)
          .toLowerCase()
          .replace(/[^a-z0-9_-]/g, '-')
          .slice(0, 64);
        const name = await prompts.input({
          message: 'Workspace name',
          default: suggested || 'workspace',
        });
        nameSchema.parse(name);
        await manager.addWorkspace(name, root);
        console.log(pc.green(`Registered ${name}.`));
      } else if (action === 'use-workspace') {
        const name = await prompts.select({
          message: 'Default workspace',
          choices: [
            { name: 'Use the current directory', value: '@current' },
            ...Object.keys(config.workspaces).map((name) => ({ name, value: name })),
          ],
        });
        if (name === '@current') {
          await store.update((next) => {
            delete next.defaultWorkspace;
          });
        } else await manager.useWorkspace(name);
      } else if (action === 'profile') {
        const name = await prompts.select({
          message: 'Default profile',
          default: config.defaultProfile,
          choices: Object.keys(config.profiles).map((name) => ({ name, value: name })),
        });
        await manager.useProfile(name);
      } else if (action === 'mcp' || action === 'plugin') {
        const profile = await prompts.select({
          message: 'Add to profile',
          default: config.defaultProfile,
          choices: Object.keys(config.profiles).map((name) => ({ name, value: name })),
        });
        if (action === 'plugin') {
          const root = await prompts.input({ message: 'Local Claude plugin directory' });
          console.log(pc.green(`Registered plugin ${await manager.addPlugin(root, profile)}.`));
          continue;
        }
        const name = await prompts.input({ message: 'MCP server name' });
        const transport = await prompts.select({
          message: 'Transport',
          choices: [
            { name: 'HTTP (remote)', value: 'http' },
            { name: 'stdio (local command)', value: 'stdio' },
            { name: 'SSE (legacy remote)', value: 'sse' },
          ],
        });
        if (transport === 'stdio') {
          const command = await prompts.input({ message: 'Executable (no shell arguments)' });
          const rawArgs = await prompts.input({
            message: 'Arguments as a JSON array',
            default: '[]',
          });
          await manager.addMcp(
            name,
            { type: 'stdio', command, args: JSON.parse(rawArgs) as string[] },
            profile,
          );
        } else {
          const url = await prompts.input({ message: 'Server URL' });
          await manager.addMcp(name, { type: transport as 'http' | 'sse', url }, profile);
        }
        console.log(pc.green(`Added ${name}. Claude Code will connect when you start a session.`));
      } else if (action === 'doctor') {
        showChecks(await doctor(store));
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'ExitPromptError') throw error;
      console.error(pc.red(messageOf(error)));
    }
  }
}
