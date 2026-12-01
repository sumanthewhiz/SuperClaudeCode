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

export function register(on) {
  on('command.run', async ($, event, next) => {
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
      if (
        ['scc:resume', 'scc:auto', 'scc:restart'].includes(event.command) &&
        (await $.session.surfaces()).includes('terminal')
      ) {
        // Finish the local command before its controller closes the native process.
        $.clock.after(0, async () => {
          try {
            const result = await $.process.run([node, script, event.command.slice(4), event.args], {
              timeoutMs: 300000,
            });
            if (result.exitCode !== 0) $.ui.toast((result.stderr || result.stdout).trim());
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
      const result = await $.process.run([node, script, event.command.slice(4), event.args], {
        timeoutMs: 300000,
      });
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
