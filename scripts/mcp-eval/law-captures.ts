/** Public projections, offline. Only the six trial operations are callable. */
import { ok, err } from 'neverthrow';

import { serveTrial } from './serve-trial.js';
import { makeMonitorulMcpTools, type MonitorulMcpDeps } from '../../src/modules/legal/mo/mcp.js';
import { makeLegalMcpTools, type LegalMcpDeps } from '../../src/modules/legal/shell/mcp/tools.js';
import {
  makeParliamentMcpTools,
  type ParliamentMcpDeps,
} from '../../src/modules/parliament/shell/mcp/tools.js';
import { invalidInput } from '../../src/modules/shared/index.js';
import captures from '../../tests/fixtures/mcp-eval/law-captures.json' with { type: 'json' };

// The projection carries no repeal or rejection evidence. Provide the required
// map to the real citation handler without inventing a source or date.
const rows = captures.map((row) => ({ ...row, card: { statusEvidence: {}, ...row.card } }));
const clientBaseUrl = 'https://transparenta.eu';
let gap = false;
function missing() {
  gap = true;
  return err(invalidInput('Outside the replay. No evidence of absence.'));
}
type Row = (typeof rows)[number];
function byId<T>(id: string, read: (r: Row) => T) {
  const row = rows.find((r) => r.card.actId === id);
  return row === undefined ? missing() : ok(read(row));
}
const acts = {
  findActById: (id: string) => byId(id, (r) => r.card),
  findActsByCitationNumber: (key: { actType: string; actNumber: string; actYear: number }) => {
    const row = rows.find(
      ({ card: c }) =>
        c.actType === key.actType && c.actNumber === key.actNumber && c.actYear === key.actYear
    );
    return row === undefined ? missing() : ok([row.card]);
  },
  // Every captured numbered citation resolves before the alias fallback.
  findActsByAlias: missing,
  resolveActCandidates: missing,
  getActCard: (ref: { actId: string }) => byId(ref.actId, (r) => r.card),
  versionProvenanceForActs: (ids: string[]) =>
    ok(
      new Map(
        rows.filter((r) => ids.includes(r.card.actId)).map((r) => [r.card.actId, r.provenance])
      )
    ),
  versionProvenanceForDocument: (doc: string) =>
    ok(rows.find((r) => r.card.canonicalDocumentId === doc)?.provenance ?? null),
  documentActId: (doc: string) =>
    ok(rows.find((r) => r.card.canonicalDocumentId === doc)?.card.actId ?? null),
};
const legal = makeLegalMcpTools({
  clientBaseUrl,
  acts,
  graph: {
    incomingRefs: missing,
    outgoingRefs: (
      id: string,
      rels: string[] | undefined,
      page: { first: number; after?: string }
    ) => {
      const row = rows.find((r) => r.card.actId === id);
      if (row === undefined || page.after !== undefined) return missing();
      const items = row.refs.filter((r) => rels === undefined || rels.includes(r.relation));
      return items.length > page.first ? missing() : ok({ items, next: row.next });
    },
  },
  outline: {
    entryByPath: (doc: string, path: string) => {
      const node = rows
        .find((r) => r.card.canonicalDocumentId === doc)
        ?.nodes.find((n) => n.path === path);
      return node === undefined ? missing() : ok(node);
    },
  },
  searchDeps: { acts, clientBaseUrl, retrieval: { searchDocs: missing, searchSections: missing } },
} as unknown as LegalMcpDeps);
const mo = makeMonitorulMcpTools({
  clientBaseUrl,
  base: acts,
  repo: {
    getPublicationsForAct: (id: string) => byId(id, (r) => [r.publication]),
    getIssueById: () => ok(null),
  },
  coverage: { yearRange: () => ok({ min: 1989, max: 2026 }) },
} as unknown as MonitorulMcpDeps);
const parliament = makeParliamentMcpTools({
  clientBaseUrl,
  repo: {
    billsForActId: (id: string) => byId(id, (r) => r.bills),
    votesForActId: (id: string) => byId(id, (r) => r.votes.map((vote) => ({ ...vote, vote }))),
    ballotResolution: (key: string) => {
      const v = rows.flatMap((r) => r.votes).find((v) => v.voteKey === key);
      return v === undefined
        ? missing()
        : ok({ total: v.ballotsTotal, resolved: v.ballotsResolved });
    },
  },
} as unknown as ParliamentMcpDeps);
const names = [
  'get_legal_act',
  'search_legal_acts',
  'get_legal_act_links',
  'get_legal_node',
  'find_act_publications',
  'get_parliament_law_lineage',
];
const panel = [...legal, ...mo, ...parliament].filter((t) => names.includes(t.name));
if (panel.length !== 6) throw new Error('Incomplete panel');
await serveTrial(
  panel,
  (result, _args, _name, over) => {
    const data = (
      result as
        | {
            structuredContent?: {
              ok: boolean;
              item?: { actId?: string; acts?: { act: { actId: string } }[]; votes?: unknown[] };
              items?: { actId?: string; documentId?: string; sourceDocumentId?: string }[];
            };
          }
        | undefined
    )?.structuredContent;
    const first = data?.items?.[0];
    const id =
      data?.item?.actId ??
      data?.item?.acts?.[0]?.act.actId ??
      first?.actId ??
      rows.find(
        (r) =>
          r.card.canonicalDocumentId === first?.documentId ||
          r.card.canonical.sourceUrl.endsWith('/' + String(first?.sourceDocumentId))
      )?.card.actId;
    const code = over
      ? 'budget'
      : gap
        ? 'gap'
        : data?.ok !== true
          ? 'rejected'
          : id === undefined
            ? 'empty'
            : 'ok';
    gap = false;
    return { code, id, votes: data?.item?.votes?.length };
  },
  process.argv[3] === 'split' ? 2 : 4
);
