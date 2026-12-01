import type { Readable } from 'node:stream';

export type TerminalKey =
  | 'escape'
  | 'return'
  | 'up'
  | 'down'
  | 'pageup'
  | 'pagedown'
  | 'home'
  | 'end'
  | 'x'
  | 'y'
  | 'all'
  | 'other';

function character(code: number): TerminalKey {
  if (code === 27 || code === 3) return 'escape';
  if (code === 1) return 'all';
  if (code === 13 || code === 10) return 'return';
  if (code === 120 || code === 88) return 'x';
  if (code === 121 || code === 89) return 'y';
  return 'other';
}

export class TerminalKeys {
  private pending = '';
  private pasting = false;

  get escapePending(): boolean {
    return this.pending === '\x1b';
  }

  flushEscape(): TerminalKey[] {
    if (!this.escapePending) return [];
    this.pending = '';
    return ['escape'];
  }

  feed(data: Buffer): TerminalKey[] {
    this.pending += data.toString('latin1');
    const keys: TerminalKey[] = [];
    while (this.pending) {
      if (this.pasting) {
        const end = this.pending.indexOf('\x1b[201~');
        if (end < 0) {
          this.pending = this.pending.slice(-5);
          break;
        }
        this.pending = this.pending.slice(end + 6);
        this.pasting = false;
        continue;
      }
      if (!this.pending.startsWith('\x1b')) {
        keys.push(character(this.pending.charCodeAt(0)));
        this.pending = this.pending.slice(1);
        continue;
      }
      if (this.pending.length === 1) break;
      if (this.pending.startsWith('\x1bO')) {
        if (this.pending.length < 3) break;
        const key = ({ A: 'up', B: 'down', C: 'other', D: 'other', H: 'home', F: 'end' } as const)[
          this.pending[2] as 'A'
        ];
        if (key) keys.push(key);
        this.pending = this.pending.slice(3);
        continue;
      }
      const sequence = /^\x1b\[([0-?]*)([ -/]*)([@-~])/.exec(this.pending);
      if (!sequence) {
        if (this.pending.startsWith('\x1b[') && this.pending.length < 128) break;
        this.pending = this.pending.slice(2);
        continue;
      }
      this.pending = this.pending.slice(sequence[0].length);
      const parameters = sequence[1]!.split(';');
      const final = sequence[3];
      const simple = ({ A: 'up', B: 'down', C: 'other', D: 'other', H: 'home', F: 'end' } as const)[
        final as 'A'
      ];
      if (simple) keys.push(simple);
      else if (final === '~' && parameters[0] === '200') this.pasting = true;
      else if (final === '~' && parameters[0] === '27') keys.push(character(Number(parameters[2])));
      else if (final === '~') {
        const key = (
          {
            '1': 'home',
            '4': 'end',
            '5': 'pageup',
            '6': 'pagedown',
            '7': 'home',
            '8': 'end',
          } as const
        )[parameters[0] as '1'];
        if (key) keys.push(key);
        else if (parameters[0] !== '201') keys.push('other');
      } else if (final === 'u') {
        if (parameters[1]?.split(':')[1] === '3') continue;
        const code = Number(parameters[0]?.split(':')[0]);
        const modifiers = Number(parameters[1]?.split(':')[0] || 1);
        keys.push(
          code === 97 && (modifiers - 1) & 4
            ? 'all'
            : code === 99 && (modifiers - 1) & 4
              ? 'escape'
              : code === 27 || modifiers <= 2
                ? character(code)
                : 'other',
        );
      } else if (final === '_' && parameters[3] === '1') {
        const key = (
          {
            '33': 'pageup',
            '34': 'pagedown',
            '35': 'end',
            '36': 'home',
            '38': 'up',
            '40': 'down',
          } as const
        )[parameters[0] as '33'];
        keys.push(key || character(Number(parameters[2]) || Number(parameters[0])));
      }
    }
    return keys;
  }
}

export function listenTerminalKeys(
  input: Readable,
  handle: (key: TerminalKey) => void,
): () => void {
  const decoder = new TerminalKeys();
  let escapeTimer: NodeJS.Timeout | undefined;
  const onData = (data: Buffer): void => {
    clearTimeout(escapeTimer);
    for (const key of decoder.feed(data)) handle(key);
    if (decoder.escapePending)
      escapeTimer = setTimeout(() => {
        for (const key of decoder.flushEscape()) handle(key);
      }, 50);
  };
  input.on('data', onData);
  return () => {
    clearTimeout(escapeTimer);
    input.removeListener('data', onData);
  };
}
