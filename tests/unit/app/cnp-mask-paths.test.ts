/**
 * The CNP mask on the paths the response hook never sees as JSON text it could safely rewrite
 * (owner decision of 30 Nov 2026): MCP tool output (JSON nested in a JSON string; also what the
 * agent's in-process tools return) and the hijacked CSV exports. Synthetic codes only.
 */

import { describe, expect, it } from 'vitest';

import { cnpSafeLogPath } from '@/app/cnp-mask.js';
import { CNP_PLACEHOLDER, inputHoldsCnp } from '@/common/privacy/cnp.js';
import { writeToResponseStream } from '@/modules/campaign-admin/shell/rest/csv.js';
import { createMcpHttpDispatcher } from '@/modules/shared/shell/mcp/http-dispatch.js';
import { createKernelMcpServer, withCnpMaskedOutput } from '@/modules/shared/shell/mcp/server.js';

import type { KernelMcpTool } from '@/modules/shared/shell/mcp/types.js';
import type { ServerResponse } from 'node:http';

/** Parses a body this test built or received (trusted test data). */
const parse = (text: string): unknown =>
  // eslint-disable-next-line no-restricted-syntax -- the test parses a body it just produced
  JSON.parse(text);

const A = '1800101401237';

const tool: KernelMcpTool = {
  name: 'get_test_item',
  description: 'test',
  inputShape: {},
  handler: () =>
    Promise.resolve({
      ok: true,
      kind: 'item',
      item: { text: `CNP ${A}`, code: Number(A), nested: [{ note: `x${A}` }] },
      summary: `one item, ${A}`,
    }),
};

describe('MCP tool output', () => {
  it('is masked at value level: structuredContent and the text JSON agree and parse', async () => {
    const dispatcher = createMcpHttpDispatcher(() => createKernelMcpServer([tool]));
    const res = (await dispatcher.dispatch({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_test_item', arguments: {} },
    })) as { result: { content: { text: string }[]; structuredContent: unknown } };
    await dispatcher.close();
    const text = parse(res.result.content[0]?.text ?? 'null');
    expect(text).toEqual(res.result.structuredContent);
    expect(inputHoldsCnp(text)).toBe(false);
    expect(text).toMatchObject({
      item: {
        text: `CNP ${CNP_PLACEHOLDER}`,
        code: CNP_PLACEHOLDER,
        nested: [{ note: `x${CNP_PLACEHOLDER}` }],
      },
      summary: `one item, ${CNP_PLACEHOLDER}`,
    });
  });

  it('withCnpMaskedOutput masks an in-process call (the agent path)', async () => {
    const out = await withCnpMaskedOutput(tool).handler({});
    expect(inputHoldsCnp(out)).toBe(false);
  });

  it('withCnpMaskedOutput refuses arguments holding a CNP, before the tool runs', async () => {
    let called = false;
    const spy: KernelMcpTool = {
      ...tool,
      handler: (args) => {
        called = true;
        return tool.handler(args);
      },
    };
    const out = await withCnpMaskedOutput(spy).handler({ filter: { cui: { eq: Number(A) } } });
    expect(called).toBe(false);
    expect(out).toMatchObject({ ok: false, errorCode: 'BAD_USER_INPUT' });
  });

  it('withCnpMaskedOutput runs the purchase tool for a purchase id, and no other tool', async () => {
    // A made-up id: 64 hex characters around a synthetic code.
    const id = `ab${A}cd`.padEnd(64, 'f');
    const purchase = withCnpMaskedOutput({ ...tool, name: 'get_procurement_da_purchase' });
    expect(await purchase.handler({ purchaseId: id })).toMatchObject({ ok: true });
    expect(await purchase.handler({ purchaseId: id, note: A })).toMatchObject({ ok: false });
    expect(await withCnpMaskedOutput(tool).handler({ purchaseId: id })).toMatchObject({
      ok: false,
      errorCode: 'BAD_USER_INPUT',
    });
  });
});

describe('a tool whose output serializes differently from its value', () => {
  it('masks what JSON.stringify writes (toJSON with its key): text and structuredContent agree', async () => {
    const keyed: KernelMcpTool = {
      ...tool,
      handler: () =>
        Promise.resolve({
          ok: true,
          kind: 'item',
          item: { toJSON: (key: string) => (key === 'item' ? { code: Number(A) } : null) },
        }),
    };
    const dispatcher = createMcpHttpDispatcher(() => createKernelMcpServer([keyed]));
    const res = (await dispatcher.dispatch({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'get_test_item', arguments: {} },
    })) as { result: { content: { text: string }[]; structuredContent: unknown } };
    await dispatcher.close();
    const text = parse(res.result.content[0]?.text ?? 'null');
    expect(text).toEqual(res.result.structuredContent);
    expect(text).toMatchObject({ item: { code: CNP_PLACEHOLDER } });
  });
});

describe('the legacy log path', () => {
  it('is decoded, stripped of its query and masked with no hash exception', () => {
    expect(cnpSafeLogPath(`/x/%31${A.slice(1)}?q=${A}`)).toBe(`/x/${CNP_PLACEHOLDER}`);
    expect(cnpSafeLogPath(`/x/face${A}`)).toBe(`/x/face${CNP_PLACEHOLDER}`);
  });
});

describe('hijacked CSV exports', () => {
  it('mask each written chunk, keeping the row quoting', async () => {
    const written: string[] = [];
    const response = {
      write: (chunk: string) => (written.push(chunk), true),
    } as unknown as ServerResponse;
    await writeToResponseStream(response, `"Ion, ${A}",${A}\n`);
    expect(written).toEqual([`"Ion, ${CNP_PLACEHOLDER}",${CNP_PLACEHOLDER}\n`]);
  });
});
