import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, readdir, writeFile } from 'node:fs/promises';

const project = fileURLToPath(new URL('../', import.meta.url));
await import('./build-terminal.mjs');
const result = await build({
  entryPoints: [path.join(project, 'src', 'cli.ts')],
  outfile: path.join(project, 'dist', 'cli.js'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  minify: true,
  sourcemap: true,
  sourcesContent: false,
  metafile: true,
  legalComments: 'linked',
  external: ['@anthropic-ai/claude-agent-sdk', '@inquirer/prompts', '@modelcontextprotocol/sdk/*'],
  banner: {
    js: 'import { createRequire as __sccCreateRequire } from "node:module"; const require = __sccCreateRequire(import.meta.url);',
  },
  logLevel: 'warning',
});

const packages = new Set();
for (const input of Object.keys(result.metafile.inputs)) {
  const parts = path.resolve(project, input).split(path.sep);
  const index = parts.lastIndexOf('node_modules');
  if (index < 0) continue;
  const count = parts[index + 1].startsWith('@') ? 3 : 2;
  packages.add(parts.slice(0, index + count).join(path.sep));
}
const notices = [];
for (const directory of [...packages].sort()) {
  const metadata = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'));
  const files = (await readdir(directory)).filter((name) =>
    /^(licen[cs]e|copying)(\.|$)/i.test(name),
  );
  if (!files.length)
    throw new Error(`No license notice found for bundled dependency ${metadata.name}.`);
  for (const file of files) {
    notices.push(
      `${metadata.name}@${metadata.version}\n${'='.repeat(60)}\n${await readFile(path.join(directory, file), 'utf8')}`,
    );
  }
}
await writeFile(path.join(project, 'dist', 'THIRD_PARTY_LICENSES.txt'), notices.join('\n\n'));
