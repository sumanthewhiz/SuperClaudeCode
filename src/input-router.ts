export type ConsoleCommand =
  { kind: 'resume' } | { kind: 'auto'; enabled: boolean } | { kind: 'help' };
export type InputEvent =
  | { type: 'input'; data: Buffer }
  | { type: 'command'; command: ConsoleCommand }
  | { type: 'preview'; text?: string; cursor?: number };

export class InputRouter {
  constructor(private readonly interceptLocalCommands = true) {}
  private line = '';
  private cursor = 0;
  private known = true;
  private local = false;
  private escape = '';
  private paste: string | undefined;
  private overflowPaste = false;
  private events: InputEvent[] = [];
  private output = '';

  get hasLocalCommand(): boolean {
    return this.local;
  }
  get hasPendingInput(): boolean {
    return this.local || this.line.length > 0 || !this.known;
  }
  get escapePending(): boolean {
    return this.escape === '\x1b';
  }

  reset(): void {
    this.line = '';
    this.cursor = 0;
    this.known = true;
    this.local = false;
    this.escape = '';
    this.paste = undefined;
    this.overflowPaste = false;
  }

  cancelLocal(): InputEvent[] {
    if (!this.local) return [];
    this.reset();
    return [{ type: 'preview' }];
  }

  private flushOutput(): void {
    if (this.output) this.events.push({ type: 'input', data: Buffer.from(this.output, 'latin1') });
    this.output = '';
  }

  private preview(): void {
    this.flushOutput();
    this.events.push({
      type: 'preview',
      text: this.local && this.line.length >= 4 ? this.line : undefined,
      cursor: this.cursor,
    });
  }

  private releaseLocal(): void {
    if (!this.local) return;
    this.local = false;
    this.preview();
    this.output += this.line;
    if (this.cursor < this.line.length) this.output += `\x1b[${this.line.length - this.cursor}D`;
  }

  private candidate(): boolean {
    const value = this.line.toLowerCase();
    return '/scc'.startsWith(value) || /^\/scc(?:\s|$)/.test(value);
  }

  private insert(value: string): void {
    this.line = this.line.slice(0, this.cursor) + value + this.line.slice(this.cursor);
    this.cursor += value.length;
  }

  private token(value: string): void {
    if (value === '\x1b[200~') {
      this.paste = '';
      return;
    }
    if (value === '\x1b[201~') {
      this.overflowPaste = false;
      return;
    }
    if (this.overflowPaste) {
      this.output += value;
      return;
    }
    if (value === '\x1b[I' || value === '\x1b[O') {
      this.output += value;
      return;
    }

    if (value === '\r' || value === '\n') {
      const command = this.local ? parseConsoleCommand(this.line) : undefined;
      if (command) {
        this.flushOutput();
        this.events.push({ type: 'command', command });
      } else {
        this.releaseLocal();
        this.output += value;
      }
      this.line = '';
      this.cursor = 0;
      this.known = true;
      this.local = false;
      return;
    }
    if (this.local && (value === '\x03' || value === '\x1b' || value === '\x15')) {
      this.line = '';
      this.cursor = 0;
      this.local = false;
      this.preview();
      return;
    }
    if (value === '\x7f' || value === '\b') {
      if (this.cursor > 0) {
        this.line = this.line.slice(0, this.cursor - 1) + this.line.slice(this.cursor);
        this.cursor--;
      }
      if (this.local) {
        if (!this.line) this.local = false;
        this.preview();
      } else this.output += value;
      return;
    }
    if (value.startsWith('\x1b')) {
      if (value === '\x1b[D') this.cursor = Math.max(0, this.cursor - 1);
      else if (value === '\x1b[C') this.cursor = Math.min(this.line.length, this.cursor + 1);
      else if (value === '\x1b[H' || value === '\x1b[1~') this.cursor = 0;
      else if (value === '\x1b[F' || value === '\x1b[4~') this.cursor = this.line.length;
      else {
        this.releaseLocal();
        this.known = false;
      }
      if (this.local) this.preview();
      else this.output += value;
      return;
    }
    if (value === '\x01' || value === '\x05') {
      this.cursor = value === '\x01' ? 0 : this.line.length;
      if (this.local) this.preview();
      else this.output += value;
      return;
    }
    if (value.length === 1 && value >= ' ' && value <= '~' && this.line.length < 4096) {
      if (this.interceptLocalCommands && this.known && !this.line && value === '/')
        this.local = true;
      this.insert(value);
      if (this.local) {
        if (!this.candidate()) this.releaseLocal();
        else if (this.line.length >= 4) this.preview();
      } else this.output += value;
      return;
    }
    this.releaseLocal();
    this.known = value === '\x03';
    this.line = '';
    this.cursor = 0;
    this.output += value;
  }

  feed(data: Buffer): InputEvent[] {
    this.events = [];
    this.output = '';
    for (const byte of data) {
      const value = String.fromCharCode(byte);
      if (this.paste !== undefined) {
        this.paste += value;
        if (this.paste.endsWith('\x1b[201~')) {
          const text = this.paste.slice(0, -6);
          const combined = this.line.slice(0, this.cursor) + text + this.line.slice(this.cursor);
          if (
            this.interceptLocalCommands &&
            (this.local || (this.known && !this.line)) &&
            !/[^\x20-\x7e]/.test(text) &&
            /^\/scc(?:\s|$)/i.test(combined)
          ) {
            this.local = true;
            this.insert(text);
            this.preview();
          } else {
            this.releaseLocal();
            this.output += `\x1b[200~${this.paste}`;
            this.known = false;
          }
          this.paste = undefined;
        } else if (this.paste.length > 4 * 1024 * 1024) {
          this.releaseLocal();
          this.output += `\x1b[200~${this.paste}`;
          this.paste = undefined;
          this.overflowPaste = true;
          this.known = false;
        }
        continue;
      }
      if (this.escape) {
        this.escape += value;
        if (this.escape === '\x1b[') continue;
        if (this.escape.length > 32 || (byte >= 64 && byte <= 126)) {
          const sequence = this.escape;
          this.escape = '';
          this.token(sequence);
        }
      } else if (byte === 27) this.escape = '\x1b';
      else this.token(value);
    }
    this.flushOutput();
    return this.interceptLocalCommands ? this.events : [{ type: 'input', data }];
  }
}

export function parseConsoleCommand(line: string): ConsoleCommand | undefined {
  const value = line.trim();
  if (!/^\/scc(?:\s|$)/i.test(value)) return undefined;
  if (/^\/scc\s+resume$/i.test(value)) return { kind: 'resume' };
  const match = /^\/scc\s+auto\s+(on|off)$/i.exec(value);
  if (match) return { kind: 'auto', enabled: match[1]!.toLowerCase() === 'on' };
  return { kind: 'help' };
}
