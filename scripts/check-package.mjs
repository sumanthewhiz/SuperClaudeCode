import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const metadata = JSON.parse(await readFile(path.join(project, 'package.json'), 'utf8'));
assert.equal(metadata.name, 'superclaudecode');
assert.notEqual(metadata.private, true, 'A private package cannot be published to npm.');
assert.equal(metadata.publishConfig.registry, 'https://registry.npmjs.org/');
assert.equal(metadata.publishConfig.access, 'public');
assert.equal(metadata.license, 'MIT');
assert.deepEqual(Object.keys(metadata.bin).sort(), ['scc', 'superclaude']);
const npm =
  process.env.npm_execpath ||
  path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const [archive] = JSON.parse(
  execFileSync(process.execPath, [npm, 'pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: project,
    encoding: 'utf8',
  }),
);
const required = [
  'dist/cli.js',
  'dist/bridge.js',
  'plugins/superclaude/.claude-plugin/plugin.json',
  'plugins/superclaude/scripts/control.cjs',
  'plugins/superclaude/scripts/local-command.cjs',
  'plugins/superclaude/scripts/update-engine.cjs',
  'plugins/superclaude/hooks/hooks.json',
  'plugins/superclaude/hooks/commands.js',
  'plugins/superclaude/commands/resume.md',
  'plugins/superclaude/commands/auto.md',
  'plugins/superclaude/commands/update.md',
  'plugins/superclaude/commands/restart.md',
  'dist/local-commands.js',
  'dist/engine-update.js',
  'dist/terminal-keys.js',
  'dist/session-config.js',
  'dist/native-sessions.js',
  'superclaude.ps1',
  'install.ps1',
  'README.md',
  'ARCHITECTURE.md',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'dist/THIRD_PARTY_LICENSES.txt',
];
{
  const terminal = JSON.parse(
    await readFile(path.join(project, 'dist', 'terminal-host.json'), 'utf8'),
  );
  required.push(`dist/${terminal.file}`, 'dist/terminal-host.json', 'native/TerminalHost.cs');
  assert.deepEqual(
    archive.files.filter((file) => file.path.endsWith('.exe')).map((file) => file.path),
    [`dist/${terminal.file}`],
  );
}
for (const file of required)
  assert.ok(
    archive.files.some((item) => item.path === file),
    `Missing package file: ${file}`,
  );
const deny = [];
for (let index = 2; index < process.argv.length; index++) {
  if (process.argv[index] !== '--deny' || !process.argv[index + 1])
    throw new Error('Use --deny REGEX.');
  deny.push(new RegExp(process.argv[++index], 'i'));
}
for (const item of archive.files) {
  assert.match(
    item.path,
    /^(dist\/|native\/TerminalHost\.cs$|plugins\/superclaude\/|examples\/|README\.md$|ARCHITECTURE\.md$|LICENSE$|THIRD_PARTY_NOTICES\.md$|package\.json$|superclaude\.ps1$|install\.ps1$)/,
    `Unexpected package file: ${item.path}`,
  );
  assert.ok(
    !/(^|\/)(node_modules|test|coverage|runtime|sessions|jobs|\.env)(\/|$)/.test(item.path) &&
      !item.path.includes('/.claude-plugin/types/') &&
      !item.path.endsWith('/tsconfig.json'),
    `Private/development path packaged: ${item.path}`,
  );
  const content = await readFile(path.join(project, ...item.path.split('/')), 'utf8');
  for (const pattern of deny) {
    assert.ok(
      !pattern.test(item.path) && !pattern.test(content),
      `Disallowed content in ${item.path}`,
    );
  }
}
const readme = await readFile(path.join(project, 'README.md'), 'utf8');
for (const match of readme.matchAll(/\/scc:([a-z][a-z-]*)/g)) {
  assert.ok(
    archive.files.some((item) => item.path === `plugins/superclaude/commands/${match[1]}.md`),
    `Undocumented command mismatch: ${match[1]}`,
  );
}
console.log(
  `Package verified: ${archive.name}@${archive.version}; ${archive.entryCount} files; ${archive.size} compressed bytes.`,
);
