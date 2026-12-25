/** Local MCP trials default to four calls. */
import { appendFileSync, writeFileSync } from 'node:fs';

// eslint-disable-next-line import-x/no-unresolved -- SDK wildcard export
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { createMcpHttpDispatcher, type KernelMcpTool } from '../../src/modules/shared/index.js';
import { createKernelMcpServer } from '../../src/modules/shared/shell/mcp/server.js';

export const serveTrial = async (
  tools: readonly KernelMcpTool[],
  describe: (result: unknown, args: unknown, name: string, overBudget: boolean) => unknown,
  limit: 2 | 4 = 4
): Promise<void> => {
  const dispatcher = createMcpHttpDispatcher(() => createKernelMcpServer(tools));
  const transport = new StdioServerTransport();
  let calls = 0;
  const handle = async (message: Parameters<NonNullable<typeof transport.onmessage>>[0]) => {
    if (!('method' in message && 'id' in message)) return;
    const call = message.method === 'tools/call';
    const response =
      call && ++calls > limit
        ? {
            jsonrpc: '2.0' as const,
            id: message.id,
            result: { isError: true, content: [{ type: 'text', text: 'Stop' }] },
          }
        : await dispatcher.dispatch(message);
    if (response === null) return;
    if (message.method === 'tools/list') writeFileSync('listed', String(tools.length));
    if (call) {
      const name = tools.find((t) => t.name === message.params?.['name'])?.name ?? 'invalid';
      const label = describe(response.result, message.params?.['arguments'], name, calls > limit);
      appendFileSync('events.jsonl', JSON.stringify([name, label]) + '\n');
    }
    await transport.send(response as Parameters<typeof transport.send>[0]);
  };
  let queue = Promise.resolve();
  transport.onmessage = (message) => {
    queue = queue
      .then(() => handle(message))
      .catch(() => {
        process.exitCode = 1;
        return transport.close();
      });
  };
  await transport.start();
};
