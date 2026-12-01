const localCommands = [
  'scc:resume',
  'scc:auto',
  'scc:help',
  'scc:status',
  'scc:workspaces',
  'scc:profiles',
  'scc:sessions',
  'scc:tools',
  'scc:agents',
  'scc:jobs',
  'scc:configure',
  'scc:update',
  'scc:restart',
];

let updateTimer;
let watchedUpdate;
let announcedUpdate;
let checkingUpdate = false;
let sessionEffort;
let lastCaptured;
let confirmedRestart;
const effortLevels = ['low', 'medium', 'high', 'xhigh', 'max'];

async function captureConfiguration($) {
  const id = await $.env.get('SUPERCLAUDE_SESSION_ID');
  const runId = await $.env.get('SUPERCLAUDE_RUN_ID');
  if (!id || !runId || id !== (await $.session.id())) return;
  const node = await $.env.get('SUPERCLAUDE_NODE');
  const script = await $.env.get('SUPERCLAUDE_COMMAND_SCRIPT');
  if (!node || !script) return;
  const mode = (await $.state.get({ plugin: 'engine', key: 'mode' })).value;
  const rules = (await $.state.get({ plugin: 'engine', key: 'rules' })).value;
  const state = { model: await $.session.model() };
  if (['default', 'plan', 'acceptEdits', 'dontAsk', 'auto'].includes(mode))
    state.permissionMode = mode;
  if (effortLevels.includes(sessionEffort)) state.effort = sessionEffort;
  if (rules) {
    const sources = ['session', 'command'];
    const permissions = { allow: [], deny: [], ask: [], additionalDirectories: [] };
    for (const rule of rules.rules || []) {
      if (sources.includes(rule.source) && ['allow', 'deny', 'ask'].includes(rule.behavior))
        permissions[rule.behavior].push(rule.rule);
    }
    for (const directory of rules.directories || [])
      if (sources.includes(directory.source))
        permissions.additionalDirectories.push(directory.path);
    state.permissions = permissions;
  }
  const serialized = JSON.stringify(state);
  const captureKey = `${runId}:${serialized}`;
  if (captureKey === lastCaptured) return;
  const result = await $.process.run([node, script, '_capture', serialized], { timeoutMs: 10000 });
  if (result.exitCode !== 0)
    throw new Error(result.stderr.trim() || 'The session configuration could not be saved.');
  lastCaptured = captureKey;
}

function selectedEffort(argumentsText, resultText) {
  const requested = argumentsText.trim().toLowerCase();
  if (effortLevels.includes(requested)) return requested;
  return (
    /\beffort(?: level)?(?: set)?(?: to|:)?\s+(low|medium|high|xhigh|max)\b/i
      .exec(resultText || '')?.[1]
      ?.toLowerCase() ||
    /\b(low|medium|high|xhigh|max) effort\b/i.exec(resultText || '')?.[1]?.toLowerCase()
  );
}

function newerVersion(candidate, current) {
  const left = /^(\d+)\.(\d+)\.(\d+)/.exec(candidate || '');
  const right = /^(\d+)\.(\d+)\.(\d+)/.exec(current || '');
  if (!left || !right) return false;
  for (let index = 1; index <= 3; index++) {
    if (Number(left[index]) !== Number(right[index]))
      return Number(left[index]) > Number(right[index]);
  }
  return false;
}

async function announceUpdate($, update) {
  if (announcedUpdate === update.id) return;
  announcedUpdate = update.id;
  const version = (await $.session.version()).version;
  const message =
    update.status === 'current' ||
    (update.status === 'ready' && !newerVersion(update.version, version))
      ? `Claude Code ${version} is already up to date. No update or restart is needed.`
      : update.status === 'ready'
        ? `Claude Code ${update.version} is ready. Run /scc:restart to resume this conversation with it.`
        : `Claude Code update failed: ${update.error || 'See /scc:status for details.'}`;
  $.ui.log(message);
  $.ui.toast(message);
}

async function watchUpdate($, starting = false) {
  const file = await $.env.get('SUPERCLAUDE_UPDATE_FILE');
  if (!file) return;
  let update;
  try {
    update = JSON.parse(await $.fs.read(file));
  } catch {
    return;
  }
  if (!update?.id || !['running', 'ready', 'current', 'failed'].includes(update.status)) return;
  if (update.status === 'current') return;
  if (update.status !== 'running') {
    if (
      starting &&
      (update.status === 'failed' ||
        !newerVersion(update.version, (await $.session.version()).version))
    )
      return;
    await announceUpdate($, update);
    return;
  }
  if (updateTimer && watchedUpdate === update.id) return;
  updateTimer?.cancel();
  watchedUpdate = update.id;
  updateTimer = $.clock.every(1000, async () => {
    if (checkingUpdate) return;
    checkingUpdate = true;
    try {
      const current = JSON.parse(await $.fs.read(file));
      if (current.id !== watchedUpdate) {
        updateTimer?.cancel();
        updateTimer = undefined;
        await watchUpdate($);
      } else if (['ready', 'current', 'failed'].includes(current.status)) {
        updateTimer?.cancel();
        updateTimer = undefined;
        await announceUpdate($, current);
      }
    } catch {
      // An atomic replacement can briefly race a read; the next tick retries it.
    } finally {
      checkingUpdate = false;
    }
  });
}

export function register(on) {
  on('session.load', async ($, event, next) => {
    if (
      !event.id ||
      event.messages !== undefined ||
      (await $.env.get('SUPERCLAUDE_TERMINAL_CONTROLLER')) !== '1' ||
      (await $.env.get('SUPERCLAUDE_SESSION_ID')) !== (await $.session.id()) ||
      event.id === (await $.session.id())
    )
      return next(event);
    $.clock.after(0, async () => {
      try {
        await captureConfiguration($);
        const node = await $.env.get('SUPERCLAUDE_NODE');
        const script = await $.env.get('SUPERCLAUDE_COMMAND_SCRIPT');
        const result = await $.process.run([node, script, '_resume', event.id], {
          timeoutMs: 300000,
        });
        if (result.exitCode !== 0) $.ui.toast((result.stderr || result.stdout).trim());
      } catch (error) {
        const message = String(error.message || error);
        if (!/aborted|cancelled|closed/i.test(message)) $.ui.toast(message);
      }
    });
    return { skip: 'Switching to the selected conversation through SuperClaudeCode...' };
  });
  on('session.start', async ($, event, next) => {
    const result = await next(event);
    if (event.isInteractive) {
      sessionEffort =
        (await $.env.get('CLAUDE_CODE_EFFORT_LEVEL')) ||
        (await $.env.get('SUPERCLAUDE_SESSION_EFFORT'));
      await captureConfiguration($);
      const restart = await $.env.get('SUPERCLAUDE_RESTART_SESSION_ID');
      const runId = await $.env.get('SUPERCLAUDE_RUN_ID');
      if (restart && runId && confirmedRestart !== runId && restart === (await $.session.id())) {
        confirmedRestart = runId;
        const version = (await $.session.version()).version;
        const message = `Restart complete. Restored session ${restart.slice(0, 8)} on Claude Code ${version}.`;
        $.ui.log(message);
        $.ui.toast(message);
      }
      await watchUpdate($, true);
    }
    return result;
  });
  on('session.end', async ($, event, next) => {
    await captureConfiguration($);
    return next(event);
  });
  on('command.run', async ($, event, next) => {
    if (event.command === 'effort' || event.command === 'model') {
      const result = await next(event);
      if (result.exitCode) return result;
      const effort = selectedEffort(event.command === 'effort' ? event.args : '', result.text);
      if (effort) sessionEffort = effort;
      await captureConfiguration($);
      return result;
    }
    if (!localCommands.includes(event.command)) return next(event);
    try {
      const node = await $.env.get('SUPERCLAUDE_NODE');
      const script = await $.env.get('SUPERCLAUDE_COMMAND_SCRIPT');
      if (!node || !script) {
        return {
          text: 'Start this conversation with scc to enable local SuperClaudeCode commands.',
          isTextDisplayOnly: true,
        };
      }
      let nativeMode;
      if (event.command === 'scc:auto') {
        nativeMode = (await $.state.get({ plugin: 'engine', key: 'mode' })).value;
        const mode = event.args.trim();
        if (
          (mode === 'on' && nativeMode === 'auto') ||
          (mode === 'off' && nativeMode === 'default')
        ) {
          await captureConfiguration($);
          return {
            text: `Native auto mode is already ${mode}; no restart needed.`,
            isTextDisplayOnly: true,
          };
        }
      }
      const variables = {};
      if (typeof nativeMode === 'string')
        variables.SUPERCLAUDE_CURRENT_PERMISSION_MODE = nativeMode;
      if (event.command === 'scc:update')
        variables.SUPERCLAUDE_CURRENT_VERSION = (await $.session.version()).version;
      const execution = {
        timeoutMs: 300000,
        ...(Object.keys(variables).length ? { env: variables } : {}),
      };
      if (
        ['scc:resume', 'scc:auto', 'scc:restart'].includes(event.command) &&
        (await $.session.surfaces()).includes('terminal')
      ) {
        // Finish the local command before its controller closes the native process.
        $.clock.after(0, async () => {
          try {
            await captureConfiguration($);
            const result = await $.process.run(
              [node, script, event.command.slice(4), event.args],
              execution,
            );
            if (result.exitCode !== 0) $.ui.toast((result.stderr || result.stdout).trim());
            else if (result.stdout.trim()) $.ui.toast(result.stdout.trim());
          } catch (error) {
            const message = String(error.message || error);
            if (!/aborted|cancelled|closed/i.test(message)) $.ui.toast(message);
          }
        });
        return {
          text:
            event.command === 'scc:resume'
              ? 'Opening the session picker...'
              : event.command === 'scc:restart'
                ? 'Preparing to restart this conversation...'
                : 'Preparing the native auto-mode change...',
          isTextDisplayOnly: true,
        };
      }
      const result = await $.process.run(
        [node, script, event.command.slice(4), event.args],
        execution,
      );
      if (event.command === 'scc:update' && result.exitCode === 0) await watchUpdate($);
      return {
        text: (result.stdout + result.stderr).trim(),
        isTextDisplayOnly: true,
        exitCode: result.exitCode,
      };
    } catch (error) {
      return { text: String(error.message || error), isTextDisplayOnly: true, exitCode: 1 };
    }
  });
}
