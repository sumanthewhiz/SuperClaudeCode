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
import { readEngineUpdate, startEngineUpdate } from './engine-update.js';
import { requireLocalCommands } from './process.js';
import { setTimeout as delay } from 'node:timers/promises';
import { listenTerminalKeys } from './terminal-keys.js';
import type { SessionConfiguration } from './schema.js';

type Intent =
  | { kind: 'resume'; id: string }
  | { kind: 'mode'; id: string; mode: 'auto' | 'default' }
  | { kind: 'restart'; id: string; enginePath?: string }
  | { kind: 'handoff' };

export async function runWorkspaceConsole(
  store: ConfigStore,
  sessions: SessionStore,
  initial: LaunchOptions,
): Promise<number> {
  const input = process.stdin;
  const output = process.stdout;
  const originalRaw = input.isRaw;
  let options = { ...initial };
  let fallback: LaunchOptions | undefined;
  let fallbackConfiguration: SessionConfiguration | undefined;
  let enginePath = initial.enginePath;
  const restoreFallback = async (): Promise<void> => {
    if (fallbackConfiguration && fallback?.resume)
      await sessions.saveConfiguration(fallback.resume, fallbackConfiguration);
    options = fallback!;
    fallback = undefined;
    fallbackConfiguration = undefined;
  };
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
        await requireLocalCommands(target, cwd);
        currentId = env.SUPERCLAUDE_SESSION_ID;
        previousMode =
          (
            JSON.parse(env.SUPERCLAUDE_CONTEXT || '{}') as {
              permissionMode?: LaunchOptions['permissionMode'];
            }
          ).permissionMode || 'inherit';
        enginePath = target.source;
        const terminal = new NativeTerminal(
          target,
          args,
          cwd,
          { ...env, SUPERCLAUDE_TERMINAL_CONTROLLER: '1' },
          output.columns || 100,
          output.rows || 30,
        );
        const router = new InputRouter(false);
        let modal = false;
        let preview = false;
        let busy = false;
        let stopping = false;
        let disposed = false;
        let ownAlternateScreen = false;
        let savedCursorVisible = true;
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
          output.write('\x1b[?2026l');
          if (ownAlternateScreen) output.write('\x1b[?1049l');
          output.write(savedCursorVisible ? '\x1b[?25h' : '\x1b[?25l');
          modal = false;
          ownAlternateScreen = false;
          preview = false;
          for (const data of queued) output.write(data);
          queued = [];
          queuedBytes = 0;
          terminal.child.stdout.resume();
          if (resetInput) router.reset();
          if (!stopping && !disposed) terminal.write('\x0c');
        };
        const openModal = (): void => {
          if (modal) return;
          savedCursorVisible = terminal.cursorVisible;
          ownAlternateScreen = !terminal.alternateScreen;
          output.write('\x1b[?2026l');
          if (ownAlternateScreen) output.write('\x1b[?1049h');
          output.write('\x1b[?25l\x1b[2J\x1b[H');
          modal = true;
        };
        const handle = async (
          command: ConsoleCommand | { kind: 'auto' | 'restart' } | { kind: 'resume'; id: string },
          signal?: AbortSignal,
          currentMode = previousMode,
        ): Promise<string | void> => {
          if (busy || stopping)
            throw new UserError('The terminal is already handling a session command.');
          busy = true;
          input.removeListener('data', onData);
          if (escapeTimer) clearTimeout(escapeTimer);
          modalAbort = new AbortController();
          const cancel = (): void => modalAbort?.abort();
          signal?.addEventListener('abort', cancel, { once: true });
          if (signal?.aborted) cancel();
          const needsPicker =
            (command.kind === 'resume' && !('id' in command)) ||
            command.kind === 'help' ||
            (command.kind === 'auto' && !('enabled' in command));
          if (needsPicker) {
            openModal();
            preview = false;
          }
          try {
            if (command.kind === 'restart') {
              const update = await readEngineUpdate(store.home);
              if (update?.status === 'running' || update?.status === 'failed')
                throw new UserError(
                  'The Claude update is not ready. This conversation is unchanged.',
                );
              intent = { kind: 'restart', id: currentId, enginePath: update?.executable };
            } else if (command.kind === 'resume') {
              const id =
                'id' in command
                  ? command.id
                  : await pickSession(sessions, currentId, modalAbort.signal, undefined, cwd);
              if (id && id !== currentId) {
                const selected = await sessions.find(id);
                if (selected.status === 'running') {
                  output.write(
                    '\x1b[2J\x1b[HActivating session from another terminal... (Esc cancels waiting)\n',
                  );
                  const stopKeys = listenTerminalKeys(input, (key) => {
                    if (key === 'escape') modalAbort?.abort();
                  });
                  try {
                    await requestHandoff(store.home, id);
                    await waitInactive(sessions, id, modalAbort.signal);
                  } finally {
                    stopKeys();
                  }
                }
                intent = { kind: 'resume', id };
              }
            } else if (command.kind === 'auto') {
              const { select } = await import('@inquirer/prompts');
              const enabled =
                'enabled' in command
                  ? command.enabled
                  : await select(
                      {
                        message: 'Native auto permission mode',
                        choices: [
                          { name: 'On - native auto mode', value: true },
                          { name: 'Off - native default permission mode', value: false },
                        ],
                        default: currentMode === 'auto',
                      },
                      { signal: modalAbort.signal },
                    );
              const mode = enabled ? 'auto' : 'default';
              if (mode === currentMode) {
                restore();
                return `Native auto mode is already ${enabled ? 'on' : 'off'}; no restart needed.`;
              }
              intent = { kind: 'mode', id: currentId, mode };
            } else {
              output.write(
                'SuperClaudeCode commands\n\n/scc resume       Scroll and switch sessions; x deletes inactive entries\n/scc auto on      Use native auto permission mode\n/scc auto off     Return to native default permission mode\n\nPress any key to return.',
              );
              await new Promise<void>((resolve) => {
                const stopKeys = listenTerminalKeys(input, () => {
                  stopKeys();
                  resolve();
                });
              });
            }
            restore();
            if (intent && intent.kind !== 'handoff') {
              await exitNative();
            }
          } catch (error) {
            restore();
            intent = undefined;
            if (modalAbort.signal.aborted) return;
            output.write(`\n${pc.yellow(messageOf(error))}\n`);
            terminal.write('\x0c');
            throw error;
          } finally {
            busy = false;
            signal?.removeEventListener('abort', cancel);
            modalAbort = undefined;
            if (!stopping && !disposed) input.on('data', onData);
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
                openModal();
                preview = true;
                output.write(
                  `\x1b[2J\x1b[HSuperClaudeCode command\n\n> ${event.text}\n\nresume | auto on | auto off\nEsc cancels`,
                );
                output.write(`\x1b[3;${3 + (event.cursor ?? event.text.length)}H`);
              } else if (preview) restore(false);
            } else
              void handle(event.command).catch((error) => output.write(`\n${messageOf(error)}\n`));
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
          closeControl = await serveHandoff(
            store.home,
            currentId,
            async () => {
              if (busy || router.hasPendingInput)
                throw new UserError('This terminal is editing or handling a session command.');
              intent = { kind: 'handoff' };
              await exitNative();
            },
            async (command, signal) => {
              if (command.action === 'update') {
                await startEngineUpdate(store, command.currentVersion);
                return;
              }
              return handle(
                command.action === 'resume'
                  ? { kind: 'resume', ...(command.targetId ? { id: command.targetId } : {}) }
                  : command.action === 'restart'
                    ? { kind: 'restart' }
                    : command.mode
                      ? { kind: 'auto', enabled: command.mode === 'on' }
                      : { kind: 'auto' },
                signal,
                command.currentMode || previousMode,
              );
            },
          );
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
          return {
            ...(await terminal.exited),
            keepActive: intent?.kind === 'mode' || intent?.kind === 'restart',
          };
        } finally {
          disposed = true;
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
        await restoreFallback();
        continue;
      }
      if (result !== 0 && fallback && !sawNativeInput && !intent) {
        output.write(
          '\nThe requested native session could not start. Restoring the previous session settings.\n',
        );
        await restoreFallback();
        continue;
      }
      const requested = intent as Intent | undefined;
      if (!requested) return result;
      if (requested.kind === 'handoff') {
        output.write('\nSession moved to another SuperClaudeCode terminal.\n');
        return 0;
      }
      fallbackConfiguration = await sessions.configuration(currentId);
      fallback = {
        resume: currentId,
        enginePath,
        ...(!fallbackConfiguration ? { permissionMode: previousMode } : {}),
      };
      options = {
        resume: requested.id,
        enginePath,
        ...(requested.kind === 'mode' ? { permissionMode: requested.mode } : {}),
        ...(requested.kind === 'restart' && requested.enginePath
          ? { enginePath: requested.enginePath }
          : {}),
        ...(requested.kind === 'restart' ? { restartNotice: true } : {}),
      };
      if (requested.kind === 'mode')
        output.write(
          `\nReopening this conversation in native ${requested.mode} permission mode.\n`,
        );
      else if (requested.kind === 'restart')
        output.write('\nRestarting Claude Code and resuming this conversation.\n');
    }
  } finally {
    input.setRawMode(originalRaw || false);
    input.pause();
    output.write('\x1b[?25h');
  }
}
