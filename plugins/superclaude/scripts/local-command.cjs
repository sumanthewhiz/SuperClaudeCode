const path = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
  const entry = process.env.SUPERCLAUDE_ENTRY;
  if (!entry) throw new Error('Start this conversation with scc.');
  const moduleUrl = pathToFileURL(path.join(path.dirname(entry), 'local-commands.js')).href;
  const { runLocalCommand } = await import(moduleUrl);
  await runLocalCommand(process.argv[2], process.argv[3] || '');
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
