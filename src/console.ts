import { emitKeypressEvents } from 'node:readline';
import type { Key } from 'node:readline';
import pc from 'picocolors';
import { Launcher } from './launcher.js';
import type { LaunchOptions } from './launcher.js';
import type { ConfigStore } from './storage.js';
import type { SessionStore } from './sessions.js';
import { NativeTerminal } from './terminal-host.js';
import { InputRouter } from './input-router.js';
import type { ConsoleCommand, InputEvent } from './input-router.js';
import { pickSession } from './session-picker.js';
import { requestHandoff, serveHandoff, waitInactive } from './handoff.js';
import { messageOf, UserError } from './errors.js';
import { showSplash } from './splash.js';
import { setTimeout as delay } from 'node:timers/promises';

type Intent =
  | { kind: 'resume'; id: string }
  | { kind: 'mode'; id: string; mode: 'auto' | 'default' }
  | { kind: 'handoff' };

export async function runWorkspaceConsole(
  store: ConfigStore,
  sessions: SessionStore,
  initial: LaunchOptions,
): Promise<number> {
  const input = process.stdin;
  const output = process.stdout;
  const originalRaw = input.isRaw;
  const remembered = new Map<string, LaunchOptions>();
  const common = { ...initial };
  for (const key of [
    'cwd',
    'workspace',
    'profile',
    'config',
    'agent',
    'name',
    'prompt',
    'resume',
    'continue',
  ] as const)
    delete common[key];
  let options = { ...initial };
  let fallback: LaunchOptions | undefined;
  showSplash();
  try {
    while (true) {
      let intent: Intent | undefined;
      let currentId = '';
      let sawNativeInput = false;
      let previousMode: LaunchOptions['permissionMode'] = 'inherit';
      const launcher = new Launcher(store, sessions, async (target, args, cwd, env) => {
        if (!env?.SUPERCLAUDE_SESSION_ID)
          throw new UserError('Terminal controls need a persistent session.');
        currentId = env.SUPERCLAUDE_SESSION_ID;
        previousMode =
          (
            JSON.parse(env.SUPERCLAUDE_CONTEXT || '{}') as {
              permissionMode?: LaunchOptions['permissionMode'];
            }
          ).permissionMode || 'inherit';
        remembered.set(currentId, { ...options });
        const terminal = new NativeTerminal(
          target,
          args,
          cwd,
          env,
          output.columns || 100,
          output.rows || 30,
        );
        const router = new InputRouter();
        let modal = false;
        let preview = false;
        let busy = false;
        let stopping = false;
        let escapeTimer: NodeJS.Timeout | undefined;
        let queued: Buffer[] = [];
        let queuedBytes = 0;
        let modalAbort: AbortController | undefined;
        const display = (data: Buffer): void => {
          if (modal) {
            queued.push(data);
            queuedBytes += data.length;
            if (queuedBytes > 2 * 1024 * 1024) terminal.child.stdout.pause();
          } else output.write(data);
        };
        terminal.on('data', display);
        terminal.on('diagnostic', (data: Buffer) => process.stderr.write(data));
        const resize = (): void => terminal.resize(output.columns || 100, output.rows || 30);
        output.on('resize', resize);
        const exitNative = async (): Promise<void> => {
          if (!stopping) {
            stopping = true;
            for (let attempt = 0; attempt < 3; attempt++) {
              terminal.write('\x03');
              const closed = await Promise.race([
                terminal.exited.then(() => true),
                delay(400, false, { ref: false }),
              ]);
              if (closed) return;
            }
            const closed = await Promise.race([
              terminal.exited.then(() => true),
              delay(5000, false, { ref: false }),
            ]);
            if (!closed) {
              stopping = false;
              intent = undefined;
              throw new UserError(
                'The native session is still stopping. Finish its current operation and try again.',
              );
            }
          }
          await terminal.exited;
        };
        const restore = (resetInput = true): void => {
          if (!modal) return;
          output.write('\x1b[?1049l');
          modal = false;
          preview = false;
          for (const data of queued) output.write(data);
          queued = [];
          queuedBytes = 0;
          terminal.child.stdout.resume();
          if (resetInput) router.reset();
        };
        const handle = async (command: ConsoleCommand): Promise<void> => {
          if (busy || stopping) return;
          busy = true;
          input.removeListener('data', onData);
          if (escapeTimer) clearTimeout(escapeTimer);
          modalAbort = new AbortController();
          if (!modal) output.write('\x1b[?1049h');
          modal = true;
          preview = false;
          output.write('\x1b[2J\x1b[H');
          try {
            if (command.kind === 'resume') {
              const id = await pickSession(sessions, currentId, modalAbort.signal);
              if (id && id !== currentId) {
                const selected = await sessions.find(id);
                if (selected.status === 'running') {
                  output.write(
                    '\x1b[2J\x1b[HActivating session from another terminal... (Esc cancels waiting)\n',
                  );
                  const abort = (_value: string | undefined, key: Key): void => {
                    if (key.name === 'escape' || (key.ctrl && key.name === 'c'))
                      modalAbort?.abort();
                  };
                  emitKeypressEvents(input);
                  input.on('keypress', abort);
                  try {
                    await requestHandoff(store.home, id);
                    await waitInactive(sessions, id, modalAbort.signal);
                  } finally {
                    input.removeListener('keypress', abort);
                  }
                }
                intent = { kind: 'resume', id };
              }
            } else if (command.kind === 'auto') {
              intent = { kind: 'mode', id: currentId, mode: command.enabled ? 'auto' : 'default' };
            } else {
              output.write(
                'SuperClaudeCode commands\n\n/scc resume       Scroll and switch sessions; x deletes inactive entries\n/scc auto on      Use native auto permission mode\n/scc auto off     Return to native default permission mode\n\nPress any key to return.',
              );
              emitKeypressEvents(input);
              await new Promise<void>((resolve) => input.once('keypress', () => resolve()));
            }
            restore();
            if (intent && intent.kind !== 'handoff') await exitNative();
          } catch (error) {
            restore();
            output.write(`\n${pc.yellow(messageOf(error))}\n`);
            terminal.write('\x0c');
          } finally {
            busy = false;
            modalAbort = undefined;
            if (!stopping) input.on('data', onData);
          }
        };
        const route = (events: InputEvent[]): void => {
          for (const event of events) {
            if (event.type === 'input') {
              if (!busy && !stopping) {
                if (event.data.length) sawNativeInput = true;
                terminal.write(event.data);
              }
            } else if (event.type === 'preview') {
              if (event.text !== undefined) {
                if (!modal) output.write('\x1b[?1049h');
                modal = true;
                preview = true;
                output.write(
                  `\x1b[2J\x1b[HSuperClaudeCode command\n\n> ${event.text}\n\nresume | auto on | auto off\nEsc cancels`,
                );
                output.write(`\x1b[3;${3 + (event.cursor ?? event.text.length)}H`);
              } else if (preview) restore(false);
            } else void handle(event.command);
          }
        };
        const onData = (data: Buffer): void => {
          if (escapeTimer) clearTimeout(escapeTimer);
          route(router.feed(data));
          if (router.escapePending && router.hasLocalCommand) {
            escapeTimer = setTimeout(() => route(router.cancelLocal()), 40);
          }
        };
        let closeControl: () => Promise<void>;
        try {
          closeControl = await serveHandoff(store.home, currentId, async () => {
            if (busy || router.hasPendingInput)
              throw new UserError('This terminal is editing or handling a session command.');
            intent = { kind: 'handoff' };
            await exitNative();
          });
        } catch (error) {
          terminal.stop();
          await terminal.exited;
          throw error;
        }
        const stop = (): void => terminal.stop();
        process.once('SIGTERM', stop);
        input.setRawMode(true);
        input.resume();
        input.on('data', onData);
        try {
          return { ...(await terminal.exited), keepActive: intent?.kind === 'mode' };
        } finally {
          modalAbort?.abort();
          if (escapeTimer) clearTimeout(escapeTimer);
          restore();
          input.removeListener('data', onData);
          output.removeListener('resize', resize);
          process.removeListener('SIGTERM', stop);
          terminal.stop();
          await closeControl();
        }
      });
      let result: number;
      try {
        result = await launcher.launch(options);
      } catch (error) {
        if (!fallback) throw error;
        output.write(
          `\n${pc.yellow(`Could not activate that session: ${messageOf(error)}. Returning to the previous session.`)}\n`,
        );
        options = fallback;
        fallback = undefined;
        continue;
      }
      if (result !== 0 && fallback && !sawNativeInput && !intent) {
        output.write(
          '\nThe requested native session could not start. Restoring the previous session settings.\n',
        );
        options = fallback;
        fallback = undefined;
        continue;
      }
      const requested = intent as Intent | undefined;
      if (!requested) return result;
      if (requested.kind === 'handoff') {
        output.write('\nSession moved to another SuperClaudeCode terminal.\n');
        return 0;
      }
      const saved = remembered.get(requested.id);
      fallback = {
        ...(remembered.get(currentId) || common),
        resume: currentId,
        cwd: undefined,
        workspace: undefined,
        continue: undefined,
        name: undefined,
        prompt: undefined,
        permissionMode: previousMode,
      };
      options = {
        ...common,
        ...(saved || {}),
        resume: requested.id,
        cwd: undefined,
        workspace: undefined,
        continue: undefined,
        name: undefined,
        prompt: undefined,
        ...(requested.kind === 'mode' ? { permissionMode: requested.mode } : {}),
      };
      if (requested.kind === 'mode')
        output.write(
          `\nReopening this conversation in native ${requested.mode} permission mode.\n`,
        );
    }
  } finally {
    input.setRawMode(originalRaw || false);
    input.pause();
    output.write('\x1b[?25h');
  }
}
