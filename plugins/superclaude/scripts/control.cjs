const path = require('node:path');
const { pathToFileURL } = require('node:url');

const entry = process.env.SUPERCLAUDE_ENTRY;
if (!entry || !path.isAbsolute(entry)) {
  process.stderr.write('Start this integration through the SuperClaudeCode CLI.\n');
  process.exitCode = 1;
} else {
  import(pathToFileURL(path.join(path.dirname(entry), 'bridge.js')).href)
    .then(({ startBridge }) => startBridge())
    .catch((error) => {
      process.stderr.write(`SuperClaudeCode control service: ${error.message}\n`);
      process.exitCode = 1;
    });
}
