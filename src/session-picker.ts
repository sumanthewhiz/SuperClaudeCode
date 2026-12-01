import pc from 'picocolors';
import type { Session } from './schema.js';
import type { SessionStore } from './sessions.js';
import { messageOf } from './errors.js';
import { text } from './ui.js';
import { listenTerminalKeys } from './terminal-keys.js';
import type { TerminalKey } from './terminal-keys.js';
import type { Readable, Writable } from 'node:stream';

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
    this.notice = '';
    this.confirming = selected.id;
    return true;
  }
}

export async function pickSession(
  store: SessionStore,
  currentId?: string,
  signal?: AbortSignal,
  io: { input: Readable; output: Writable & { rows?: number; columns?: number } } = {
    input: process.stdin,
    output: process.stdout,
  },
  cwd?: string,
): Promise<string | undefined> {
  let state = new PickerState([], currentId);
  let loaded = false;
  let allProjects = !cwd;
  const list = () =>
    store.list({ includeProgrammatic: false, ...(allProjects ? {} : { dir: cwd }) });
  const { input, output } = io;
  const pageSize = Math.max(3, Math.min(15, (output.rows || 24) - 12));
  const render = (): void => {
    const width = Math.max(30, (output.columns || 100) - 2);
    const clip = (value: string): string => text(value).slice(0, width);
    output.write('\x1b[2J\x1b[H');
    output.write(
      `${pc.bold('SuperClaudeCode - Resume session')}\n${allProjects ? 'All projects' : 'Current directory'}\n\n`,
    );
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
    if (!state.rows.length) output.write(loaded ? 'No saved sessions.\n' : 'Loading sessions...\n');
    if (state.selected) output.write(`\n${pc.dim(clip(state.selected.cwd))}\n`);
    output.write(
      `\n${state.rows.length ? state.index + 1 : 0}/${state.rows.length} | Up/Down/PgUp/PgDn | Enter: resume | x: delete\nEsc: cancel | Ctrl+A: ${allProjects ? 'current directory' : 'all projects'}\n`,
    );
    if (state.confirming) {
      output.write(
        pc.yellow(
          '\nPermanently delete this Claude Code session? [y/N]\nLocal history is removed; project files are kept.\n',
        ),
      );
    }
    if (state.notice) output.write(`\n${pc.yellow(clip(state.notice))}\n`);
  };
  return new Promise((resolve, reject) => {
    let busy = false;
    let done = false;
    let stopKeys = (): void => {};
    let timer: NodeJS.Timeout | undefined;
    let refreshing = false;
    const finish = (value?: string): void => {
      if (done) return;
      done = true;
      stopKeys();
      clearInterval(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = (): void => finish();
    const onKey = async (key: TerminalKey): Promise<void> => {
      if (done) return;
      if (key === 'escape') {
        finish();
        return;
      }
      if (busy || !loaded) return;
      if (state.confirming) {
        if (key === 'y') {
          busy = true;
          const id = state.confirming;
          state.confirming = undefined;
          try {
            await store.deleteInactive(id);
            state.rows = await list();
            state.index = Math.max(0, Math.min(state.index, state.rows.length - 1));
            state.notice = 'Session and local Claude history deleted.';
          } catch (error) {
            state.notice = messageOf(error);
          }
          busy = false;
        } else state.confirming = undefined;
      } else if (key === 'all' && cwd && !refreshing) {
        allProjects = !allProjects;
        busy = true;
        try {
          const rows = await list();
          if (!done) state = new PickerState(rows, currentId);
        } catch (error) {
          allProjects = !allProjects;
          state.notice = messageOf(error);
        } finally {
          busy = false;
        }
      } else if (key === 'up') state.move(-1);
      else if (key === 'down') state.move(1);
      else if (key === 'pageup') state.move(-pageSize);
      else if (key === 'pagedown') state.move(pageSize);
      else if (key === 'home') state.move(-state.rows.length);
      else if (key === 'end') state.move(state.rows.length);
      else if (key === 'x') state.requestDelete();
      else if (key === 'return' && state.selected) {
        finish(state.selected.id);
        return;
      }
      if (!done) render();
    };
    try {
      stopKeys = listenTerminalKeys(input, onKey);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) finish();
      else {
        render();
        timer = setInterval(() => {
          if (done || busy || refreshing || !loaded || state.confirming) return;
          refreshing = true;
          void list()
            .then((rows) => {
              if (done || busy || state.confirming) return;
              if (JSON.stringify(rows) === JSON.stringify(state.rows)) return;
              const selected = state.selected?.id;
              state.rows = rows;
              const index = rows.findIndex((row) => row.id === selected);
              state.index = index < 0 ? Math.max(0, Math.min(state.index, rows.length - 1)) : index;
              render();
            })
            .catch((error) => {
              if (!done) {
                state.notice = messageOf(error);
                render();
              }
            })
            .finally(() => {
              refreshing = false;
            });
        }, 2000);
        timer.unref();
        void list()
          .then((rows) => {
            if (done) return;
            state = new PickerState(rows, currentId);
            loaded = true;
            render();
          })
          .catch((error) => {
            if (done) return;
            done = true;
            stopKeys();
            clearInterval(timer);
            signal?.removeEventListener('abort', onAbort);
            reject(error);
          });
      }
    } catch (error) {
      stopKeys();
      clearInterval(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(error);
    }
  });
}
