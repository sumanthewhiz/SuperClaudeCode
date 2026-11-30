const { appendFileSync, mkdirSync } = require('node:fs');
const path = require('node:path');

const allowed = new Set([
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Stop',
  'SessionEnd',
]);
let input = '';
let oversized = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (input.length + chunk.length > 512 * 1024) {
    oversized = true;
    input = '';
  } else if (!oversized) input += chunk;
});
process.stdin.on('end', () => {
  try {
    if (oversized) return;
    const data = JSON.parse(input);
    const home = process.env.SUPERCLAUDE_HOME;
    const id = process.env.SUPERCLAUDE_SESSION_ID;
    if (!home || !path.isAbsolute(home) || !id || !/^[0-9a-f-]{36}$/i.test(id)) return;
    if (data.session_id !== id || !allowed.has(data.hook_event_name)) return;
    const event = { time: new Date().toISOString(), sessionId: id, event: data.hook_event_name };
    if (typeof data.tool_name === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(data.tool_name)) {
      event.tool = data.tool_name;
    }
    const directory = path.join(home, 'events');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    appendFileSync(path.join(directory, `${id}.jsonl`), `${JSON.stringify(event)}\n`, {
      mode: 0o600,
    });
  } catch {
    // Observability must never block a turn or change a tool permission decision.
  }
});
