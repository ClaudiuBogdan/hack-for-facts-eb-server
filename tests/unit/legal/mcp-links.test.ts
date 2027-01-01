/**
 * I-23: every MCP link must open a real client page. The tools used to build
 * `/legal/...` URLs (and `/links`, `/timeline`, `/documents/…` subroutes) that the
 * client does not serve; the client's surface is `/legislation/...`, with the
 * act page's `doc`/`nod` parameters and section anchors.
 */
import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makeMonitorulMcpTools } from '@/modules/legal/mo/mcp.js';
import { makeLegalMcpTools } from '@/modules/legal/shell/mcp/tools.js';
import {
  kernelToolInputSchema,
  upstreamError,
  type KernelMcpTool,
} from '@/modules/shared/index.js';

import type { LegalActsRepo, LegalGraphRepo } from '@/modules/legal/core/ports.js';
import type { MonitorulRepo } from '@/modules/legal/mo/ports.js';
import type { MoActPublication, MoIssue } from '@/modules/legal/mo/types.js';

const BASE = 'https://transparenta.eu';
const ACT = {
  actId: '66150',
  displayCitation: 'Legea nr. 227/2015',
  status: 'modificat',
  statusEvidence: {},
};
const page = ok({ items: [], next: null });

const acts = {
  documentActId: async () => ok('66150'),
  versionProvenanceForDocument: async () => ok(null),
  resolveActRef: async () => ok(ACT),
  findActById: async () => ok(ACT),
  resolveActCandidates: async () => ok([ACT]),
  getStatusEvents: async () => ok([]),
  countActsBy: async () => ok([]),
  listRecentChanges: async () => page,
  countRecentChanges: async () => ok(0),
} as unknown as LegalActsRepo;
const graph = {
  outgoingRefs: async () => page,
  incomingRefs: async () => page,
} as unknown as LegalGraphRepo;

const legalDeps = {
  acts,
  graph,
  outline: {
    entryByPath: async () => ok({ label: 'Article', charStart: 0, charEnd: null }),
  } as never,
  searchDeps: {} as never,
  resolveDeps: {} as never,
  clientBaseUrl: BASE,
};
const legalTools = makeLegalMcpTools(legalDeps);

const moRepo = {
  getPublicationsForAct: async () => ok([]),
  getStatusEventsForAct: async () => ok([]),
  getEdgesForTargetAct: async () => ok([]),
  listIssues: async () => ok({ items: [], total: 0 }),
  countPublicationsByIssuerYear: async () =>
    ok({ rows: [], total: 0, rates: { unique: 0, ambiguous: 0, unmatched: 0 } }),
  getIssueYearRange: async () => ok({ min: 1990, max: 2026 }),
} as unknown as MonitorulRepo;
const moTools = makeMonitorulMcpTools({
  repo: moRepo,
  base: { findActById: async () => ok(null) },
  coverage: { yearRange: async () => ok({ min: 1990, max: 2026 }) },
  clientBaseUrl: BASE,
});

const run = async (
  tools: readonly KernelMcpTool[],
  name: string,
  args: Record<string, unknown>
): Promise<{ readonly link?: string; readonly ok: boolean }> => {
  const tool = tools.find((t) => t.name === name);
  if (tool === undefined) throw new Error(`tool ${name} not registered`);
  return await tool.handler(args);
};

describe('legal MCP links open client pages', () => {
  it.each(['in', 'out'])(
    'retains the requested %s view and prior page without exposing the cursor',
    async (direction) => {
      const output = await run(legalTools, 'get_legal_act_links', {
        actId: ACT.actId,
        direction,
        relation: ['modifica'],
        after: 'cursor-fixture',
      });
      expect(output).toMatchObject({
        ok: true,
        query: { direction, relation: ['modifica'] },
        meta: {
          actId: ACT.actId,
          displayCitation: ACT.displayCitation,
          hasPreviousPage: true,
          next: null,
        },
        items: [],
      });
      expect(JSON.stringify(output)).not.toContain('cursor-fixture');
    }
  );
  it('keeps the error type needed for public transport redaction', async () => {
    const tools = makeLegalMcpTools({
      ...legalDeps,
      acts: {
        ...acts,
        getActCard: async () => err(upstreamError('service diagnostic', 'opensearch')),
      },
    });
    const tool = tools.find((candidate) => candidate.name === 'get_legal_act')!;
    expect(await tool.handler({ actId: '12' })).toMatchObject({
      ok: false,
      errorType: 'Upstream',
      errorCode: 'BAD_GATEWAY',
    });
  });
  it.each([
    ['count_legal_acts', { groupBy: 'act_type' }],
    ['search_legal_acts', { q: 'burse' }],
  ] as const)('keeps the requested scope on %s', (name, base) => {
    const tool = legalTools.find((candidate) => candidate.name === name)!;
    const schema = kernelToolInputSchema(tool);
    const filter = { year: { eq: 2021 }, actType: { in: ['new-instrument'] } };
    for (const bad of [
      { year: 2021 },
      { filters: filter },
      { filter, issuerSlug: 'other' },
      { filter: { ...filter, yer: { eq: 2021 } } },
      { filter: { year: { equals: 2021 } } },
    ]) {
      expect(schema.safeParse({ ...base, ...bad }).success).toBe(false);
    }
    for (const valid of [
      base,
      { ...base, filter },
      {
        ...base,
        filter: {
          yearFrom: { gte: 2018 },
          yearTo: { lte: 2021 },
          exclude: { actType: { in: ['ordin'] } },
        },
        limit: 3,
      },
    ])
      expect(schema.parse(valid)).toEqual(valid);
  });
  it('rejects a scalar year instead of silently dropping it', () => {
    const tool = legalTools.find((candidate) => candidate.name === 'search_legal_acts')!;
    const schema = kernelToolInputSchema(tool);
    expect(schema.safeParse({ q: 'buget', filter: { year: 2025 } }).success).toBe(false);
    expect(schema.safeParse({ q: 'buget', filter: { year: { eq: 2025 } } }).success).toBe(true);
  });
  it('rejects an unsupported request for suspicious extractions', async () => {
    const tool = legalTools.find((candidate) => candidate.name === 'search_legal_acts')!;
    expect(await tool.handler({ q: 'example', includeSuspicious: true })).toMatchObject({
      ok: false,
      errorType: 'InvalidInput',
    });
  });

  it('identifies an article by its exact document path, including the annex', async () => {
    const tools = makeLegalMcpTools({
      ...legalDeps,
      outline: {
        entryByPath: async (documentId: string, path: string) =>
          ok(
            documentId === 'DEMO-1' && path === 'anexa-b:12'
              ? { label: 'Article 12', charStart: 315, charEnd: 482 }
              : null
          ),
      } as never,
    });
    const tool = tools.find((candidate) => candidate.name === 'get_legal_node')!;
    const locate = async (path: string) => tool.handler({ documentId: 'DEMO-1', path });
    expect((await locate('anexa-b:12')).summary).toContain('chars 315–482');
    expect((await locate('12')).items).toEqual([]);
    expect((await locate('anexa-a:12')).items).toEqual([]);
  });

  it('does not manufacture a zero character position for an incomplete locator', async () => {
    const tool = legalTools.find((candidate) => candidate.name === 'get_legal_node')!;
    const out = await tool.handler({ documentId: 'example', path: 'art:1' });
    expect(out.summary).toContain('Article at art:1.');
    expect(out.summary).not.toContain('chars');
    expect(out.link).toBe(`${BASE}/legislation/acts/66150?doc=%22example%22&nod=%22art%3A1%22`);
    expect(out.items).toEqual([{ label: 'Article', charStart: 0, charEnd: null }]);
  });

  it('opens the act itself when the page omits empty reference and timeline sections', async () => {
    for (const [tool, args] of [
      ['get_legal_act_links', { actId: '66150' }],
      ['get_legal_act_links', { actId: '66150', direction: 'out' }],
      ['get_legal_act_timeline', { actId: '66150' }],
    ] as const) {
      expect((await run(legalTools, tool, args)).link).toBe(`${BASE}/legislation/acts/66150`);
    }
  });

  it('links an outline miss to its known document and omits the link for an unknown document', async () => {
    const deps = { ...legalDeps, outline: { entryByPath: async () => ok(null) } as never };
    const args = { documentId: '123', path: '1.10' };
    const partial = await run(makeLegalMcpTools(deps), 'get_legal_node', args);
    expect(partial.link).toBe(`${BASE}/legislation/acts/66150?doc=%22123%22`);
    const missing = await run(
      makeLegalMcpTools({ ...deps, acts: { ...acts, documentActId: async () => ok(null) } }),
      'get_legal_node',
      args
    );
    expect(missing.link).toBeUndefined();
  });

  it('uses the current analytics page and changes feed directly', async () => {
    expect((await run(legalTools, 'count_legal_acts', { groupBy: 'status' })).link).toBe(
      `${BASE}/legislation/analytics`
    );
    expect((await run(legalTools, 'get_legal_recent_changes', {})).link).toBe(
      `${BASE}/legislation/changes`
    );
  });

  it('no legal tool output names a /legal route', async () => {
    for (const [name, args] of [
      ['get_legal_act_links', { actId: '66150' }],
      ['get_legal_act_links', { actId: '66150', direction: 'out' }],
      ['get_legal_act_timeline', { actId: '66150' }],
      ['count_legal_acts', { groupBy: 'status' }],
      ['get_legal_recent_changes', {}],
    ] as const) {
      const out = await run(legalTools, name, args);
      expect(out.link, name).toMatch(/^https:\/\/transparenta\.eu\/legislation(?:[/?#]|$)/);
    }
  });
});

describe('Monitorul MCP links open client pages', () => {
  it('omits act publication and timeline anchors when no corresponding section is known', async () => {
    const pubs = await run(moTools, 'find_act_publications', { actId: '66150' });
    const timeline = await run(moTools, 'get_act_gazette_timeline', { actId: '66150' });
    expect(pubs.link).toBeUndefined();
    expect(timeline.link).toBeUndefined();
  });

  const publication = {
    actId: '949731',
    resolution: 'unique',
    moIssueId: '913207',
    issueYear: 2013,
    actDate: '2013-03-04',
  } as MoActPublication;
  const issue = {
    moIssueId: '913207',
    issueYear: 2013,
    issueNumber: 728,
    issueLabel: '728',
    issueSuffix: '',
    partCode: 'PI',
    issueDate: '2013-09-11',
    pdfUrl: 'https://example.test/unused',
  } as MoIssue;

  const publications = async (
    rows: readonly MoActPublication[],
    lookup: MonitorulRepo['getIssueById']
  ) => {
    const ids: string[] = [];
    const tools = makeMonitorulMcpTools({
      repo: {
        ...moRepo,
        getPublicationsForAct: async () => ok(rows),
        getIssueById: async (id) => {
          ids.push(id);
          return lookup(id);
        },
      },
      base: { findActById: async () => ok(null) },
      coverage: { yearRange: async () => ok({ min: 2000, max: 2020 }) },
      clientBaseUrl: BASE,
    });
    const output = await tools
      .find((t) => t.name === 'find_act_publications')!
      .handler({ actId: '949731' });
    expect(output.items).toEqual(rows);
    expect(output.item).toMatchObject({
      publications: rows,
      coverage: { yearMin: 2000, yearMax: 2020 },
    });
    expect(output.link).toBe(BASE + '/legislation/acts/949731#act-publication-heading');
    expect(output.summary).not.toContain(publication.actDate);
    return { output, ids };
  };

  it('reports the printed issue separately from the act date and internal ID', async () => {
    const { output, ids } = await publications([publication], async () => ok(issue));
    expect(ids).toEqual(['913207']);
    expect(output.item).toHaveProperty('issue', {
      moIssueId: '913207',
      issueNumber: 728,
      issueLabel: '728',
      issueSuffix: '',
      partCode: 'PI',
      issueDate: '2013-09-11',
    });
  });

  it('preserves a printed suffix without filling an unknown issue date from the act', async () => {
    const { output } = await publications([publication], async () =>
      ok({ ...issue, issueDate: null, issueLabel: '728 bis', issueSuffix: 'bis' })
    );
    expect(output.item).toMatchObject({
      issue: { issueNumber: 728, issueLabel: '728 bis', issueSuffix: 'bis', issueDate: null },
    });
  });

  it('keeps publication evidence on a missing, mismatched or failed issue read', async () => {
    const lookups: MonitorulRepo['getIssueById'][] = [
      async () => ok(null),
      async () => ok({ ...issue, moIssueId: '999' }),
      async () => ok({ ...issue, issueYear: 2014 }),
      async () => err(upstreamError('unavailable', 'database')),
    ];
    for (const lookup of lookups) {
      const { output, ids } = await publications([publication], lookup);
      expect(ids).toEqual(['913207']);
      expect(output.item).toHaveProperty('issue', null);
      expect(output.summary).toContain('publication date unavailable');
    }
  });

  it('avoids extra reads for multiple, unresolved or unrelated publications', async () => {
    const groups: MoActPublication[][] = [
      [publication, { ...publication, moIssueId: '999' }],
      [{ ...publication, actId: '999' }],
      [{ ...publication, moIssueId: null }],
      [{ ...publication, resolution: 'ambiguous' }],
    ];
    for (const rows of groups) {
      const { output, ids } = await publications(rows, async () => ok(issue));
      expect(ids).toEqual([]);
      expect(output.summary).toContain("actDate is the act's date. moIssueId is an internal key.");
      if (rows.length === 1) expect(output.item).toHaveProperty('issue', null);
      else expect(output.item).not.toHaveProperty('issue');
    }
  });

  it('links a returned gazette status event to the act timeline', async () => {
    const tools = makeMonitorulMcpTools({
      repo: {
        ...moRepo,
        getStatusEventsForAct: async () =>
          ok([
            {
              eventId: '1',
              actId: '66150',
              eventKind: 'promulgare',
              effectiveDate: null,
              sourceActId: null,
              eventSource: 'monitorul-oficial',
            },
          ]),
      },
      base: { findActById: async () => ok(null) },
      coverage: { yearRange: async () => ok({ min: 1990, max: 2026 }) },
      clientBaseUrl: BASE,
    });
    const out = await run(tools, 'get_act_gazette_timeline', { actId: '66150' });
    expect(out.link).toBe(`${BASE}/legislation/acts/66150#act-timeline-heading`);
  });

  it('distinguishes issue year, act year and act type without labeling groups as issuers', async () => {
    const rows = [
      { issuerSlug: 'exemplu', actType: null, year: 2017, count: 4 },
      { issuerSlug: 'exemplu', actType: null, year: null, count: 1 },
    ];
    const tools = makeMonitorulMcpTools({
      repo: {
        ...moRepo,
        countPublicationsByIssuerYear: async (input) => {
          expect(input).toEqual({
            year: 2018,
            issuerSlug: 'exemplu',
            groupBy: 'year',
            actType: ['ordin'],
          });
          return ok({ rows, total: 5, rates: { unique: 4, ambiguous: 0, unmatched: 1 } });
        },
      },
      base: { findActById: async () => ok(null) },
      coverage: { yearRange: async () => ok({ min: 1990, max: 2026 }) },
      clientBaseUrl: BASE,
    });
    const out = await run(tools, 'count_mo_publications_by_issuer', {
      year: 2018,
      groupBy: 'year',
      issuerSlug: 'exemplu',
      actType: ['ordin'],
    });
    expect(out).toMatchObject({
      summary:
        'Gazette issue year 2018. 5 publications grouped by act year. Act type filter applied.',
      items: rows,
      item: { denominator: 5 },
    });
  });

  it('reports zero publications without claiming an empty act type list restricted the query', async () => {
    for (const [groupBy, label] of [
      ['issuer', 'issuer'],
      ['act_type', 'act type'],
    ] as const) {
      const out = await run(moTools, 'count_mo_publications_by_issuer', {
        year: 2018,
        groupBy,
        actType: [],
      });
      expect(out).toHaveProperty(
        'summary',
        `Gazette issue year 2018. 0 publications grouped by ${label}.`
      );
    }
  });

  it('returns annual gazette answers without sending users to the retired directory', async () => {
    const issues = await run(moTools, 'browse_mo_issues', { year: 2026 });
    const counts = await run(moTools, 'count_mo_publications_by_issuer', {
      year: 2026,
      groupBy: 'issuer',
    });
    expect(issues.ok).toBe(true);
    expect(issues.link).toBeUndefined();
    expect(counts.ok).toBe(true);
    expect(counts.link).toBeUndefined();
  });
});
