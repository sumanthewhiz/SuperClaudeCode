const commands = new Set([
  'chat',
  'claude',
  'run',
  'hub',
  'doctor',
  'workspace',
  'ws',
  'profile',
  'mcp',
  'plugin',
  'plugins',
  'marketplace',
  'sessions',
  'session',
  'config',
  'auth',
  'update',
  'agent',
  'agents',
  'batch',
  'eval',
  'jobs',
  'watch',
  'status',
  'native',
  'help',
]);

export function normalizeArguments(args: string[]): string[] {
  if (args.length === 0) return ['chat'];
  if (commands.has(args[0]!) || ['-h', '--help', '-V', '--version'].includes(args[0]!)) return args;
  return ['chat', ...args];
}
