import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { UserError } from './errors.js';
import { bundledPluginPath, directory, readableFile, samePath } from './paths.js';
import {
  agentSchema,
  mcpFileSchema,
  mcpNameSchema,
  mcpServerSchema,
  nameSchema,
  profileSchema,
} from './schema.js';
import type { Agent, Config, McpServer, Profile } from './schema.js';
import type { ConfigStore } from './storage.js';
import { readJson } from './storage.js';

export function getProfile(config: Config, name = config.defaultProfile): Profile {
  if (!Object.hasOwn(config.profiles, name)) {
    throw new UserError(`Unknown profile "${name}". Run scc profile list.`);
  }
  return config.profiles[name]!;
}

export function getWorkspace(config: Config, name: string): Config['workspaces'][string] {
  if (!Object.hasOwn(config.workspaces, name)) {
    throw new UserError(`Unknown workspace "${name}". Run scc workspace list.`);
  }
  return config.workspaces[name]!;
}

export async function inspectPlugin(input: string): Promise<{ path: string; name: string }> {
  const root = await directory(input);
  const manifest = path.join(root, '.claude-plugin', 'plugin.json');
  try {
    const parsed: unknown = JSON.parse(await readFile(manifest, 'utf8'));
    const metadata = z.object({ name: z.string().min(1) }).parse(parsed);
    return { path: root, name: metadata.name };
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw new UserError(`Invalid plugin manifest: ${manifest}`);
    }
  }
  for (const component of ['skills', 'commands', 'agents', 'hooks', '.mcp.json']) {
    try {
      await stat(path.join(root, component));
      return { path: root, name: path.basename(root) };
    } catch {
      // Manifest-free native plugins use standard component directories.
    }
  }
  throw new UserError(`No Claude plugin manifest or components found in ${root}`);
}

export interface ProfilePatch {
  agent?: string;
  clearAgent?: boolean;
  model?: string;
  effort?: Profile['effort'];
  permissionMode?: Profile['permissionMode'];
  systemPromptFile?: string;
  strictMcp?: boolean;
  bundledPlugin?: boolean;
  github?: boolean;
  monitoring?: boolean;
  clearModel?: boolean;
  clearEffort?: boolean;
  clearSystemPrompt?: boolean;
}

export class Manager {
  constructor(readonly store: ConfigStore) {}

  async addWorkspace(name: string, input: string, profile?: string): Promise<void> {
    nameSchema.parse(name);
    const root = await directory(input);
    await this.store.update((config) => {
      if (Object.hasOwn(config.workspaces, name)) {
        throw new UserError(`Workspace "${name}" already exists.`);
      }
      if (profile) getProfile(config, profile);
      config.workspaces[name] = { path: root, ...(profile ? { profile } : {}) };
    });
  }

  async useWorkspace(name: string): Promise<void> {
    await this.store.update((config) => {
      getWorkspace(config, name);
      config.defaultWorkspace = name;
    });
  }

  async removeWorkspace(name: string): Promise<void> {
    await this.store.update((config) => {
      getWorkspace(config, name);
      delete config.workspaces[name];
      if (config.defaultWorkspace === name) delete config.defaultWorkspace;
    });
  }

  async createProfile(name: string, from?: string): Promise<void> {
    nameSchema.parse(name);
    await this.store.update((config) => {
      if (Object.hasOwn(config.profiles, name))
        throw new UserError(`Profile "${name}" already exists.`);
      config.profiles[name] = from
        ? structuredClone(getProfile(config, from))
        : profileSchema.parse({});
    });
  }

  async useProfile(name: string): Promise<void> {
    await this.store.update((config) => {
      getProfile(config, name);
      config.defaultProfile = name;
    });
  }

  async setProfile(name: string, patch: ProfilePatch): Promise<void> {
    if (patch.agent && patch.clearAgent)
      throw new UserError('Choose --agent or --clear-agent, not both.');
    if (patch.model && patch.clearModel)
      throw new UserError('Choose --model or --clear-model, not both.');
    if (patch.effort && patch.clearEffort)
      throw new UserError('Choose --effort or --clear-effort, not both.');
    if (patch.systemPromptFile && patch.clearSystemPrompt) {
      throw new UserError('Choose --system-prompt-file or --clear-system-prompt, not both.');
    }
    const prompt = patch.systemPromptFile ? await readableFile(patch.systemPromptFile) : undefined;
    await this.store.update((config) => {
      const profile = getProfile(config, name);
      if (patch.agent !== undefined) profile.agent = patch.agent;
      if (patch.clearAgent) delete profile.agent;
      if (patch.model !== undefined) profile.model = patch.model;
      if (patch.effort !== undefined) profile.effort = patch.effort;
      if (patch.permissionMode !== undefined) profile.permissionMode = patch.permissionMode;
      if (patch.strictMcp !== undefined) profile.strictMcp = patch.strictMcp;
      if (patch.bundledPlugin !== undefined) profile.bundledPlugin = patch.bundledPlugin;
      if (patch.github !== undefined) profile.github = patch.github;
      if (patch.monitoring !== undefined) profile.monitoring = patch.monitoring;
      if (prompt) profile.systemPromptFile = prompt;
      if (patch.clearModel) delete profile.model;
      if (patch.clearEffort) delete profile.effort;
      if (patch.clearSystemPrompt) delete profile.systemPromptFile;
    });
  }

  async removeProfile(name: string): Promise<void> {
    await this.store.update((config) => {
      getProfile(config, name);
      if (config.defaultProfile === name) {
        throw new UserError('Choose a different default profile before removing this one.');
      }
      const users = Object.entries(config.workspaces)
        .filter(([, workspace]) => workspace.profile === name)
        .map(([workspace]) => workspace);
      if (users.length) {
        throw new UserError(`Profile is assigned to workspace(s): ${users.join(', ')}.`);
      }
      delete config.profiles[name];
    });
  }

  async addMcp(name: string, server: McpServer, profile?: string, replace = false): Promise<void> {
    mcpNameSchema.parse(name);
    const valid = mcpServerSchema.parse(server);
    await this.store.update((config) => {
      const selected = getProfile(config, profile);
      if (!replace && Object.hasOwn(selected.mcpServers, name)) {
        throw new UserError(`MCP server "${name}" already exists. Use --replace to change it.`);
      }
      selected.mcpServers[name] = valid;
      if (name === 'github') selected.github = true;
    });
  }

  async importMcp(input: string, profile?: string, replace = false): Promise<number> {
    const file = await readableFile(input);
    const imported = await readJson(file, mcpFileSchema);
    await this.store.update((config) => {
      const selected = getProfile(config, profile);
      const collisions = Object.keys(imported.mcpServers).filter((name) =>
        Object.hasOwn(selected.mcpServers, name),
      );
      if (collisions.length && !replace) {
        throw new UserError(
          `MCP server(s) already exist: ${collisions.join(', ')}. Use --replace.`,
        );
      }
      Object.assign(selected.mcpServers, imported.mcpServers);
    });
    return Object.keys(imported.mcpServers).length;
  }

  async removeMcp(name: string, profile?: string): Promise<void> {
    await this.store.update((config) => {
      const selected = getProfile(config, profile);
      if (name === 'github' && !Object.hasOwn(selected.mcpServers, name)) {
        selected.github = false;
        return;
      }
      if (!Object.hasOwn(selected.mcpServers, name))
        throw new UserError(`Unknown MCP server "${name}".`);
      delete selected.mcpServers[name];
      if (name === 'github') selected.github = false;
    });
  }

  async addPlugin(input: string, profile?: string): Promise<string> {
    const plugin = await inspectPlugin(input);
    await this.store.update(async (config) => {
      const selected = getProfile(config, profile);
      if (selected.plugins.some((file) => samePath(file, plugin.path))) {
        throw new UserError('This plugin is already registered.');
      }
      const others = await Promise.all(selected.plugins.map(inspectPlugin));
      if (
        others.some((other) => other.name === plugin.name) ||
        (selected.bundledPlugin && plugin.name === (await inspectPlugin(bundledPluginPath)).name)
      ) {
        throw new UserError(`A plugin named "${plugin.name}" is already enabled in this profile.`);
      }
      selected.plugins.push(plugin.path);
    });
    return plugin.name;
  }

  async removePlugin(input: string, profile?: string): Promise<void> {
    await this.store.update((config) => {
      const selected = getProfile(config, profile);
      const index = selected.plugins.findIndex((file) => samePath(file, input));
      if (index < 0)
        throw new UserError('Plugin is not registered. Use its path from scc plugin list.');
      selected.plugins.splice(index, 1);
    });
  }

  async createAgent(name: string, definition: Agent, replace = false): Promise<void> {
    nameSchema.parse(name);
    const agent = agentSchema.parse(definition);
    await this.store.update((config) => {
      if (Object.hasOwn(config.agents, name) && !replace) {
        throw new UserError(`Agent "${name}" already exists. Use --replace to update it.`);
      }
      config.agents[name] = agent;
    });
  }

  async removeAgent(name: string): Promise<void> {
    await this.store.update((config) => {
      if (!Object.hasOwn(config.agents, name)) throw new UserError(`Unknown agent "${name}".`);
      if (Object.values(config.profiles).some((profile) => profile.agent === name)) {
        throw new UserError('This agent is selected by a profile. Clear that selection first.');
      }
      delete config.agents[name];
    });
  }
}
