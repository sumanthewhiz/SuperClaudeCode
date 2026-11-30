import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createConnection, createServer } from 'node:net';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { UserError, isErrno } from './errors.js';
import { atomicJson, readJson } from './storage.js';
import type { SessionStore } from './sessions.js';

const endpointSchema = z
  .object({
    pid: z.number().int().positive(),
    address: z.string(),
    capability: z.string().length(64),
  })
  .strict();

export async function serveHandoff(
  home: string,
  id: string,
  release: () => Promise<void>,
): Promise<() => Promise<void>> {
  const directory = path.join(home, 'controllers');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const capability = randomBytes(32).toString('hex');
  const address =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\superclaude-${capability.slice(0, 24)}`
      : path.join(tmpdir(), `scc-${capability.slice(0, 24)}.sock`);
  const file = path.join(directory, `${id}.json`);
  let requested = false;
  const server = createServer((socket) => {
    let body = '';
    socket.setEncoding('utf8');
    socket.setTimeout(30000, () => socket.destroy());
    socket.on('data', async (chunk: string) => {
      body += chunk;
      if (body.length > 4096) {
        socket.destroy();
        return;
      }
      if (!body.includes('\n')) return;
      socket.removeAllListeners('data');
      try {
        const request = JSON.parse(body.slice(0, body.indexOf('\n'))) as { capability?: string };
        const supplied = Buffer.from(request.capability || '');
        const expected = Buffer.from(capability);
        if (
          supplied.length !== expected.length ||
          !timingSafeEqual(supplied, expected) ||
          requested
        ) {
          socket.end('{"accepted":false}\n');
          return;
        }
        requested = true;
        await release();
        socket.end('{"accepted":true}\n');
      } catch {
        requested = false;
        socket.end('{"accepted":false}\n');
      }
    });
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(address, resolve);
  });
  await atomicJson(file, { pid: process.pid, address, capability });
  return async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      const current = JSON.parse(await readFile(file, 'utf8')) as { capability?: string };
      if (current.capability === capability) await rm(file, { force: true });
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) throw error;
    }
    if (process.platform !== 'win32') await rm(address, { force: true });
  };
}

export async function requestHandoff(home: string, id: string): Promise<boolean> {
  let endpoint: z.infer<typeof endpointSchema>;
  try {
    endpoint = await readJson(path.join(home, 'controllers', `${id}.json`), endpointSchema);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return false;
    throw error;
  }
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint.address);
    let response = '';
    socket.setEncoding('utf8');
    socket.setTimeout(30000, () => {
      socket.destroy();
      reject(new UserError('The other terminal did not release this session.'));
    });
    socket.once('connect', () =>
      socket.write(`${JSON.stringify({ capability: endpoint.capability })}\n`),
    );
    socket.on('data', (chunk: string) => {
      response += chunk;
      if (response.length > 4096) socket.destroy();
    });
    socket.once('end', () => {
      socket.destroy();
      try {
        if ((JSON.parse(response) as { accepted: boolean }).accepted !== true) {
          reject(
            new UserError(
              'The other terminal is editing or handling a command. Clear its input and try again.',
            ),
          );
        } else resolve(true);
      } catch {
        reject(new UserError('The other terminal could not release this session.'));
      }
    });
    socket.once('error', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

export async function waitInactive(
  store: SessionStore,
  id: string,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    if ((await store.read(id)).status !== 'running') return;
    await delay(150, undefined, { signal });
  }
  throw new UserError('Session activation cancelled.');
}
