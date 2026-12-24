/** Real dispatcher over two tiny synthetic years. The model can call one read-only tool. */
import { appendFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';

// eslint-disable-next-line import-x/no-unresolved -- SDK wildcard export
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { err, ok } from 'neverthrow';

import { countLegalActsInput } from '../../src/modules/legal/shell/mcp/io.js';
import { makeLegalMcpTools, type LegalMcpDeps } from '../../src/modules/legal/shell/mcp/tools.js';
import {
  createMcpHttpDispatcher,
  invalidInput,
  type FilterInput,
} from '../../src/modules/shared/index.js';
import { createKernelMcpServer } from '../../src/modules/shared/shell/mcp/server.js';

const [, , name, mode, period, oldHelp] = process.argv;
const year = Number(period);
const count = name === 'count_legal_acts';
if (
  ![2016, 2021, 2023].includes(year) ||
  (!count && name !== 'search_legal_acts') ||
  (mode !== 'strip' && mode !== 'strict')
) {
  throw new Error('Unknown trial');
}
const scoped = (filter: FilterInput) =>
  same(filter, { year: { eq: year } }) ||
  same(filter, { yearFrom: { gte: year }, yearTo: { lte: year } });
// Calls run serially. A fixture miss is independent of the public error envelope.
let fixtureMisses = 0;
const miss = () => {
  fixtureMisses++;
  writeFileSync('input-unmodeled', '');
  return err(invalidInput('No matching fixture'));
};
const acts = {
  countActsBy: (group: string, filter: FilterInput) => {
    if (group !== 'act_type' || (!scoped(filter) && !same(filter, {})))
      return Promise.resolve(miss());
    return Promise.resolve(
      ok([
        { key: 'lege', count: scoped(filter) ? 17 : 30, label: null },
        { key: 'decret', count: scoped(filter) ? 6 : 14, label: null },
      ])
    );
  },
  versionProvenanceForActs: () => Promise.resolve(ok(new Map())),
};
const retrieval = {
  searchSections: () => Promise.resolve(ok([])),
  searchDocs: (_vector: unknown, { q, filter }: { q: string; filter: FilterInput }) => {
    if (q !== 'burse' || (!scoped(filter) && !same(filter, {}))) return Promise.resolve(miss());
    const [actNumber, actYear] = scoped(filter) ? [73, 2021] : [42, 2020];
    const act = {
      actId: String(781000 + actNumber),
      actType: 'lege',
      actNumber: String(actNumber),
      actYear,
      displayCitation: `Legea nr. ${String(actNumber)}/${String(actYear)}`,
      status: 'in-vigoare',
    };
    return Promise.resolve(ok([{ act, summary: null, score: 1 }]));
  },
};
const definitions = makeLegalMcpTools({
  acts,
  searchDeps: { acts, retrieval },
  clientBaseUrl: 'https://example.test',
} as unknown as LegalMcpDeps);
const definition = definitions.find((t) => t.name === name);
if (definition === undefined) throw new Error('Missing legal tool');
const tool = { ...definition, strictInput: mode === 'strict' };
if (count && oldHelp !== undefined) {
  tool.inputShape = {
    ...tool.inputShape,
    filter: countLegalActsInput.filter.describe(oldHelp),
  };
}
const dispatcher = createMcpHttpDispatcher(() => createKernelMcpServer([tool]));
const transport = new StdioServerTransport();
let calls = 0;
const handle = async (message: Parameters<NonNullable<typeof transport.onmessage>>[0]) => {
  if (!('method' in message && 'id' in message)) return;
  const call = message.method === 'tools/call';
  const args = message.params?.['arguments'];
  const extra =
    call &&
    typeof args === 'object' &&
    args !== null &&
    Object.keys(args).some((key) => !Object.hasOwn(tool.inputShape, key));
  if (extra) writeFileSync('input-extra', '');
  const missesBefore = fixtureMisses;
  const response =
    call && ++calls > 4
      ? {
          jsonrpc: '2.0' as const,
          id: message.id,
          result: { isError: true, content: [{ type: 'text', text: 'Stop' }] },
        }
      : await dispatcher.dispatch(message);
  if (response === null) return;
  if (message.method === 'tools/list') writeFileSync('listed', '1');
  if (call) {
    const data = (
      response.result as
        | {
            structuredContent?: {
              ok: boolean;
              query?: { filter: FilterInput };
              items?: unknown[];
            };
          }
        | undefined
    )?.structuredContent;
    if (
      fixtureMisses === missesBefore &&
      (response.result as { isError?: boolean } | undefined)?.isError === true &&
      data === undefined &&
      calls <= 4
    ) {
      writeFileSync('input-validation', '');
    }
    let label = null;
    if (data?.ok === true) {
      if (
        data.query !== undefined &&
        scoped(data.query.filter) &&
        data.items?.length === (count ? 2 : 1)
      )
        label = 'target';
      else label = extra ? 'dropped' : 'other';
    }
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
