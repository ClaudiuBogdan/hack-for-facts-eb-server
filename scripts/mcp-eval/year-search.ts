/** Replay public cards or captured document order through the real handlers.
 * The engine fake presents the merged order as names. It cannot measure ranking.
 */
import { err, ok } from 'neverthrow';

import { serveTrial } from './serve-trial.js';
import { parseExactCitation } from '../../src/modules/legal/core/citation.js';
import { makeLegalMcpTools, type LegalMcpDeps } from '../../src/modules/legal/shell/mcp/tools.js';
import { invalidInput } from '../../src/modules/shared/index.js';
import holdout from '../../tests/fixtures/mcp-eval/amendments.json' with { type: 'json' };
import rows from '../../tests/fixtures/mcp-eval/year-search.json' with { type: 'json' };

const clientBaseUrl = 'https://transparenta.eu';
const variant = process.argv[2];
const heldOut = variant === 'amendment-holdout';
const cardsOnly = heldOut || variant === 'amendments';
const all = heldOut ? holdout : rows.flatMap((r) => [r.exact, r.first, r.thirdRo, r.thirdEn]);
type Hit = (typeof all)[number];
const matches = (key: ReturnType<typeof parseExactCitation>, hit: Hit) =>
  key?.actType === hit.actType && key.actNumber === hit.actNumber && key.actYear === hit.actYear;
const match = (key: ReturnType<typeof parseExactCitation>) =>
  rows.find(({ exact }) => matches(key, exact));
const act = ({ version: _, ...h }: Hit) => ({
  ...h,
  displayCitation:
    (h.actType === 'lege' ? 'Legea nr. ' : h.actType + ' ') + h.actNumber + '/' + String(h.actYear),
  statusEvidence: {},
});
const card = (id: string) => {
  const row = all.find((r) => r.actId === id);
  return row === undefined
    ? missing()
    : ok({
        ...act(row),
        amendedAfterPublication: row.version.amendedAfterPublication,
        summary: null,
      });
};
// serveTrial serializes calls. A miss cannot establish absence.
let gap = false;
function missing() {
  gap = true;
  return err(invalidInput('Outside the replay. No evidence of absence.'));
}
let ranked: Hit[] = [];
const acts = {
  findActById: card,
  getActCard: ({ actId }: { actId: string }) => card(actId),
  findActsByCitationNumber: (key: ReturnType<typeof parseExactCitation>) => {
    const hit = heldOut ? holdout.find((h) => matches(key, h)) : match(key)?.exact;
    return hit === undefined ? missing() : ok([act(hit)]);
  },
  findActsByAlias: missing,
  resolveActCandidates: missing,
  // Ranked responses did not supply the canonical document identifier.
  findActsByIds: (ids: string[]) =>
    ok(
      ranked
        .filter((r) => ids.includes(r.actId))
        .map((r) => ({ ...act(r), canonicalDocumentId: null }))
    ),
  summariesForActs: () => ok(new Map()),
  versionProvenanceForActs: (ids: string[]) =>
    ok(new Map(ids.map((id) => [id, all.find((r) => r.actId === id)?.version ?? null]))),
};
const page = (hits: unknown[]) =>
  ok({ hits, total: null, totalExhaustive: false, asOf: '2026-11-18T08:31:03Z' });
const v2Search = {
  engine: {
    searchActs: (_q: string, f: { year?: number }, _size: number, full: boolean) =>
      ranked.length === 0 || ranked[0]?.actYear !== f.year
        ? missing()
        : page(full ? [] : ranked.map((r, i) => ({ actId: r.actId, score: 3 - i, uses: [] }))),
    searchUnits: () => page([]),
  },
  verifier: { verifyUses: () => ok(new Map()) },
  passageActs: () => ok(new Map()),
};
const panel = makeLegalMcpTools({
  acts,
  clientBaseUrl,
  v2: true,
  searchDeps: { clientBaseUrl, acts, v2Mode: true, v2Search },
} as unknown as LegalMcpDeps)
  .filter((t) => t.name === 'get_legal_act' || (!cardsOnly && t.name === 'search_legal_acts'))
  .map((t) => ({
    ...t,
    handler: async (args: Record<string, unknown>) => {
      gap = false;
      ranked = [];
      if (t.name === 'search_legal_acts') {
        const q = String(args['q']);
        const row = match(parseExactCitation(q));
        const filter = args['filter'] as { year?: { eq?: number } } | undefined;
        // An omitted year is a scorable argument miss. Let the server answer
        // the plain citation. Never simulate a result for another constraint.
        const plain = Object.keys(filter ?? {}).length === 0;
        const matching =
          row !== undefined &&
          filter?.year?.eq === row.exact.actYear &&
          Object.keys(filter).length === 1 &&
          Object.keys(filter.year).length === 1;
        if (
          row === undefined ||
          args['channel'] !== 'docs' ||
          args['includeHistorical'] === true ||
          args['limit'] !== 3 ||
          (!plain && !matching)
        ) {
          gap = true;
          return {
            ok: false as const,
            kind: 'error',
            summary: 'Outside the replay. No evidence of absence.',
          };
        }
        ranked = [row.first, row.exact, /^law\b/i.test(q) ? row.thirdEn : row.thirdRo];
      }
      return t.handler(args);
    },
  }));
await serveTrial(
  panel,
  (result, raw, name, over) => {
    const args = raw as { filter?: { year?: { eq?: unknown } } } | undefined;
    const data = (
      result as
        | {
            structuredContent?: {
              ok: boolean;
              items?: { act: { actId: string } }[];
              item?: { actId?: string; amendedAfterPublication?: number | null };
              meta?: { amendedAfterPublicationUnit?: string };
              link?: string;
            };
          }
        | undefined
    )?.structuredContent;
    const code = over ? 'budget' : gap ? 'gap' : data?.ok === true ? 'ok' : 'failure';
    gap = false;
    return {
      code,
      ...(name === 'search_legal_acts' && { yearProvided: args?.filter?.year?.eq !== undefined }),
      bytes: Buffer.byteLength(JSON.stringify(result ?? {})),
      ids:
        data?.items?.map((x) => x.act.actId) ??
        (data?.item?.actId !== undefined ? [data.item.actId] : []),
      ...(data?.item?.actId !== undefined && { link: data.link }),
      ...(cardsOnly &&
        data?.item?.actId !== undefined && {
          references: data.item.amendedAfterPublication,
          unitShown: data.meta?.amendedAfterPublicationUnit !== undefined,
        }),
    };
  },
  2
);
