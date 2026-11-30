import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { McpServer, Profile } from './schema.js';

const execute = promisify(execFile);
export const githubEndpoint = 'https://api.githubcopilot.com/mcp/';

export function defaultGithubServer(): Extract<McpServer, { url: string }> {
  return { type: 'http', url: githubEndpoint };
}

export function listedMcpServers(profile: Profile): Record<string, McpServer> {
  const servers = { ...profile.mcpServers };
  if (profile.github && !Object.hasOwn(servers, 'github')) servers.github = defaultGithubServer();
  if (!profile.github) delete servers.github;
  return servers;
}

export async function githubToken(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  let publicHost = !env.GH_HOST || env.GH_HOST.toLowerCase() === 'github.com';
  if (env.GITHUB_SERVER_URL) {
    try {
      publicHost &&= new URL(env.GITHUB_SERVER_URL).hostname === 'github.com';
    } catch {
      publicHost = false;
    }
  }
  const existing =
    env.SUPERCLAUDE_GITHUB_TOKEN || (publicHost ? env.GH_TOKEN || env.GITHUB_TOKEN : undefined);
  if (existing && !/\s/.test(existing)) return existing;
  const name = process.platform === 'win32' ? 'gh.exe' : 'gh';
  for (const folder of (env.PATH || '').split(path.delimiter)) {
    const directory = folder.replace(/^"|"$/g, '');
    if (!path.isAbsolute(directory)) continue;
    const file = path.join(directory, name);
    try {
      await access(file, process.platform === 'win32' ? constants.R_OK : constants.X_OK);
    } catch {
      continue;
    }
    try {
      const authEnv = { ...env };
      delete authEnv.GH_TOKEN;
      delete authEnv.GITHUB_TOKEN;
      delete authEnv.GH_HOST;
      const result = await execute(file, ['auth', 'token', '--hostname', 'github.com'], {
        env: authEnv,
        windowsHide: true,
        timeout: 3000,
        maxBuffer: 16 * 1024,
      });
      const token = result.stdout.trim();
      return token && !/\s/.test(token) ? token : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}
