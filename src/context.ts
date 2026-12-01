import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isErrno } from './errors.js';
import { getProfile } from './manager.js';
import { effortSchema, permissionModeSchema, sessionSchema } from './schema.js';
import type { Config, Profile } from './schema.js';
import { SessionStore } from './sessions.js';
import type { ConfigStore } from './storage.js';
import { redactConfig } from './storage.js';
import { listedMcpServers } from './github.js';

export const eventSchema = z
  .object({
    time: z.iso.datetime(),
    sessionId: z.uuid(),
    event: z.enum([
      'SessionStart',
      'UserPromptSubmit',
      'PreToolUse',
      'PostToolUse',
      'PostToolUseFailure',
      'Stop',
      'SessionEnd',
    ]),
    tool: z.string().max(160).optional(),
  })
  .strict();

export async function sessionEvents(home: string, id: string) {
  sessionSchema.shape.id.parse(id);
  try {
    const content = await readFile(path.join(home, 'events', `${id}.jsonl`), 'utf8');
    return content
      .split(/\r?\n/)
      .filter(Boolean)
      .flatMap((line) => {
        try {
          const parsed = eventSchema.safeParse(JSON.parse(line));
          return parsed.success ? [parsed.data] : [];
        } catch {
          return [];
        }
      });
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return [];
    throw error;
  }
}

const activeContextSchema = z
  .object({
    cwd: z.string(),
    workspace: z.string().nullable(),
    profile: z.string(),
    projectConfig: z.string().nullable(),
    sessionId: z.uuid().nullable(),
    permissionMode: permissionModeSchema,
    model: z.string(),
    effort: effortSchema.nullable().optional(),
    agent: z.string().nullable(),
    mcpServers: z.array(z.string()),
    plugins: z.number().int().nonnegative(),
  })
  .strict();

export async function contextSnapshot(store: ConfigStore, env: NodeJS.ProcessEnv = process.env) {
  const config = await store.read();
  const active = env.SUPERCLAUDE_CONTEXT
    ? activeContextSchema.parse(JSON.parse(env.SUPERCLAUDE_CONTEXT))
    : undefined;
  const profileName = active?.profile || env.SUPERCLAUDE_PROFILE || config.defaultProfile;
  const saved = active?.sessionId
    ? await new SessionStore(store.home).configuration(active.sessionId)
    : undefined;
  const profile = active ? undefined : getProfile(config, profileName);
  const sessions = await new SessionStore(store.home).list();
  return {
    product: 'SuperClaudeCode',
    workspace: active
      ? active.workspace
      : env.SUPERCLAUDE_WORKSPACE || config.defaultWorkspace || null,
    cwd: active?.cwd || process.cwd(),
    profile: profileName,
    projectConfig: active ? active.projectConfig : env.SUPERCLAUDE_PROJECT_CONFIG || null,
    sessionId: active ? active.sessionId : env.SUPERCLAUDE_SESSION_ID || null,
    permissionMode:
      saved?.profile.permissionMode || active?.permissionMode || profile!.permissionMode,
    model: saved?.profile.model || active?.model || profile?.model || 'Claude default',
    effort: saved?.profile.effort || active?.effort || profile?.effort || 'Claude default',
    agent: active ? active.agent : profile!.agent || null,
    workspaces: Object.keys(config.workspaces).length,
    sessions: sessions.length,
    running: sessions.filter((session) => session.status === 'running').length,
    mcpServers: active?.mcpServers || Object.keys(listedMcpServers(profile!)),
    plugins: active?.plugins ?? profile!.plugins.length + Number(profile!.bundledPlugin),
    configFile: store.file,
  };
}

async function activeProfile(store: ConfigStore, config: Config): Promise<Profile> {
  const id = process.env.SUPERCLAUDE_SESSION_ID;
  const saved = id ? await new SessionStore(store.home).configuration(id) : undefined;
  if (!saved) return getProfile(config, process.env.SUPERCLAUDE_PROFILE || undefined);
  return {
    ...saved.profile,
    github: saved.options.github ?? saved.profile.github,
    bundledPlugin: saved.options.integration ?? saved.profile.bundledPlugin,
    plugins: saved.options.plugins === false ? [] : saved.profile.plugins,
  };
}

export async function listContext(store: ConfigStore, kind: string) {
  const config = await store.read();
  switch (kind) {
    case 'workspaces':
      return config.workspaces;
    case 'profiles':
      return (redactConfig(config) as typeof config).profiles;
    case 'sessions':
      return new SessionStore(store.home).list();
    case 'agents':
      return Object.fromEntries(
        Object.entries(config.agents).map(([name, agent]) => [
          name,
          { description: agent.description, tools: agent.tools, model: agent.model },
        ]),
      );
    case 'mcp': {
      const profile = await activeProfile(store, config);
      const safe = redactConfig({ ...config, profiles: { active: profile } }) as Config;
      return listedMcpServers(safe.profiles.active!);
    }
    case 'plugins':
      return (await activeProfile(store, config)).plugins;
    case 'jobs':
      try {
        const names = await readdir(path.join(store.home, 'jobs'));
        return names.filter((name) => sessionSchema.shape.id.safeParse(name).success);
      } catch (error) {
        if (isErrno(error, 'ENOENT')) return [];
        throw error;
      }
    default:
      return contextSnapshot(store);
  }
}
