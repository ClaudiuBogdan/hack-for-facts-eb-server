/** Real dispatcher over synthetic records. The model can call one read-only tool. */
import { appendFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';

// eslint-disable-next-line import-x/no-unresolved -- SDK wildcard export
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { err, ok } from 'neverthrow';

import { toEngineFilter } from '../../src/modules/legal/core/legal-engine-filter.js';
import { countLegalActsInput } from '../../src/modules/legal/shell/mcp/io.js';
import { makeLegalMcpTools, type LegalMcpDeps } from '../../src/modules/legal/shell/mcp/tools.js';
import {
  createMcpHttpDispatcher,
  invalidInput,
  type FilterInput,
} from '../../src/modules/shared/index.js';
import { createKernelMcpServer } from '../../src/modules/shared/shell/mcp/server.js';

const [, , name, mode, period, option] = process.argv;
const year = Number(period);
const count = name === 'count_legal_acts';
const summaryTrial = !count && (mode === 'previous' || mode === 'shown');
if (
  ![2016, 2021, 2023].includes(year) ||
  (!count && name !== 'search_legal_acts') ||
  (mode !== 'strip' && mode !== 'strict' && !summaryTrial)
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
// Both engine controls return the same single hit. Only the count guarantee differs.
const measured = !count && (option === 'lower' || option === 'exact');
const match = {
  actId: '781091',
  canonicalDocumentId: 'd91',
  actType: 'lege',
  actNumber: '91',
  actYear: 2022,
  displayCitation: 'Legea nr. 91/2022',
  status: 'in-vigoare',
};
const engine = {
  canServeActs: () => true,
  canServeSections: () => false,
  searchActsBm25: (q: string, filter: unknown) =>
    Promise.resolve(
      q === 'transport' && same(filter, toEngineFilter({}, false).filter)
        ? ok({
            hits: [
              {
                documentId: match.canonicalDocumentId,
                actId: match.actId,
                sectionKey: null,
                snippet: null,
              },
            ],
            total: 1,
            totalExhaustive: option === 'exact',
            asOf: '2026-01-03T00:00:00Z',
          })
        : miss()
    ),
};
const acts = {
  findActsByIds: () => Promise.resolve(ok([match])),
  summariesForDocuments: () => Promise.resolve(ok(new Map())),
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
const term = option === 'page' ? 'biblioteci' : option === 'fresh' ? 'manuale' : 'burse';
const retrieval = {
  searchSections: () => Promise.resolve(ok([])),
  searchDocs: (_vector: unknown, { q, filter }: { q: string; filter: FilterInput }) => {
    if (q !== term || (!scoped(filter) && !same(filter, {}))) return Promise.resolve(miss());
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
  searchDeps: { acts, retrieval, ...(measured && { engine }) },
  clientBaseUrl: 'https://example.test',
} as unknown as LegalMcpDeps);
const definition = definitions.find((t) => t.name === name);
if (definition === undefined) throw new Error('Missing legal tool');
const tool = { ...definition };
if (mode === 'strict' || mode === 'strip') tool.strictInput = mode === 'strict';
// Replay only the experimental summary. All fields and caveats come from the handler.
if (!count && mode === 'shown') {
  tool.handler = async (args) => {
    const result = await definition.handler(args);
    if (!result.ok) return result;
    const { acts, sections, caveats, actsTotal, sectionsTotal, totalsExhaustive } = result.item as {
      acts: unknown[];
      sections: unknown[];
      caveats: string[];
      actsTotal: number | null;
      sectionsTotal: number | null;
      totalsExhaustive: boolean;
    };
    if (sectionsTotal !== null || (!measured && actsTotal !== null)) {
      throw new Error('Unexpected counts for summary fixture');
    }
    const q = String(args['q']);
    let summary: string;
    if (option === 'pilot') {
      summary = `Afișate pentru „${q}”: acte ${String(acts.length)} (total necunoscut), secțiuni ${String(sections.length)} (total necunoscut).`;
    } else if (option === 'page') {
      const shown = acts.length + sections.length > 0;
      summary =
        (shown ? `Results for “${q}” may be incomplete.` : `No results returned for “${q}”.`) +
        ' The total number of matches is unknown.';
    } else {
      const total =
        actsTotal === null ? 'unknown' : (totalsExhaustive ? '' : 'at least ') + String(actsTotal);
      summary = `Shown for “${q}”: acts ${String(acts.length)} (total ${total}), sections ${String(sections.length)} (total unknown).`;
    }
    return { ...result, summary: summary + (caveats.length > 0 ? ` ${caveats.join(' ')}` : '') };
  };
}
if (count && option !== undefined) {
  tool.inputShape = {
    ...tool.inputShape,
    filter: countLegalActsInput.filter.describe(option),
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
        (measured ? same(data.query.filter, {}) : scoped(data.query.filter)) &&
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
