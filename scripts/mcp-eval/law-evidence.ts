/** Six production handlers, a single synthetic law, and no search service or live data. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';

import { err, ok } from 'neverthrow';

import { serveTrial } from './serve-trial.js';
import { makeMonitorulMcpTools, type MonitorulMcpDeps } from '../../src/modules/legal/mo/mcp.js';
import { makeLegalMcpTools, type LegalMcpDeps } from '../../src/modules/legal/shell/mcp/tools.js';
import {
  makeParliamentMcpTools,
  type ParliamentMcpDeps,
} from '../../src/modules/parliament/shell/mcp/tools.js';
import { invalidInput } from '../../src/modules/shared/index.js';
import plan from '../../tests/fixtures/mcp-eval/law-stages.json' with { type: 'json' };

// Both comparison arms share one expanded repository. The original pilot remains the default.
const panel = process.argv[2];
const expanded = panel === 'law-control' || panel === 'law-paths';
const clientBaseUrl = 'https://example.test';
const actId = '991057';
const documentId = 'D57';
const law = {
  actId,
  displayCitation: plan.citation,
  canonicalDocumentId: documentId,
  actType: 'lege',
  actNumber: '57',
  actYear: 2091,
  status: 'modificat',
  statusEvidence: {},
  issuerSlug: 'parlamentul',
};
const body = { path: 'body/art8/p2', label: 'Art. 8 alin. (2)', charStart: 85, charEnd: 201 };
const annex = { path: 'annex/art8', label: 'Anexa, Art. 8', charStart: 300, charEnd: 412 };

// serveTrial serializes calls. A repository miss supplies no evidence of absence.
type Gap = 'query' | 'filter' | 'document' | 'path' | 'other';
let gap: Gap | undefined;
function miss(reason: Gap = 'other') {
  gap = reason;
  return err(invalidInput('Outside this synthetic fixture. No evidence of absence.'));
}
const acts = {
  findActById: (id: string) => (id === actId ? ok(law) : miss()),
  findActsByCitationNumber: (key: unknown) =>
    same(key, { actType: 'lege', actNumber: '57', actYear: 2091, issuerSlug: '' })
      ? ok([law])
      : miss(),
  findActsByAlias: () => miss(),
  getActCard: (ref: { actId: string }) =>
    ref.actId === actId
      ? ok({ ...law, notices: [], newerNotAvailable: 0, amendedAfterPublication: 3, summary: null })
      : miss(),
  versionProvenanceForActs: () => ok(new Map()),
  versionProvenanceForDocument: () => ok(null),
  documentActId: (doc: string) => (doc === documentId ? ok(actId) : miss('document')),
};
const edges = ['modifica', 'completeaza', 'modifica'].map((relation, i) => ({
  relation,
  sourceActId: i === 2 ? null : '222',
}));
const graph = {
  incomingRefs: (
    id: string,
    relations: string[] | undefined,
    page: { first: number; after?: string }
  ) => {
    if (id !== actId || page.after !== undefined) return miss();
    const items = edges.filter((e) => relations === undefined || relations.includes(e.relation));
    return ok({
      items: items.slice(0, page.first),
      next: items.length > page.first ? 'next-demo' : null,
    });
  },
  outgoingRefs: () => miss(),
};
const outline = {
  entryByPath: (doc: string, path: string) => {
    if (doc !== documentId) return miss('document');
    const entry = [body, annex].find((e) => e.path === path);
    // In the expanded fixture D57 has exactly two entries. A display label is not a path.
    if (expanded) return ok(entry ?? null);
    return entry === undefined ? miss('path') : ok(entry);
  },
};
// Finite, anchored probes. Never strip a contradictory filter or infer a paragraph from a number alone.
const locator =
  /^(?:art\.?|articolul|article) 8( ?(?:\(2\)|(?:alin\.?|alineatul|paragraph) ?(?:2|\(2\))))?,? (?:din |of )?(?:legea|law) (?:(?:nr|no)\.? ?)?57\/2091$/iu;
const lawFirst = /^(?:legea|law) (?:(?:nr|no)\.? ?)?57\/2091(?:,? (.+))?$/iu;
const type = { actType: { in: ['lege'] } };
const scopes = [{}, type, { year: { eq: 2091 } }, { ...type, year: { eq: 2091 } }];
interface Probe {
  q: string;
  filter: unknown;
  limit: number;
}
function locate({ q, filter }: Probe) {
  if (!scopes.some((f) => same(filter, f))) return 'filter';
  const text = q.trim().replace(/\s+/gu, ' ');
  const prefix = expanded ? lawFirst.exec(text) : null;
  if (prefix !== null && prefix[1] === undefined) return 'act';
  const probe = prefix === null ? text : `${prefix[1] ?? ''} Legea 57/2091`;
  const match = locator.exec(expanded ? probe.replace(/8, (?=alin|paragraph)/iu, '8 ') : probe);
  if (match === null) return 'query';
  return match[1] === undefined ? 'article' : 'paragraph';
}
const retrieval = {
  searchDocs: (_: unknown, query: Probe) => {
    const match = locate(query);
    return match === 'filter' || match === 'query'
      ? miss(match)
      : ok([{ act: law, score: 1, summary: null }]);
  },
  searchSections: (_: unknown, query: Probe) => {
    const match = locate(query);
    if (match === 'filter' || match === 'query') return miss(match);
    if (match === 'act') return ok([]);
    const entries = match === 'article' ? [body, annex] : [body];
    return ok(
      entries.slice(0, query.limit).map((e) => ({
        actId,
        documentId,
        displayCitation: law.displayCitation,
        status: law.status,
        nodeLabel: e.label,
        nodePath: e.path,
        articleNumber: '8',
        sectionKey: e.path,
        charStart: e.charStart,
        charEnd: e.charEnd,
        score: 1,
        snippet: null,
      }))
    );
  },
};
const legal = makeLegalMcpTools({
  acts,
  graph,
  outline,
  searchDeps: { acts, retrieval, clientBaseUrl },
  clientBaseUrl,
} as unknown as LegalMcpDeps);
const publication = {
  actId,
  moIssueId: '740689',
  issueYear: 2091,
  resolution: 'unique',
  actDate: '2091-03-04',
};
const gazette = makeMonitorulMcpTools({
  clientBaseUrl,
  repo: {
    getPublicationsForAct: (id: string) => (id === actId ? ok([publication]) : miss()),
    getIssueById: () => ok(null),
  },
  coverage: { yearRange: () => ok({ min: 2091, max: 2093 }) },
} as unknown as MonitorulMcpDeps);
const billKey = '7300';
const linked = {
  billKey,
  role: 'final_adoption',
  resolutionStatus: 'linked',
  confidenceLabel: 'high',
  vote: {
    voteKey: 'cdep:815',
    billKey,
    chamber: 'camera_deputatilor',
    voteDate: '2091-02-12',
    outcome: null,
    tally: { pentru: 162, impotriva: 51, abtinere: 7, nuAVotat: 3, present: null },
  },
};
const parliament = makeParliamentMcpTools({
  clientBaseUrl,
  repo: {
    billsForActId: (id: string) => (id === actId ? ok([{ billKey }]) : miss()),
    votesForActId: (id: string) => (id === actId ? ok([linked]) : miss()),
    ballotResolution: () => ok({ total: 223, resolved: 220 }),
  },
} as unknown as ParliamentMcpDeps);
const names = [...plan.article, ...plan.followup].map((pair) => pair[0]);
const pathDescriptions: Readonly<Record<string, string>> = {
  search_legal_acts:
    'Search Romanian legal acts by citation or topic. A citation with an article or paragraph can return section hits with documentId and nodePath. Filters include status, subject, category, type and year.',
  get_legal_node:
    'Looks up a documentId and exact path (nodePath from search_legal_acts). Returns a label, range and reader link when available, without the text.',
};
const tools = [...legal, ...gazette, ...parliament]
  .filter((t) => names.includes(t.name))
  .map((t) => {
    const description = panel === 'law-paths' ? pathDescriptions[t.name] : undefined;
    return description === undefined ? t : { ...t, description };
  });
if (tools.length !== 6) throw new Error('Incomplete staged panel');

interface Payload {
  ok: boolean;
  errorCode?: string;
  link?: string;
  items?: { path?: string }[];
  item?: {
    sections?: { actId: string; documentId: string; nodePath?: string; portalDeepLink?: string }[];
    votes?: { link: string }[];
  };
}
await serveTrial(tools, (result, args, name, overBudget) => {
  const data = (result as { structuredContent?: Payload } | undefined)?.structuredContent;
  const missed = gap;
  gap = undefined;
  if (overBudget) return { code: 'budget' };
  // Coarse diagnostics only. Never persist free text, unknown keys or argument values.
  const input = args as { includeBallots?: unknown; filter?: unknown } | undefined;
  const flags = {
    ...(name === 'get_parliament_law_lineage' && { ballots: input?.includeBallots === true }),
    ...(name === 'search_legal_acts' && { filtered: input?.filter !== undefined }),
  };
  if (data?.ok !== true) {
    if (missed !== undefined) return { code: 'unmodeled', reason: missed, ...flags };
    return { code: data?.errorCode ?? 'rejected', ...flags };
  }
  const votes = data.item?.votes;
  const sections = data.item?.sections;
  const empty =
    votes?.length === 0 ||
    ((sections !== undefined || data.items !== undefined) &&
      (data.items?.length ?? 0) === 0 &&
      (sections?.length ?? 0) === 0);
  // A result page can support its own hit. Compare it without journaling the query string.
  const hit = sections?.find(
    (s) => s.actId === actId && s.documentId === documentId && s.nodePath === body.path
  );
  const link = name === 'search_legal_acts' ? hit?.portalDeepLink : data.link;
  return {
    code: empty ? 'empty' : 'ok',
    ...flags,
    link,
    voteLink: votes?.[0]?.link,
    ...(expanded &&
      hit !== undefined &&
      data.link !== undefined && {
        searchLinkSha256: createHash('sha256').update(data.link).digest('hex'),
      }),
    body: hit !== undefined,
    paragraph: data.items?.[0]?.path === body.path,
  };
});
