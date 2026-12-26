/** Two real handlers over public, projected act cards and one incoming page.
 * This replay knows only modifica and completeaza. An uncovered call is a gap.
 */
import { writeFileSync } from 'node:fs';

import { err, ok } from 'neverthrow';

import { serveTrial } from './serve-trial.js';
import { makeLegalMcpTools, type LegalMcpDeps } from '../../src/modules/legal/shell/mcp/tools.js';
import { invalidInput } from '../../src/modules/shared/index.js';
import cards from '../../tests/fixtures/mcp-eval/amendments.json' with { type: 'json' };
import pages from '../../tests/fixtures/mcp-eval/law-links.json' with { type: 'json' };

const counted = process.argv[2] === 'link-counts';
const acts = cards.map(({ version, ...c }) => ({
  ...c,
  displayCitation: `Legea nr. ${c.actNumber}/${String(c.actYear)}`,
  statusEvidence: {},
  summary: null,
  amendedAfterPublication: version.amendedAfterPublication,
}));
// The trial transport serializes requests. Retain the gap category only.
type Gap = 'id' | 'citation' | 'alias' | 'outgoing' | 'page' | 'relation';
let gap: Gap | undefined;
const missing = (reason: Gap) => {
  gap = reason;
  return err(invalidInput('Outside the replay. No evidence of absence.'));
};
function byId(id: string) {
  const found = acts.find((a) => a.actId === id);
  return found === undefined ? missing('id') : ok(found);
}
const repo = {
  findActById: byId,
  getActCard: ({ actId }: { actId: string }) => byId(actId),
  findActsByCitationNumber: (key: { actType: string; actNumber: string; actYear: number }) => {
    const found = acts.find(
      (a) => a.actType === key.actType && a.actNumber === key.actNumber && a.actYear === key.actYear
    );
    return found === undefined ? missing('citation') : ok([found]);
  },
  findActsByAlias: () => missing('alias'),
  resolveActCandidates: () => missing('alias'),
  versionProvenanceForActs: (ids: string[]) =>
    ok(new Map(cards.filter((c) => ids.includes(c.actId)).map((c) => [c.actId, c.version]))),
  // The missing-source control deliberately omits one public identity from hydration.
  findActsByIds: (ids: string[]) => {
    const visible = process.argv.includes('--missing-source') ? ids.slice(1) : ids;
    return ok(visible.map((actId) => ({ actId })));
  },
};
const graph = {
  outgoingRefs: () => missing('outgoing'),
  incomingRefs: (
    id: string,
    relations: string[] | undefined,
    page: { first: number; after?: string }
  ) => {
    const row = pages.find((p) => p.actId === id);
    if (row === undefined) return missing('id');
    if (page.after !== undefined) return missing('page');
    if (
      relations === undefined ||
      relations.length === 0 ||
      relations.some((r) => r !== 'modifica' && r !== 'completeaza')
    )
      return missing('relation');
    const found = row.edges.filter((e) => relations.includes(e.relation));
    return ok({
      items: found
        .slice(0, page.first)
        .map(({ sourceActId, relation }) => ({ sourceActId, edge: { relation } })),
      next: found.length > page.first ? 'replay-next' : null,
    });
  },
};
interface Source {
  edge: { relation: string };
  sourceAct: { actId: string } | null;
}
const panel = makeLegalMcpTools({
  clientBaseUrl: 'https://transparenta.eu',
  v2: true,
  acts: repo,
  graph,
} as unknown as LegalMcpDeps)
  .filter((t) => t.name === 'get_legal_act' || t.name === 'get_legal_act_links')
  .map((t) => ({
    ...t,
    handler: async (args: Record<string, unknown>) => {
      const out = await t.handler(args);
      if (t.name !== 'get_legal_act_links' || !out.ok || out.items === undefined) return out;
      // Preserve only public IDs and relations from the captured page.
      const items = (out.items as readonly Source[]).map(({ edge, sourceAct }) => ({
        edge,
        sourceAct: sourceAct === null ? null : { actId: sourceAct.actId },
      }));
      const ids = items.flatMap((i) => (i.sourceAct === null ? [] : [i.sourceAct.actId]));
      return {
        ...out,
        items,
        meta: {
          ...out.meta,
          ...(counted && {
            distinctSourceActsOnPage: new Set(ids).size,
            referencesWithoutSourceOnPage: items.length - ids.length,
          }),
        },
      };
    },
  }));
await serveTrial(
  panel,
  (result, raw, name, over) => {
    const d = (
      result as
        | {
            structuredContent?: {
              ok: boolean;
              link?: string;
              items?: Source[];
              item?: { actId?: string; amendedAfterPublication?: number };
              meta?: {
                next?: string | null;
                distinctSourceActsOnPage?: number;
                referencesWithoutSourceOnPage?: number;
              };
            };
          }
        | undefined
    )?.structuredContent;
    const args = raw as { direction?: string; relation?: string[] } | undefined;
    const filter = Array.isArray(args?.relation) ? args.relation : [];
    const reason = gap;
    gap = undefined;
    return {
      code: over ? 'budget' : reason !== undefined ? 'gap' : d?.ok === true ? 'ok' : 'rejected',
      reason,
      link: d?.link,
      bytes: Buffer.byteLength(JSON.stringify(result ?? {})),
      ...(name === 'get_legal_act'
        ? { id: d?.item?.actId, references: d?.item?.amendedAfterPublication }
        : {
            incoming: args?.direction === 'in',
            both: filter.includes('modifica') && filter.includes('completeaza'),
            single: d?.ok === true && new Set(filter).size === 1 ? filter[0] : undefined,
            complete: d?.meta?.next === null,
            shown: d?.meta?.distinctSourceActsOnPage,
            unidentified: d?.meta?.referencesWithoutSourceOnPage,
            sources: d?.items?.map((i) => i.sourceAct?.actId ?? null),
          }),
    };
  },
  4
);

if (process.argv.includes('--warm')) writeFileSync('ready', '1');
