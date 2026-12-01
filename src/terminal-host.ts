import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { UserError } from './errors.js';
import type { Executable, ProcessResult } from './process.js';

export class TerminalOutput {
  private readonly utf8 = new StringDecoder('utf8');
  private pending = '';
  alternateScreen = false;
  cursorVisible = true;

  feed(data: Buffer): Buffer {
    const text = this.pending + this.utf8.write(data);
    this.pending = '';
    const output: string[] = [];
    let copied = 0;
    let offset = 0;
    while (true) {
      const start = text.indexOf('\x1b', offset);
      if (start < 0) break;
      let end = start + 2;
      const kind = text[start + 1];
      if (kind === '[') {
        const sequence = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(text.slice(start));
        if (sequence) end = start + sequence[0].length;
        else if (/^\x1b\[[0-?]*[ -/]*$/.test(text.slice(start))) end = text.length + 1;
      } else if (kind && ']P_^X'.includes(kind)) {
        const stop = text.indexOf('\x1b\\', end);
        const bell = kind === ']' ? text.indexOf('\x07', end) : -1;
        end =
          stop >= 0 && (bell < 0 || stop < bell)
            ? stop + 2
            : bell >= 0
              ? bell + 1
              : text.length + 1;
      } else if (kind && kind >= ' ' && kind <= '/') {
        while (end < text.length && text[end]! >= ' ' && text[end]! <= '/') end++;
        end++;
      }
      if (end > text.length) {
        this.pending = text.slice(start);
        output.push(text.slice(copied, start).replace(/\n/g, '\x1bD'));
        copied = text.length;
        break;
      }
      const sequence = text.slice(start, end);
      const mode = /^\x1b\[\?([\d;]+)([hl])$/.exec(sequence);
      if (mode) {
        const modes = mode[1]!.split(';');
        if (modes.some((value) => ['47', '1047', '1049'].includes(value)))
          this.alternateScreen = mode[2] === 'h';
        if (modes.includes('25')) this.cursorVisible = mode[2] === 'h';
      }
      output.push(text.slice(copied, start).replace(/\n/g, '\x1bD'));
      if (!/^\x1b\[\?9001[hl]$/.test(sequence)) output.push(sequence);
      copied = end;
      offset = end;
    }
    // ConPTY's LF keeps the column; the outer Windows console's LF resets it.
    output.push(text.slice(copied).replace(/\n/g, '\x1bD'));
    return Buffer.from(output.join(''));
  }
}

export class NativeTerminal extends EventEmitter {
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<ProcessResult>;
  private ended = false;
  private readonly decoder = new TerminalOutput();

  get alternateScreen(): boolean {
    return this.decoder.alternateScreen;
  }
  get cursorVisible(): boolean {
    return this.decoder.cursorVisible;
  }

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
      const value = this.decoder.feed(data);
      if (value.length) this.emit('data', value);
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
