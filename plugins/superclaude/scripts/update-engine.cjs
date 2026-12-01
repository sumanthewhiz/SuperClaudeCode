const path = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
  const entry = process.env.SUPERCLAUDE_ENTRY;
  if (!entry) throw new Error('The update worker requires the SuperClaudeCode entry point.');
  const base = path.dirname(entry);
  const { ConfigStore } = await import(pathToFileURL(path.join(base, 'storage.js')).href);
  const { runEngineUpdate } = await import(pathToFileURL(path.join(base, 'engine-update.js')).href);
  await runEngineUpdate(new ConfigStore(process.argv[2]), process.argv[3]);
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
