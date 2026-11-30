import { appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const id = value('--session-id') || value('--resume');
const mode = value('--permission-mode') || 'inherit';
const log = (entry) => {
  if (process.env.SCC_TERMINAL_TRACE)
    appendFileSync(process.env.SCC_TERMINAL_TRACE, `${JSON.stringify(entry)}\n`);
};
if (args.includes('--version')) {
  console.log('2.1.91 (terminal fixture)');
} else if (args[0] === 'auth') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'fixture' }));
} else {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('A real pseudoconsole is required.');
  process.stdin.setRawMode(true);
  const ready = () => process.stdout.write(`\r\nENGINE_READY ${id} ${mode}\r\n> `);
  log({ event: 'start', id, mode, args });
  ready();
  let line = '';
  let interrupted = 0;
  process.stdin.on('data', (data) => {
    for (const byte of data) {
      if (byte === 3) {
        if (Date.now() - interrupted < 1500) process.exit(130);
        interrupted = Date.now();
        line = '';
      } else if (byte === 21) line = '';
      else if (byte === 12) ready();
      else if (byte === 8 || byte === 127) line = line.slice(0, -1);
      else if (byte === 13) {
        if (line === '/exit' || line === '/quit') process.exit(0);
        if (line) log({ event: 'prompt', text: line, id });
        process.stdout.write(`\r\nECHO ${line}\r\n> `);
        line = '';
      } else if (byte >= 32 && byte < 127) line += String.fromCharCode(byte);
    }
  });
}
