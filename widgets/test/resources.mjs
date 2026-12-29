/** Use the actual composed app to verify the tool-to-asset binding, including both host aliases. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildAllSourcesApp } from '../../tests/fixtures/all-sources-app.ts';

export async function readWidgets() {
  const app = await buildAllSourcesApp(true);
  try {
    async function rpc(method, params = {}) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/mcp',
        headers: { accept: 'application/json, text/event-stream' },
        payload: { jsonrpc: '2.0', id: 1, method, params },
      });
      assert.equal(response.statusCode, 200);
      const payload = response.json();
      assert(!payload.error, method);
      return payload.result;
    }
    const { tools } = await rpc('tools/list');
    const { resources } = await rpc('resources/list');
    const cards = {};
    for (const tool of tools) {
      const uri = tool._meta?.ui?.resourceUri;
      if (!uri) continue;
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool._meta['openai/outputTemplate'], uri);
      assert.equal(tool._meta['ui/resourceUri'], uri);
      assert.equal(resources.filter((r) => r.uri === uri).length, 1);
      const { contents } = await rpc('resources/read', { uri });
      assert.equal(contents.length, 1);
      const [page] = contents;
      assert.equal(page.uri, uri);
      assert.equal(page.mimeType, 'text/html;profile=mcp-app');
      assert.deepEqual(page._meta.ui.csp, { connectDomains: [], resourceDomains: [] });
      const digest = createHash('sha256').update(page.text).digest('hex').slice(0, 12);
      assert(uri.endsWith('.' + digest + '.html'));
      cards[tool.name] = { html: page.text, uri };
    }
    assert.equal(Object.keys(cards).length, 9);
    return cards;
  } finally {
    await app.close();
  }
}
