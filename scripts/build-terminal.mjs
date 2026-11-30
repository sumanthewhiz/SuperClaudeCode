import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const shell = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const runtime = execFileSync(
    shell,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '[System.Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()',
    ],
    { encoding: 'utf8', windowsHide: true },
  ).trim();
  const compiler = path.join(runtime, 'csc.exe');
  if (!existsSync(compiler))
    throw new Error('The platform C# compiler is required to build terminal controls.');
  const source = path.join(root, 'native', 'TerminalHost.cs');
  const hash = createHash('sha256').update(readFileSync(source)).digest('hex').slice(0, 12);
  const filename = `TerminalHost-${hash}.exe`;
  const output = path.join(root, 'dist', filename);
  if (!existsSync(output))
    execFileSync(
      compiler,
      [
        '/nologo',
        '/noconfig',
        '/target:exe',
        '/platform:anycpu',
        '/optimize+',
        '/reference:System.dll',
        '/reference:System.Web.Extensions.dll',
        `/out:${output}`,
        source,
      ],
      { stdio: 'inherit', windowsHide: true },
    );
  const manifest = path.join(root, 'dist', 'terminal-host.json');
  const temporary = `${manifest}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ file: filename, sourceHash: hash }, null, 2)}\n`);
  renameSync(temporary, manifest);
  writeFileSync(path.join(root, 'dist', '.npmignore'), `TerminalHost*.exe\n!${filename}\n`);
}
