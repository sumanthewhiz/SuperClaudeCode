import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { UserError } from './errors.js';
import type { Executable, ProcessResult } from './process.js';

export class NativeTerminal extends EventEmitter {
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<ProcessResult>;
  private ended = false;
  private pendingOutput = '';

  constructor(
    target: Executable,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    columns = 100,
    rows = 30,
  ) {
    super();
    const manifest = JSON.parse(
      readFileSync(new URL('./terminal-host.json', import.meta.url), 'utf8'),
    ) as { file: string };
    if (!/^TerminalHost-[a-f0-9]{12}\.exe$/.test(manifest.file))
      throw new UserError('Invalid terminal-host manifest. Rebuild the project.');
    this.child = spawn(fileURLToPath(new URL(`./${manifest.file}`, import.meta.url)), [], {
      env,
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.exited = new Promise((resolve, reject) => {
      this.child.once('error', (error) => {
        this.ended = true;
        reject(
          new UserError(
            `Cannot start terminal controls: ${error.message}. Run npm run build or use --native-terminal.`,
          ),
        );
      });
      this.child.once('close', (code, signal) => {
        this.ended = true;
        resolve({ code: code ?? 1, signal });
      });
    });
    this.child.stdout.on('data', (data: Buffer) => {
      let value = (this.pendingOutput + data.toString('latin1')).replace(/\x1b\[\?9001[hl]/g, '');
      const prefix = '\x1b[?9001';
      let held = 0;
      for (let length = 1; length <= prefix.length; length++) {
        if (value.endsWith(prefix.slice(0, length))) held = length;
      }
      this.pendingOutput = held ? value.slice(-held) : '';
      if (held) value = value.slice(0, -held);
      if (value) this.emit('data', Buffer.from(value, 'latin1'));
    });
    this.child.stderr.on('data', (data: Buffer) => this.emit('diagnostic', data));
    this.child.stdin.on('error', () => {});
    this.child.stdin.write(
      `${JSON.stringify({ command: target.command, args: [...target.prefixArgs, ...args], cwd, columns, rows })}\n`,
    );
  }

  private frame(kind: number, body: Buffer): void {
    if (this.ended || this.child.stdin.destroyed) return;
    const header = Buffer.alloc(5);
    header[0] = kind;
    header.writeInt32LE(body.length, 1);
    this.child.stdin.write(Buffer.concat([header, body]));
  }

  write(data: Buffer | string): void {
    this.frame(1, typeof data === 'string' ? Buffer.from(data) : data);
  }

  resize(columns: number, rows: number): void {
    const body = Buffer.alloc(8);
    body.writeInt32LE(columns, 0);
    body.writeInt32LE(rows, 4);
    this.frame(2, body);
  }

  stop(): void {
    if (!this.ended) this.child.stdin.end();
  }
}
