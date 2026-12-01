import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { once } from 'node:events';
import { activeNativeSessions, writeNativeSession } from './native-session.mjs';

const args = process.argv.slice(2);
const value = (flag) => {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
};
if (args[0] === 'agents' && args.includes('--json')) {
  console.log(JSON.stringify(await activeNativeSessions()));
} else if (args.includes('--fixture-ready')) {
  process.stdout.write('ready\n');
} else if (args.includes('--fixture-throughput')) {
  const chunk = Buffer.alloc(64 * 1024, 'x');
  for (let index = 0; index < 64; index++) {
    if (!process.stdout.write(chunk)) await once(process.stdout, 'drain');
  }
} else if (args.includes('--version')) {
  console.log(`${process.env.SCC_FIXTURE_VERSION || '2.1.333'} (test fixture)`);
} else if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'fixture' }));
} else if (args.includes('--fixture-stream')) {
  process.stdout.write('first chunk\n');
  await sleep(350);
  process.stdout.write('second chunk\n');
} else {
  await writeNativeSession(args);
  if (value('--fixture-sleep')) await sleep(Number(value('--fixture-sleep')));
  let stdin = '';
  if (!process.stdin.isTTY) {
    for await (const chunk of process.stdin) stdin += chunk;
  }
  const mcpPath = value('--mcp-config');
  const mcp = mcpPath ? JSON.parse(await readFile(mcpPath, 'utf8')) : null;
  const plugins = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--plugin-dir') {
      plugins.push(
        JSON.parse(
          await readFile(path.join(args[index + 1], '.claude-plugin', 'plugin.json'), 'utf8'),
        ).name,
      );
    }
  }
  console.log(
    JSON.stringify({
      cwd: process.cwd(),
      args,
      stdin,
      mcp,
      plugins,
      ...(value('--output-format') === 'json' ? { is_error: false, result: args.at(-1) } : {}),
      inherited: process.env.SUPERCLAUDE_TEST_VALUE || null,
    }),
  );
  process.exitCode = Number(value('--fixture-exit') || 0);
}
