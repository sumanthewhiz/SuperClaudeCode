import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const npm =
  process.env.npm_execpath ||
  path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const staging = await mkdtemp(path.join(tmpdir(), 'superclaude-release-'));
const output = path.join(project, 'release');
await mkdir(output, { recursive: true });
try {
  const [packed] = JSON.parse(
    execFileSync(process.execPath, [npm, 'pack', '--json', '--ignore-scripts'], {
      cwd: project,
      encoding: 'utf8',
    }),
  );
  await copyFile(path.join(project, 'package.json'), path.join(staging, 'package.json'));
  await copyFile(path.join(project, 'package-lock.json'), path.join(staging, 'package-lock.json'));
  execFileSync(
    process.execPath,
    [npm, 'ci', '--omit=dev', '--omit=optional', '--ignore-scripts', '--no-audit', '--no-fund'],
    { cwd: staging, stdio: 'inherit' },
  );
  const application = path.join(staging, 'node_modules', 'superclaude-code');
  await mkdir(application);
  execFileSync('tar.exe', [
    '-xzf',
    path.join(project, packed.filename),
    '-C',
    application,
    '--strip-components=1',
  ]);
  await rm(path.join(staging, 'package.json'), { force: true });
  await rm(path.join(staging, 'package-lock.json'), { force: true });
  await rm(path.join(staging, 'node_modules', '.package-lock.json'), { force: true });
  await writeFile(
    path.join(staging, 'release.json'),
    `${JSON.stringify(
      {
        format: 1,
        version: packed.version,
        entry: 'node_modules/superclaude-code/dist/cli.js',
      },
      null,
      2,
    )}\n`,
  );
  const zip = path.join(output, 'SuperClaudeCode-windows.zip');
  await rm(zip, { force: true });
  const script = `Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:SCC_RELEASE_STAGE, $env:SCC_RELEASE_ZIP)`;
  execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, SCC_RELEASE_STAGE: staging, SCC_RELEASE_ZIP: zip },
    stdio: 'inherit',
  });
  const digest = createHash('sha256')
    .update(await readFile(zip))
    .digest('hex');
  await writeFile(`${zip}.sha256`, `${digest}  SuperClaudeCode-windows.zip\n`);
  await copyFile(path.join(project, 'install.ps1'), path.join(output, 'install.ps1'));
  console.log(`Release bundle: ${zip}`);
} finally {
  await rm(staging, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
