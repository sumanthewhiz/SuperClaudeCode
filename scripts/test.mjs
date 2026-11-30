import { readdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const tests = (await readdir(path.join(project, 'test')))
  .filter((name) => name.endsWith('.test.mjs'))
  .map((name) => path.join(project, 'test', name));
const child = spawn(
  process.execPath,
  ['--test', '--test-reporter=spec', ...process.argv.slice(2), ...tests],
  {
    cwd: project,
    stdio: 'inherit',
  },
);
child.once('error', (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.once('close', (code) => {
  process.exitCode = code ?? 1;
});
