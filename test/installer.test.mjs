import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fixture, project } from './helpers.mjs';

async function installerFixture(t) {
  const f = await fixture(t);
  const payload = path.join(f.root, 'payload');
  const entry = path.join(payload, 'node_modules', 'superclaude-code', 'dist', 'cli.js');
  await mkdir(path.dirname(entry), { recursive: true });
  await writeFile(entry, 'process.stdout.write("0.2.1\\n");\n');
  await writeFile(
    path.join(payload, 'release.json'),
    JSON.stringify({
      format: 1,
      version: '0.2.1',
      entry: 'node_modules/superclaude-code/dist/cli.js',
    }),
  );
  const archive = path.join(f.root, 'release.zip');
  const checksum = path.join(f.root, 'release.zip.sha256');
  const pack = async () => {
    await rm(archive, { force: true });
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        'Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:SCC_PAYLOAD,$env:SCC_ARCHIVE)',
      ],
      { env: { ...process.env, SCC_PAYLOAD: payload, SCC_ARCHIVE: archive } },
    );
    await writeFile(
      checksum,
      createHash('sha256')
        .update(await readFile(archive))
        .digest('hex'),
    );
  };
  await pack();
  const installRoot = path.join(f.root, 'installed');
  const install = () =>
    spawnSync(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-File',
        path.join(project, 'install.ps1'),
        '-ArchivePath',
        archive,
        '-ChecksumPath',
        checksum,
        '-InstallRoot',
        installRoot,
        '-NoPathUpdate',
        '-SkipClaudeInstall',
      ],
      { encoding: 'utf8', timeout: 60000 },
    );
  return { ...f, archive, checksum, installRoot, install, pack, entry };
}

test(
  'installer rejects a checksum mismatch before activation',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await installerFixture(t);
    await writeFile(f.checksum, '0'.repeat(64));
    const result = f.install();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /checksum did not match/i);
    await assert.rejects(readFile(path.join(f.installRoot, 'current.json')), { code: 'ENOENT' });
  },
);

test(
  'a failed release startup leaves the existing installation active',
  { skip: process.platform !== 'win32', timeout: 120000 },
  async (t) => {
    const f = await installerFixture(t);
    assert.equal(f.install().status, 0);
    const previous = await readFile(path.join(f.installRoot, 'current.json'), 'utf8');
    await writeFile(f.entry, 'process.exitCode = 1;\n');
    await f.pack();
    const result = f.install();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /startup check/);
    assert.equal(await readFile(path.join(f.installRoot, 'current.json'), 'utf8'), previous);
    const version = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-File', path.join(f.installRoot, 'bin', 'scc.ps1'), '--version'],
      { encoding: 'utf8' },
    );
    assert.equal(version.trim(), '0.2.1');
  },
);

test(
  'installer activates a packaged CLI and preserves unrelated files on reinstall',
  { skip: process.platform !== 'win32', timeout: 120000 },
  async (t) => {
    const f = await installerFixture(t);
    await mkdir(f.installRoot);
    await writeFile(path.join(f.installRoot, 'preserve.txt'), 'Keep this file.');
    for (let index = 0; index < 2; index++) {
      const result = f.install();
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Super Claude Code/);
      assert.match(result.stdout, /Installed SuperClaudeCode 0.2.1/);
    }
    const config = JSON.parse(await readFile(path.join(f.installRoot, 'current.json'), 'utf8'));
    assert.equal(config.version, '0.2.1');
    const version = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-File', path.join(f.installRoot, 'bin', 'scc.ps1'), '--version'],
      { encoding: 'utf8' },
    );
    assert.equal(version.trim(), '0.2.1');
    assert.equal(
      await readFile(path.join(f.installRoot, 'preserve.txt'), 'utf8'),
      'Keep this file.',
    );
  },
);
