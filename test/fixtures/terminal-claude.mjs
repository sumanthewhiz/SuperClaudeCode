import { appendFileSync } from 'node:fs';
import { requestSessionControl } from '../../dist/handoff.js';
import { activeNativeSessions, writeNativeSession } from './native-session.mjs';

const args = process.argv.slice(2);
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const id = value('--session-id') || value('--resume');
const mode = value('--permission-mode') || 'inherit';
const log = (entry) => {
  if (process.env.SCC_TERMINAL_TRACE)
    appendFileSync(process.env.SCC_TERMINAL_TRACE, `${JSON.stringify(entry)}\n`);
};
if (args[0] === 'agents' && args.includes('--json')) {
  console.log(JSON.stringify(await activeNativeSessions()));
} else if (args.includes('--version')) {
  console.log('2.1.333 (terminal fixture)');
} else if (args[0] === 'auth') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'fixture' }));
} else {
  await writeNativeSession(args, true);
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('A real pseudoconsole is required.');
  process.stdin.setRawMode(true);
  const ready = () => process.stdout.write(`\r\nENGINE_READY ${id} ${mode}\r\n> `);
  log({ event: 'start', id, mode, args });
  ready();
  let line = '';
  let interrupted = 0;
  const submit = async (text) => {
    const match = /^\/scc:(resume|auto|restart)(?:\s+(on|off))?$/.exec(text.trim());
    if (match) {
      log({ event: 'command', text, id });
      await requestSessionControl(process.env.SUPERCLAUDE_HOME, id, {
        action: match[1],
        ...(match[2] ? { mode: match[2] } : {}),
      });
      ready();
      return;
    }
    if (text) log({ event: 'prompt', text, id });
    process.stdout.write(`\r\nECHO ${text}\r\n> `);
  };
  process.stdin.on('data', (data) => {
    for (const byte of data) {
      if (byte === 3) {
        if (Date.now() - interrupted < 1500) process.exit(130);
        interrupted = Date.now();
        line = '';
      } else if (byte === 21) line = '';
      else if (byte === 12) ready();
      else if (byte === 9) {
        if (line.startsWith('/scc:r')) line = '/scc:resume';
        else if (line.startsWith('/scc:a')) line = '/scc:auto ';
      } else if (byte === 8 || byte === 127) line = line.slice(0, -1);
      else if (byte === 13) {
        if (line === '/exit' || line === '/quit') process.exit(0);
        void submit(line).catch(() => {});
        line = '';
      } else if (byte >= 32 && byte < 127) line += String.fromCharCode(byte);
    }
  });
}
