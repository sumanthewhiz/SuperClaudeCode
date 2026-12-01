import { z } from 'zod';

export const nameSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,63}$/,
    'Use 1-64 lowercase letters, digits, hyphens or underscores.',
  )
  .refine((value) => !['constructor', 'prototype', '__proto__'].includes(value), 'Reserved name.');

const text = z
  .string()
  .min(1)
  .refine((value) => !value.includes('\0'), 'NUL is not allowed.');
const dictionary = z.record(z.string(), z.string());

export const mcpNameSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,128}$/, 'Use letters, digits, hyphens or underscores.')
  .refine((value) => !['constructor', 'prototype', '__proto__'].includes(value), 'Reserved name.');

const stdioServer = z
  .object({
    type: z.literal('stdio').optional(),
    command: text,
    args: z.array(z.string()).optional(),
    env: dictionary.optional(),
  })
  .strict();

const remoteServer = z
  .object({
    type: z.enum(['http', 'sse']),
    url: text.refine((value) => /^https?:\/\//i.test(value), 'Use an HTTP or HTTPS URL.'),
    headers: dictionary.optional(),
  })
  .strict();

export const mcpServerSchema = z.union([stdioServer, remoteServer]);
export const mcpFileSchema = z.object({
  mcpServers: z.record(mcpNameSchema, mcpServerSchema),
});

export const permissionModeSchema = z.enum([
  'inherit',
  'default',
  'plan',
  'acceptEdits',
  'dontAsk',
  'auto',
]);
export const effortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

export const agentSchema = z
  .object({
    description: text.max(1000),
    prompt: text.max(12000),
    tools: z.array(text).optional(),
    model: z.enum(['inherit', 'sonnet', 'opus', 'haiku']).optional(),
  })
  .strict();

export const profileSchema = z
  .object({
    agent: nameSchema.optional(),
    model: text.optional(),
    effort: effortSchema.optional(),
    permissionMode: permissionModeSchema.default('inherit'),
    systemPromptFile: text.optional(),
    strictMcp: z.boolean().default(false),
    bundledPlugin: z.boolean().default(true),
    github: z.boolean().default(true),
    monitoring: z.boolean().default(false),
    mcpServers: z.record(mcpNameSchema, mcpServerSchema).default({}),
    plugins: z.array(text).default([]),
  })
  .strict();

export const configSchema = z
  .object({
    version: z.literal(1),
    claudePath: text.optional(),
    defaultWorkspace: nameSchema.optional(),
    defaultProfile: nameSchema.default('default'),
    workspaces: z.record(
      nameSchema,
      z.object({ path: text, profile: nameSchema.optional() }).strict(),
    ),
    profiles: z.record(nameSchema, profileSchema),
    agents: z.record(nameSchema, agentSchema).default({}),
  })
  .strict()
  .superRefine((config, context) => {
    if (!Object.hasOwn(config.profiles, config.defaultProfile)) {
      context.addIssue({ code: 'custom', message: 'The default profile does not exist.' });
    }
    if (config.defaultWorkspace && !Object.hasOwn(config.workspaces, config.defaultWorkspace)) {
      context.addIssue({ code: 'custom', message: 'The default workspace does not exist.' });
    }
    for (const [name, profile] of Object.entries(config.profiles)) {
      if (profile.agent && !Object.hasOwn(config.agents, profile.agent)) {
        context.addIssue({
          code: 'custom',
          path: ['profiles', name, 'agent'],
          message: 'The selected agent does not exist.',
        });
      }
    }
    for (const [name, workspace] of Object.entries(config.workspaces)) {
      if (workspace.profile && !Object.hasOwn(config.profiles, workspace.profile)) {
        context.addIssue({
          code: 'custom',
          path: ['workspaces', name, 'profile'],
          message: 'The workspace profile does not exist.',
        });
      }
    }
  });

export const sessionSchema = z
  .object({
    id: z.uuid(),
    name: z.string().min(1),
    cwd: text,
    workspace: nameSchema.optional(),
    profile: nameSchema.optional(),
    projectConfig: text.optional(),
    agent: nameSchema.optional(),
    createdAt: z.iso.datetime(),
    permissionMode: permissionModeSchema.optional(),
    namePending: z.boolean().optional(),
    updatedAt: z.iso.datetime(),
    status: z.enum(['running', 'completed', 'failed', 'interrupted']),
    pid: z.number().int().positive().optional(),
    exitCode: z.number().int().nullable(),
    launches: z.number().int().nonnegative(),
  })
  .strict();

export const sessionPermissionsSchema = z
  .object({
    allow: z.array(z.string()).default([]),
    deny: z.array(z.string()).default([]),
    ask: z.array(z.string()).default([]),
    additionalDirectories: z.array(text).default([]),
  })
  .strict();

export const nativeSessionStateSchema = z
  .object({
    model: text.optional(),
    permissionMode: permissionModeSchema.optional(),
    effort: effortSchema.optional(),
    permissions: sessionPermissionsSchema.optional(),
  })
  .strict();

export const sessionConfigurationSchema = z
  .object({
    version: z.literal(1),
    runId: z.uuid(),
    profile: profileSchema,
    agentDefinition: agentSchema.optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
    permissions: sessionPermissionsSchema.optional(),
    options: z
      .object({
        github: z.boolean().optional(),
        plugins: z.boolean().optional(),
        integration: z.boolean().optional(),
        tools: z.string().optional(),
        allowedTools: z.array(z.string()).optional(),
        disallowedTools: z.array(z.string()).optional(),
        addDir: z.array(text).optional(),
        rawArgs: z.array(z.string()).default([]),
      })
      .strict(),
  })
  .strict();

export type SessionConfiguration = z.infer<typeof sessionConfigurationSchema>;
export type NativeSessionState = z.infer<typeof nativeSessionStateSchema>;

export type Profile = z.infer<typeof profileSchema>;
export type Config = z.infer<typeof configSchema>;
export type Session = z.infer<typeof sessionSchema>;
export type McpServer = z.infer<typeof mcpServerSchema>;
export type Agent = z.infer<typeof agentSchema>;

export const projectSchema = z
  .object({
    version: z.literal(1),
    profile: nameSchema.optional(),
    settings: z
      .object({
        model: text.optional(),
        effort: effortSchema.optional(),
        permissionMode: permissionModeSchema.optional(),
        agent: nameSchema.optional(),
        systemPromptFile: text.optional(),
        strictMcp: z.boolean().optional(),
        bundledPlugin: z.boolean().optional(),
        github: z.boolean().optional(),
        monitoring: z.boolean().optional(),
        mcpServers: z.record(mcpNameSchema, mcpServerSchema).optional(),
        plugins: z.array(text).optional(),
      })
      .strict()
      .default({}),
    agents: z.record(nameSchema, agentSchema).default({}),
  })
  .strict();

export function defaultConfig(): Config {
  return configSchema.parse({
    version: 1,
    defaultProfile: 'default',
    workspaces: {},
    profiles: {
      default: {},
      plan: { permissionMode: 'plan' },
    },
  });
}
