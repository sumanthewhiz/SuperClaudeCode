import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { access, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { NativeTerminal } from '../dist/terminal-host.js';
import { fixture, project } from './helpers.mjs';

async function downloadFixture(t, scenario) {
  const f = await fixture(t);
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-File',
      path.join(project, 'test', 'fixtures', 'installer-download.ps1'),
      '-Installer',
      path.join(project, 'install.ps1'),
      '-Directory',
      f.root,
      '-Scenario',
      scenario,
    ],
    { encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
}

test(
  'installer retries interrupted PowerShell downloads without reusing partial data',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const result = await downloadFixture(t, 'retry');
    assert.equal(result.failure, null);
    assert.equal(result.webCalls, 2);
    assert.equal(result.curlCalls, 0);
    assert.equal(result.pauses, 1);
    assert.equal(result.content, 'complete');
    assert.equal(result.partialRemains, false);
  },
);

test(
  'installer uses native curl and falls back cleanly when its connection is reset',
  { skip: process.platform !== 'win32' },
  async (t) => {
    for (const scenario of ['curl', 'fallback']) {
      const result = await downloadFixture(t, scenario);
      assert.equal(result.failure, null);
      assert.equal(result.curlCalls, 1);
      assert.equal(result.webCalls, scenario === 'curl' ? 0 : 1);
      assert.equal(result.content, 'complete');
      assert.equal(result.partialRemains, false);
      assert.equal(result.preference, 'Stop');
    }
  },
);

test(
  'failed or cancelled downloads leave existing files intact and clean partial files',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const exhausted = await downloadFixture(t, 'exhausted');
    assert.match(exhausted.failure, /after 3 attempts/);
    assert.equal(exhausted.curlCalls, 3);
    assert.equal(exhausted.webCalls, 3);
    assert.equal(exhausted.pauses, 2);
    assert.equal(exhausted.content, 'previous');
    assert.equal(exhausted.partialRemains, false);
    const cancelled = await downloadFixture(t, 'cancel');
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.curlCalls, 1);
    assert.equal(cancelled.webCalls, 0);
    assert.equal(cancelled.pauses, 0);
    assert.equal(cancelled.content, 'previous');
    assert.equal(cancelled.partialRemains, false);
  },
);

async function installerFixture(t, packageName = 'superclaudecode') {
  const f = await fixture(t);
  const payload = path.join(f.root, 'payload');
  const entry = path.join(payload, 'node_modules', packageName, 'dist', 'cli.js');
  await mkdir(path.dirname(entry), { recursive: true });
  await writeFile(entry, 'process.stdout.write("0.2.1\\n");\n');
  await writeFile(
    path.join(payload, 'release.json'),
    JSON.stringify({
      format: 1,
      version: '0.2.1',
      entry: `node_modules/${packageName}/dist/cli.js`,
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
  'installer selects one Node executable when multiple installations are on PATH',
  { skip: process.platform !== 'win32' },
  () => {
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        String.raw`$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:SCC_INSTALLER_PATH, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw $errors[0] }
$definition = $ast.Find({
  param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Find-Node'
}, $true)
. ([scriptblock]::Create($definition.Extent.Text))
function Get-Command {
  [pscustomobject]@{ Source = $env:SCC_NODE }
  [pscustomobject]@{ Source = 'Z:\\missing-node.exe' }
}
Find-Node`,
      ],
      {
        env: {
          ...process.env,
          SCC_INSTALLER_PATH: path.join(project, 'install.ps1'),
          SCC_NODE: process.execPath,
        },
        encoding: 'utf8',
        timeout: 15000,
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), process.execPath);
  },
);

async function promptedInstaller(f, inline = false) {
  const profile = path.join(f.root, 'isolated profile');
  const temporary = path.join(f.root, 'installer temporary');
  await mkdir(profile);
  await mkdir(temporary);
  const executable = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const command = inline
    ? [
        '-NoLogo',
        '-NoProfile',
        '-Command',
        `function Get-Command { param($Name,$CommandType,$ErrorAction); if($Name -ne 'curl.exe'){throw 'Unexpected command discovery.'} }
function Invoke-WebRequest { throw 'A download ran before the prompt test was cancelled.' }
function Start-Sleep { param($Seconds) }
[IO.File]::ReadAllText($env:SCC_INSTALLER_PATH) | iex`,
      ]
    : [
        '-NoLogo',
        '-NoProfile',
        '-File',
        path.join(project, 'install.ps1'),
        '-ArchivePath',
        f.archive,
        '-ChecksumPath',
        f.checksum,
        '-NoPathUpdate',
        '-SkipClaudeInstall',
      ];
  const terminal = new NativeTerminal(
    { command: executable, prefixArgs: [], source: executable },
    command,
    f.cwd,
    {
      ...f.env,
      USERPROFILE: profile,
      TEMP: temporary,
      TMP: temporary,
      SCC_INSTALLER_PATH: path.join(project, 'install.ps1'),
    },
    140,
    35,
  );
  let output = '',
    closed;
  terminal.on('data', (data) => {
    output += data;
  });
  terminal.on('diagnostic', (data) => {
    output += data;
  });
  terminal.exited.then((result) => {
    closed = result;
  });
  const plain = () => stripVTControlCharacters(output).replace(/\s+/g, '').toLowerCase();
  const wait = async (text) => {
    const deadline = Date.now() + 20000;
    while (!plain().includes(text)) {
      if (closed || Date.now() > deadline) throw new Error(output);
      await sleep(50);
    }
  };
  const defaultRoot = path.join(profile, 'SuperClaudeCode');
  try {
    await wait('pressentertokeepthisfolder');
    assert.ok(plain().includes('defaultinstallationfolder:'));
    assert.ok(plain().includes(defaultRoot.replace(/\s+/g, '').toLowerCase()));
    assert.ok(!plain().includes('gettingtheverifiedrelease'));
    assert.deepEqual(await readdir(temporary), []);
    await assert.rejects(access(defaultRoot), { code: 'ENOENT' });
  } catch (error) {
    terminal.stop();
    await terminal.exited;
    throw error;
  }
  return { terminal, defaultRoot, temporary, plain, wait, output: () => output };
}

test(
  'installer confirms the user-profile default or a custom folder before starting',
  { skip: process.platform !== 'win32', timeout: 120000 },
  async (t) => {
    for (const custom of [false, true]) {
      const f = await installerFixture(t);
      const run = await promptedInstaller(f);
      const expected = custom ? path.join(f.cwd, 'selected folder & spaces') : run.defaultRoot;
      const timer = setTimeout(() => run.terminal.stop(), 45000);
      try {
        if (custom) {
          run.terminal.write(`"${f.entry}"\r`);
          await run.wait('invalidinstallationfolder:');
          assert.ok(!run.plain().includes('gettingtheverifiedrelease'));
          run.terminal.write('".\\selected folder & spaces"\r');
        } else run.terminal.write('\r');
        assert.equal((await run.terminal.exited).code, 0, run.output());
        const current = JSON.parse(await readFile(path.join(expected, 'current.json'), 'utf8'));
        assert.equal(current.version, '0.2.1');
        assert.ok(current.entry.startsWith(expected + path.sep));
        if (custom) await assert.rejects(access(run.defaultRoot), { code: 'ENOENT' });
      } finally {
        clearTimeout(timer);
        run.terminal.stop();
        await run.terminal.exited;
      }
    }
  },
);

test(
  'installer cancellation and unattended runs without an explicit folder make no installation',
  { skip: process.platform !== 'win32', timeout: 60000 },
  async (t) => {
    const f = await installerFixture(t);
    const run = await promptedInstaller(f, true);
    const timer = setTimeout(() => run.terminal.stop(), 15000);
    try {
      run.terminal.write('\x03');
      await run.terminal.exited;
      assert.ok(!run.plain().includes('gettingtheverifiedrelease'));
      await assert.rejects(access(run.defaultRoot), { code: 'ENOENT' });
      assert.deepEqual(await readdir(run.temporary), []);
    } finally {
      clearTimeout(timer);
      run.terminal.stop();
      await run.terminal.exited;
    }
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-File',
        path.join(project, 'install.ps1'),
        '-ArchivePath',
        f.archive,
        '-ChecksumPath',
        f.checksum,
        '-NoPathUpdate',
        '-SkipClaudeInstall',
      ],
      {
        env: {
          ...f.env,
          USERPROFILE: path.dirname(run.defaultRoot),
          TEMP: run.temporary,
          TMP: run.temporary,
        },
        encoding: 'utf8',
        timeout: 15000,
      },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /supply -InstallRoot/);
    assert.doesNotMatch(result.stdout, /Getting the verified release/);
    await assert.rejects(access(run.defaultRoot), { code: 'ENOENT' });
    assert.deepEqual(await readdir(run.temporary), []);
  },
);

test(
  'installer still accepts the previous package layout without accepting arbitrary entry paths',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await installerFixture(t, 'superclaude-code');
    assert.equal(f.install().status, 0);
    const previous = await readFile(path.join(f.installRoot, 'current.json'), 'utf8');
    const manifestFile = path.join(f.root, 'payload', 'release.json');
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
    manifest.entry = 'node_modules/other-package/dist/cli.js';
    await writeFile(manifestFile, JSON.stringify(manifest));
    await f.pack();
    const rejected = f.install();
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /Release manifest is invalid/);
    assert.equal(await readFile(path.join(f.installRoot, 'current.json'), 'utf8'), previous);
  },
);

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
