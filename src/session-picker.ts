import { emitKeypressEvents } from 'node:readline';
import type { Key } from 'node:readline';
import pc from 'picocolors';
import type { Session } from './schema.js';
import type { SessionStore } from './sessions.js';
import { messageOf } from './errors.js';
import { text } from './ui.js';

export class PickerState {
  index = 0;
  confirming?: string;
  notice = '';
  constructor(
    public rows: Session[],
    readonly currentId?: string,
  ) {
    const current = rows.findIndex((row) => row.id === currentId);
    if (current >= 0) this.index = current;
  }
  get selected(): Session | undefined {
    return this.rows[this.index];
  }
  active(row: Session): boolean {
    return row.id === this.currentId || row.status === 'running';
  }
  move(amount: number): void {
    this.index = Math.max(0, Math.min(this.rows.length - 1, this.index + amount));
    this.notice = '';
  }
  requestDelete(): boolean {
    const selected = this.selected;
    if (!selected) return false;
    if (this.active(selected)) {
      this.notice = 'Active sessions cannot be deleted.';
      return false;
    }
    this.confirming = selected.id;
    return true;
  }
}

export async function pickSession(
  store: SessionStore,
  currentId?: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const state = new PickerState(await store.list(), currentId);
  const input = process.stdin;
  const output = process.stdout;
  const pageSize = Math.max(3, Math.min(15, (output.rows || 24) - 10));
  const render = (): void => {
    const width = Math.max(30, (output.columns || 100) - 2);
    const clip = (value: string): string => text(value).slice(0, width);
    output.write('\x1b[2J\x1b[H');
    output.write(`${pc.bold('SuperClaudeCode - Resume session')}\n\n`);
    const first = Math.max(
      0,
      Math.min(state.index - Math.floor(pageSize / 2), state.rows.length - pageSize),
    );
    for (let index = first; index < Math.min(state.rows.length, first + pageSize); index++) {
      const row = state.rows[index]!;
      const line = clip(
        `${index === state.index ? '>' : ' '} [${state.active(row) ? 'ACTIVE' : 'inactive'}] ${row.name}  ${row.id.slice(0, 8)}`,
      );
      output.write(`${index === state.index ? pc.cyan(line) : line}\n`);
    }
    if (!state.rows.length) output.write('No saved sessions.\n');
    if (state.selected) output.write(`\n${pc.dim(clip(state.selected.cwd))}\n`);
    output.write(
      `\n${state.rows.length ? state.index + 1 : 0}/${state.rows.length}  Up/Down or PgUp/PgDn | Enter resume | x delete | Esc cancel\n`,
    );
    if (state.confirming) {
      output.write(
        pc.yellow(
          '\nDelete this session from SuperClaudeCode? [y/N]\nNative Claude history and project files are not deleted.\n',
        ),
      );
    }
    if (state.notice) output.write(`\n${pc.yellow(clip(state.notice))}\n`);
  };
  return new Promise((resolve, reject) => {
    let busy = false;
    let done = false;
    const finish = (value?: string): void => {
      if (done) return;
      done = true;
      input.removeListener('keypress', onKey);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = (): void => finish();
    const onKey = async (_value: string | undefined, key: Key): Promise<void> => {
      if (busy || done) return;
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        finish();
        return;
      }
      if (state.confirming) {
        if (key.name === 'y') {
          busy = true;
          const id = state.confirming;
          state.confirming = undefined;
          try {
            await store.deleteInactive(id);
            state.rows = await store.list();
            state.index = Math.max(0, Math.min(state.index, state.rows.length - 1));
            state.notice = 'Session deleted from SuperClaudeCode.';
          } catch (error) {
            state.notice = messageOf(error);
          }
          busy = false;
        } else state.confirming = undefined;
      } else if (key.name === 'up') state.move(-1);
      else if (key.name === 'down') state.move(1);
      else if (key.name === 'pageup') state.move(-pageSize);
      else if (key.name === 'pagedown') state.move(pageSize);
      else if (key.name === 'home') state.move(-state.rows.length);
      else if (key.name === 'end') state.move(state.rows.length);
      else if (key.name === 'x') state.requestDelete();
      else if (key.name === 'return' && state.selected) {
        finish(state.selected.id);
        return;
      }
      render();
    };
    try {
      emitKeypressEvents(input);
      input.on('keypress', onKey);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) finish();
      else render();
    } catch (error) {
      input.removeListener('keypress', onKey);
      signal?.removeEventListener('abort', onAbort);
      reject(error);
    }
  });
}
