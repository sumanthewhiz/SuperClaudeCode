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
import { permissionModeSchema } from './schema.js';

export const sessionControlSchema = z
  .object({
    action: z.enum(['resume', 'auto', 'restart', 'update']),
    mode: z.enum(['on', 'off']).optional(),
    currentMode: permissionModeSchema.optional(),
    currentVersion: z
      .string()
      .regex(/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/)
      .optional(),
    targetId: z.uuid().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.action === 'auto' || (value.mode === undefined && value.currentMode === undefined),
    'Only auto accepts mode selections.',
  )
  .refine(
    (value) => value.action === 'update' || value.currentVersion === undefined,
    'Only update accepts a running version.',
  )
  .refine(
    (value) => value.action === 'resume' || value.targetId === undefined,
    'Only resume accepts a target session.',
  );
export type SessionControlCommand = z.infer<typeof sessionControlSchema>;
export type SessionControls = (
  command: SessionControlCommand,
  signal: AbortSignal,
) => Promise<string | void>;

const endpointSchema = z
  .object({
    pid: z.number().int().positive(),
    address: z.string(),
    capability: z.string().length(64),
    protocol: z.number().int().optional(),
    controls: z.boolean().optional(),
  })
  .strict();

export async function serveHandoff(
  home: string,
  id: string,
  release: () => Promise<void>,
  controls?: SessionControls,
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
        const request = JSON.parse(body.slice(0, body.indexOf('\n'))) as {
          capability?: string;
          operation?: string;
          command?: unknown;
        };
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
        if (request.operation === 'control') {
          if (!controls) throw new UserError('Interactive session controls are unavailable.');
          const cancellation = new AbortController();
          socket.setTimeout(0);
          socket.once('close', () => cancellation.abort());
          const result = await controls(
            sessionControlSchema.parse(request.command),
            cancellation.signal,
          );
          socket.end(`${JSON.stringify({ accepted: true, result })}\n`);
          return;
        }
        if (request.operation && request.operation !== 'handoff')
          throw new UserError('Unknown controller operation.');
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
  await atomicJson(file, {
    pid: process.pid,
    address,
    capability,
    protocol: 7,
    controls: Boolean(controls),
  });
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

async function controllerRequest(home: string, id: string, request: object): Promise<unknown> {
  z.uuid().parse(id);
  let endpoint: z.infer<typeof endpointSchema>;
  try {
    endpoint = await readJson(path.join(home, 'controllers', `${id}.json`), endpointSchema);
  } catch (error) {
    if (isErrno(error, 'ENOENT'))
      throw new UserError('Start an interactive SuperClaudeCode terminal to use this command.');
    throw error;
  }
  if (endpoint.protocol !== 7 || !endpoint.controls) {
    throw new UserError(
      'This running terminal uses an older controller. Restart SuperClaudeCode once and resume this conversation to load the native menu commands.',
    );
  }
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint.address);
    let response = '';
    socket.setEncoding('utf8');
    socket.setTimeout(300000, () => {
      socket.destroy();
      reject(new UserError('The session control request timed out.'));
    });
    socket.once('connect', () =>
      socket.write(`${JSON.stringify({ ...request, capability: endpoint.capability })}\n`),
    );
    socket.on('data', (chunk: string) => {
      response += chunk;
      if (response.length > 4096) socket.destroy(new Error('Invalid controller response.'));
    });
    socket.once('error', () =>
      reject(new UserError('The interactive terminal is no longer available.')),
    );
    socket.once('end', () => {
      socket.destroy();
      try {
        const result = JSON.parse(response) as { accepted: boolean; result?: unknown };
        if (!result.accepted)
          throw new UserError(
            'The terminal could not handle this command. Close another open picker and retry.',
          );
        resolve(result.result);
      } catch (error) {
        reject(error);
      }
    });
  });
}

export async function requestSessionControl(
  home: string,
  id: string,
  command: SessionControlCommand,
): Promise<string | undefined> {
  return z
    .string()
    .optional()
    .parse(await controllerRequest(home, id, { operation: 'control', command }));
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
    if (!(await store.isActive(id)) && !(await store.isLocked(id))) return;
    await delay(300, undefined, { signal });
  }
  throw new UserError('Session activation cancelled.');
}
