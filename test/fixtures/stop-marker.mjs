import { appendFileSync } from 'node:fs';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
});
process.stdin.on('end', () => {
  const data = JSON.parse(input);
  appendFileSync(
    process.env.SCC_TERMINAL_MARKER,
    `${JSON.stringify({
      sessionId: data.session_id,
      event: data.hook_event_name,
      mode: data.permission_mode,
    })}\n`,
  );
});
