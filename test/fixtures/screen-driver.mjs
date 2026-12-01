import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { readFile } from 'node:fs/promises';

const child = spawn(process.execPath, process.argv.slice(2), {
  stdio: 'inherit',
  env: process.env,
});
const server = createServer((socket) => {
  socket.on('data', async () => {
    try {
      const args = [process.env.SCC_SCREEN_FILE];
      const result = spawnSync(process.env.SCC_SCREEN_EXE, args, {
        stdio: 'inherit',
        windowsHide: true,
        timeout: 5000,
      });
      if (result.status !== 0) throw new Error('Console snapshot failed.');
      socket.end(await readFile(process.env.SCC_SCREEN_FILE, 'utf8'));
    } catch (error) {
      socket.end(JSON.stringify({ error: error.message }));
    }
  });
  socket.on('error', () => {});
});
server.listen(process.env.SCC_SCREEN_SOCKET);
child.once('exit', (code) => {
  server.close();
  process.exitCode = code;
});
child.once('error', (error) => {
  console.error(error.message);
  server.close();
  process.exitCode = 1;
});
