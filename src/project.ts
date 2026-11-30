import path from 'node:path';
import { projectSchema } from './schema.js';
import type { Profile } from './schema.js';
import { readableFile } from './paths.js';
import { readJson } from './storage.js';

export async function readProject(file: string) {
  const resolved = await readableFile(file);
  const project = await readJson(resolved, projectSchema);
  const base = path.dirname(resolved);
  if (project.settings.systemPromptFile) {
    project.settings.systemPromptFile = path.resolve(base, project.settings.systemPromptFile);
  }
  if (project.settings.plugins) {
    project.settings.plugins = project.settings.plugins.map((plugin) => path.resolve(base, plugin));
  }
  return { ...project, file: resolved };
}

export function mergeProfile(base: Profile, overlay: Partial<Profile>): Profile {
  return {
    ...base,
    ...overlay,
    mcpServers: { ...base.mcpServers, ...overlay.mcpServers },
    plugins: [...new Set([...base.plugins, ...(overlay.plugins || [])])],
  };
}
