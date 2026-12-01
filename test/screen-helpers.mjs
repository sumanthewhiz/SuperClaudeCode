import { execFileSync } from 'node:child_process';
import { createConnection } from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { project } from './helpers.mjs';

export function screenEnvironment(root) {
  const executable = path.join(root, 'ScreenSnapshot.exe');
  execFileSync(
    'powershell.exe',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '$compiler=Join-Path ([System.Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) csc.exe; & $compiler /nologo /target:exe /platform:anycpu /reference:System.Web.Extensions.dll ("/out:" + $env:SCC_SCREEN_EXE) $env:SCC_SCREEN_SOURCE',
    ],
    {
      env: {
        ...process.env,
        SCC_SCREEN_EXE: executable,
        SCC_SCREEN_SOURCE: path.join(project, 'test', 'fixtures', 'ScreenSnapshot.cs'),
      },
      stdio: 'pipe',
    },
  );
  return {
    SCC_SCREEN_EXE: executable,
    SCC_SCREEN_FILE: path.join(root, 'screen.json'),
    SCC_SCREEN_SOCKET: `\\\\.\\pipe\\scc-screen-${randomUUID()}`,
  };
}

export function readScreen(environment) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(environment.SCC_SCREEN_SOCKET);
    let response = '';
    socket.setEncoding('utf8');
    socket.setTimeout(5000, () => socket.destroy(new Error('Snapshot timed out.')));
    socket.once('connect', () => socket.write('snapshot\n'));
    socket.on('data', (data) => {
      response += data;
    });
    socket.once('error', reject);
    socket.once('end', () => {
      socket.destroy();
      try {
        const result = JSON.parse(response);
        if (result.error) throw new Error(result.error);
        resolve(result);
      } catch (error) {
        reject(error);
      }
    });
  });
}
