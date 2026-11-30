import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const marker = process.argv[2];
const lines = createInterface({ input: process.stdin });
const send = (id, result) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);

lines.on('line', (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  switch (request.method) {
    case 'initialize':
      send(request.id, {
        protocolVersion: request.params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'superclaude-test', version: '1.0.0' },
      });
      break;
    case 'tools/list':
      send(request.id, {
        tools: [
          {
            name: 'ping',
            description:
              'Return a fixed test message. This tool has no side effects on user files.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
      });
      break;
    case 'tools/call':
      if (request.params?.name === 'ping') {
        if (marker) appendFileSync(marker, 'ping\n');
        send(request.id, { content: [{ type: 'text', text: 'SUPERCLAUDE_MCP_OK' }] });
      } else {
        send(request.id, { content: [{ type: 'text', text: 'Unknown tool' }], isError: true });
      }
      break;
    case 'resources/list':
      send(request.id, { resources: [] });
      break;
    case 'prompts/list':
      send(request.id, { prompts: [] });
      break;
    default:
      send(request.id, {});
  }
});
