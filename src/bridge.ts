import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { contextSnapshot, listContext } from './context.js';
import { messageOf, UserError } from './errors.js';
import { Manager } from './manager.js';
import { stateHome } from './paths.js';
import {
  agentSchema,
  mcpNameSchema,
  mcpServerSchema,
  nameSchema,
  permissionModeSchema,
} from './schema.js';
import { ConfigStore } from './storage.js';
import { isErrno } from './errors.js';

const listSchema = z
  .object({
    kind: z.enum(['workspaces', 'profiles', 'sessions', 'agents', 'mcp', 'plugins', 'jobs']),
  })
  .strict();
const changeSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('workspace.add'),
      name: nameSchema,
      path: z.string().min(1),
      profile: nameSchema.optional(),
    })
    .strict(),
  z.object({ action: z.literal('workspace.use'), name: nameSchema }).strict(),
  z
    .object({ action: z.literal('profile.create'), name: nameSchema, from: nameSchema.optional() })
    .strict(),
  z.object({ action: z.literal('profile.use'), name: nameSchema }).strict(),
  z
    .object({
      action: z.literal('profile.set'),
      name: nameSchema,
      model: z.string().min(1).optional(),
      permissionMode: permissionModeSchema.optional(),
      strictMcp: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('mcp.add'),
      name: mcpNameSchema,
      server: mcpServerSchema,
      profile: nameSchema.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('plugin.add'),
      path: z.string().min(1),
      profile: nameSchema.optional(),
    })
    .strict(),
  z
    .object({ action: z.literal('agent.create'), name: nameSchema, definition: agentSchema })
    .strict(),
]);
const configureInputSchema = z
  .object({
    action: z.enum([
      'workspace.add',
      'workspace.use',
      'profile.create',
      'profile.use',
      'profile.set',
      'mcp.add',
      'plugin.add',
      'agent.create',
    ]),
    name: mcpNameSchema
      .optional()
      .describe(
        'Required except for plugin.add. Profile, workspace and agent names use lowercase letters, digits, hyphens or underscores.',
      ),
    path: z.string().min(1).optional().describe('Required for workspace.add and plugin.add.'),
    profile: nameSchema
      .optional()
      .describe('Optional profile for workspace.add, mcp.add or plugin.add.'),
    from: nameSchema.optional().describe('Optional source profile for profile.create.'),
    model: z.string().min(1).optional().describe('A model alias or ID for profile.set.'),
    permissionMode: permissionModeSchema
      .optional()
      .describe('Permission selection for profile.set.'),
    strictMcp: z.boolean().optional().describe('Strict MCP selection for profile.set.'),
    server: mcpServerSchema.optional().describe('Required MCP server definition for mcp.add.'),
    definition: agentSchema.optional().describe('Required agent definition for agent.create.'),
  })
  .strict();

export async function callBridge(
  store: ConfigStore,
  name: string,
  input: unknown,
): Promise<unknown> {
  if (name === 'scc_status') {
    z.object({}).strict().parse(input);
    return contextSnapshot(store);
  }
  if (name === 'scc_list') return listContext(store, listSchema.parse(input).kind);
  if (name !== 'scc_configure') throw new UserError(`Unknown tool: ${name}`);
  const change = changeSchema.parse(input);
  const manager = new Manager(store);
  switch (change.action) {
    case 'workspace.add':
      await manager.addWorkspace(change.name, change.path, change.profile);
      break;
    case 'workspace.use':
      await manager.useWorkspace(change.name);
      break;
    case 'profile.create':
      await manager.createProfile(change.name, change.from);
      break;
    case 'profile.use':
      await manager.useProfile(change.name);
      break;
    case 'profile.set':
      await manager.setProfile(change.name, {
        model: change.model,
        permissionMode: change.permissionMode,
        strictMcp: change.strictMcp,
      });
      break;
    case 'mcp.add':
      await manager.addMcp(change.name, change.server, change.profile);
      break;
    case 'plugin.add':
      await manager.addPlugin(change.path, change.profile);
      break;
    case 'agent.create':
      await manager.createAgent(change.name, change.definition);
      break;
  }
  return {
    saved: true,
    action: change.action,
    appliesTo: 'Subsequent sessions. The running session is unchanged.',
  };
}

export async function startBridge(store = new ConfigStore(stateHome())): Promise<void> {
  const server = new Server(
    { name: 'superclaude-control', version: '0.2.1' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'scc_status',
        description:
          'Show the active SuperClaudeCode workspace, profile, session and local configuration status.',
        inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      {
        name: 'scc_list',
        description:
          'List SuperClaudeCode workspaces, profiles, sessions, agents, MCP servers, local plugins or job IDs. Sensitive MCP fields are redacted.',
        inputSchema: z.toJSONSchema(listSchema) as { type: 'object' },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      {
        name: 'scc_configure',
        description:
          'Save an explicitly requested SuperClaudeCode configuration change. Changes apply to later sessions; this does not execute tools, install packages, run an agent, or change the active session.',
        inputSchema: z.toJSONSchema(configureInputSchema) as { type: 'object' },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const result = await callBridge(store, request.params.name, request.params.arguments || {});
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: messageOf(error) }] };
    }
  });
  await server.connect(new StdioServerTransport());
  let closed = false;
  let ownerTimer: NodeJS.Timeout | undefined;
  const shutdown = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (ownerTimer) clearInterval(ownerTimer);
    await server.close();
    process.stdin.destroy();
  };
  const stop = (): void => {
    void shutdown().catch(() => {
      process.exitCode = 1;
    });
  };
  process.stdin.once('end', stop);
  process.stdin.once('close', stop);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const index = process.argv.indexOf('--owner-pid');
  const owner = index < 0 ? undefined : Number(process.argv[index + 1]);
  if (owner !== undefined && Number.isInteger(owner) && owner > 0) {
    ownerTimer = setInterval(() => {
      try {
        process.kill(owner, 0);
      } catch (error) {
        if (isErrno(error, 'ESRCH')) stop();
      }
    }, 1000);
    ownerTimer.unref();
  }
  if (process.stdin.readableEnded || process.stdin.destroyed) stop();
}
