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

const BASE = 'https://transparenta.eu';
const ACT = { actId: '66150', displayCitation: 'Legea nr. 227/2015', status: 'modificat' };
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
      coverage: { yearRange: async () => ok({ min: 1990, max: 2026 }) },
      clientBaseUrl: BASE,
    });
    const out = await run(tools, 'get_act_gazette_timeline', { actId: '66150' });
    expect(out.link).toBe(`${BASE}/legislation/acts/66150#act-timeline-heading`);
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
