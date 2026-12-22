import { buildAllSourcesApp } from '../all-sources-app.js';

export interface Descriptor {
  name: string;
  title: string;
  description: string;
  annotations?: { title?: string; [key: string]: unknown };
  inputSchema: Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/naming-convention -- MCP wire field
  _meta?: { ui?: { resourceUri?: string } };
}

/** Exercise the real transport without contacting a source or reading any credentials. */
export async function readCatalog(): Promise<Descriptor[]> {
  const app = await buildAllSourcesApp(true);
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      headers: { accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    const tools = response.json<{ result?: { tools?: Descriptor[] } }>().result?.tools;
    if (response.statusCode !== 200 || tools === undefined || tools.length === 0)
      throw new Error('Empty MCP catalog');
    return tools;
  } finally {
    await app.close();
  }
}
