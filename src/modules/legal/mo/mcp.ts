/**
 * Monitorul-Oficial (`mo/` area, plan 06) — MCP tools (§8). Each tool calls the
 * SAME usecase the GraphQL resolver calls (tri-surface equivalence, §14.7); output
 * is the kernel `{ ok, kind, query?, link?, item|items?, summary? }` object. The
 * `coverage` block rides under `item` (the kernel `McpToolOutput` has no top-level
 * coverage field — Codex #5).
 *
 * Two families (§6.3): discovery (`resolve_mo_filter`) + query (`find_act_publications`,
 * `get_act_gazette_timeline`, `browse_mo_issues`, `count_mo_publications_by_issuer`).
 * Count tools attach `denominator` + `coverage` + `confidence:'deterministic'`
 * (catalog Aggregate Accuracy Gate).
 */

import { z } from 'zod';

import {
  invalidInput,
  mcpToolError,
  type FilterInput,
  type KernelMcpTool,
  type McpToolOutput,
} from '@/modules/shared/index.js';

import { MO_LIST_CAP } from './repo.js';
import {
  actLifecycle,
  browseIssues,
  getIssue,
  issuerYearBreakdown,
  wherePublished,
  type MoCoverageDeps,
} from './usecases.js';
import { unknownWhy } from '../core/v2/bridge.js';

import type { MonitorulRepo, MoAggGroupBy } from './ports.js';
import type { MoActPublication } from './types.js';
import type { LegalRepoBase } from '../core/repo-base.js';

export interface MonitorulMcpDeps {
  readonly repo: MonitorulRepo;
  readonly base: Pick<LegalRepoBase, 'findActById'>;
  readonly coverage: MoCoverageDeps;
  readonly clientBaseUrl: string;
}

export const MO_MCP_KINDS = {
  resolve: 'mo_resolution',
  publications: 'mo_publications',
  timeline: 'mo_timeline',
  issues: 'mo_issues',
  aggregate: 'mo_aggregate',
} as const;

const str = (args: Record<string, unknown>, key: string): string | undefined => {
  const v = args[key];
  return typeof v === 'string' && v !== '' ? v : undefined;
};
const intArg = (args: Record<string, unknown>, key: string, dflt: number): number => {
  const v = args[key];
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.floor(n) : dflt;
};
const strArr = (args: Record<string, unknown>, key: string): string[] | undefined => {
  const v = args[key];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
};
const num = (x: number): string => String(x);
/** A list that reached its bound is a lower bound, never a count (I-19). */
const atLeast = (x: number): string => (x >= MO_LIST_CAP ? `at least ${num(x)}` : num(x));

// A publication's actDate belongs to the act. Only an exact issue provides the print date.
const publicationIssue = async (
  repo: MonitorulRepo,
  actId: string,
  publications: readonly MoActPublication[]
) => {
  const [publication] = publications;
  if (
    publications.length !== 1 ||
    publication?.actId !== actId ||
    publication.resolution !== 'unique' ||
    publication.moIssueId === null
  )
    return null;

  const found = await getIssue(repo, publication.moIssueId);
  if (found.isErr() || found.value === null) return null;
  const issue = found.value;
  if (
    issue.moIssueId !== publication.moIssueId ||
    (publication.issueYear !== null && issue.issueYear !== publication.issueYear)
  )
    return null;

  const { moIssueId, issueNumber, issueLabel, issueSuffix, partCode, issueDate } = issue;
  return { moIssueId, issueNumber, issueLabel, issueSuffix, partCode, issueDate };
};

export const makeMonitorulMcpTools = (deps: MonitorulMcpDeps): readonly KernelMcpTool[] => {
  const { repo, base, coverage, clientBaseUrl } = deps;
  // The client's act page and its section anchors (I-23: `/legal/...` is not a
  // client route).
  const actGazetteLink = (actId: string, frag: string): string =>
    `${clientBaseUrl}/legislation/acts/${actId}#${frag}`;

  const resolveMoFilter: KernelMcpTool = {
    name: 'resolve_mo_filter',
    title: 'Monitorul Oficial issuer and act type lookup',
    description:
      'Converts Official Gazette issuer names or type labels to issuer slugs or act type values.',
    inputShape: {
      dim: z.enum(['mo_issuer', 'mo_act_type']).describe('Dimension to resolve.'),
      q: z.string().describe('The free-text query (issuer name or act-type label).'),
      limit: z.number().int().min(1).max(20).optional().describe('Max hits (default 10).'),
    },
    async handler(args): Promise<McpToolOutput> {
      const dim = str(args, 'dim');
      if (dim === undefined)
        return mcpToolError(MO_MCP_KINDS.resolve, invalidInput('dim is required'));
      const q = str(args, 'q') ?? '';
      const limit = intArg(args, 'limit', 10);
      const res =
        dim === 'mo_act_type'
          ? await repo.resolveActType(q, limit)
          : await repo.resolveIssuer(q, limit);
      if (res.isErr()) return mcpToolError(MO_MCP_KINDS.resolve, res.error);
      const top = res.value[0];
      return {
        ok: true,
        kind: MO_MCP_KINDS.resolve,
        query: { dim, q },
        items: res.value,
        summary:
          `«${q}» → ${num(res.value.length)} match(es) as ${dim}` +
          (top !== undefined
            ? `; top: ${top.label}${top.count === undefined ? '' : ` (${num(top.count)} publications)`}.`
            : '.'),
      };
    },
  };

  const findActPublications: KernelMcpTool = {
    name: 'find_act_publications',
    title: 'Official publications of an act',
    description:
      'Where and when a legal act appeared in Monitorul Oficial, by numeric act ID. Includes publication events and coverage.',
    inputShape: {
      actId: z.string().describe('The numeric legal.acts id (bigint as string).'),
    },
    async handler(args): Promise<McpToolOutput> {
      const actId = str(args, 'actId');
      if (actId === undefined)
        return mcpToolError(MO_MCP_KINDS.publications, invalidInput('actId is required'));
      const res = await wherePublished(repo, coverage, actId);
      if (res.isErr()) return mcpToolError(MO_MCP_KINDS.publications, res.error);
      const { publications, coverage: cov } = res.value;
      const issue = await publicationIssue(repo, actId, publications);
      return {
        ok: true,
        kind: MO_MCP_KINDS.publications,
        query: { actId },
        ...(publications.length > 0 && { link: actGazetteLink(actId, 'act-publication-heading') }),
        items: publications,
        item: {
          publications,
          coverage: cov,
          confidence: 'deterministic',
          ...(publications.length === 1 && { issue }),
        },
        summary:
          `Act ${actId} has ${atLeast(publications.length)} publication record${publications.length === 1 ? '' : 's'} in MO.` +
          (publications.length > 0 && issue === null
            ? " Printed issue number and publication date unavailable. actDate is the act's date. moIssueId is an internal key."
            : ''),
      };
    },
  };

  const getActGazetteTimeline: KernelMcpTool = {
    name: 'get_act_gazette_timeline',
    title: 'Gazette events for an act',
    description:
      'Monitorul Oficial events for one act, including promulgation (promulgare), approval, rejection, correction and republication, with counts and coverage.',
    inputShape: {
      actId: z.string().describe('The numeric legal.acts id (bigint as string).'),
    },
    async handler(args): Promise<McpToolOutput> {
      const actId = str(args, 'actId');
      if (actId === undefined)
        return mcpToolError(MO_MCP_KINDS.timeline, invalidInput('actId is required'));
      const act = await base.findActById(actId);
      if (act.isErr()) return mcpToolError(MO_MCP_KINDS.timeline, act.error);
      if (act.value?.withheldReason !== undefined) {
        // Not known, never a count of 0: the events may belong to any of the acts.
        return {
          ok: true,
          kind: MO_MCP_KINDS.timeline,
          query: { actId },
          items: [],
          meta: { known: false },
          summary: `${act.value.displayCitation}: gazette events unknown (${unknownWhy(act.value)}).`,
        };
      }
      const res = await actLifecycle(repo, coverage, actId);
      if (res.isErr()) return mcpToolError(MO_MCP_KINDS.timeline, res.error);
      const { statusEvents, inEdges, coverage: cov } = res.value;
      // §8.3: promulgare/aprobare from STATUS EVENTS; respinge/rectifica/republica from EDGES.
      const nPromulg = statusEvents.filter((e) => e.eventKind === 'promulgare').length;
      const nApprove = statusEvents.filter((e) => e.eventKind.startsWith('aprobare')).length;
      const nReject = inEdges.filter((e) => e.relation === 'respinge').length;
      const nRect = inEdges.filter((e) => e.relation === 'rectifica').length;
      const truncated = statusEvents.length >= MO_LIST_CAP || inEdges.length >= MO_LIST_CAP;
      return {
        ok: true,
        kind: MO_MCP_KINDS.timeline,
        query: { actId },
        ...(statusEvents.length > 0 && { link: actGazetteLink(actId, 'act-timeline-heading') }),
        item: { statusEvents, inEdges, coverage: cov, confidence: 'deterministic' },
        summary:
          `Act ${actId}: ${num(nPromulg)} promulgation + ${num(nApprove)} approval status event(s); ` +
          `${num(nReject)} rejection + ${num(nRect)} rectification edge(s) grounded in MO` +
          (truncated
            ? ` (lists stop at ${num(MO_LIST_CAP)}; these counts are lower bounds).`
            : '.'),
      };
    },
  };

  const browseMoIssues: KernelMcpTool = {
    name: 'browse_mo_issues',
    title: 'Official Gazette issues',
    description:
      'Monitorul Oficial issues (numere) and coverage for a given year, optionally by part and publication dates.',
    inputShape: {
      year: z.number().int().describe('Gazette year (required; bounds the scan).'),
      partCode: z.array(z.string()).optional().describe('Part codes: PI, PII, PIM, …'),
      dateFrom: z.string().optional().describe('Publication date from (YYYY-MM-DD).'),
      dateTo: z.string().optional().describe('Publication date to (YYYY-MM-DD).'),
      page: z.number().int().min(1).optional().describe('Page (default 1).'),
      pageSize: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe('Page size (default 20, max 50).'),
    },
    async handler(args): Promise<McpToolOutput> {
      const year = args['year'];
      if (typeof year !== 'number' || !Number.isFinite(year)) {
        return mcpToolError(MO_MCP_KINDS.issues, invalidInput('year is required'));
      }
      const parts = strArr(args, 'partCode');
      const from = str(args, 'dateFrom');
      const to = str(args, 'dateTo');
      const filter: FilterInput = {
        year: { eq: Math.floor(year) },
        ...(parts !== undefined && parts.length > 0 && { partCode: { in: parts } }),
        ...((from !== undefined || to !== undefined) && {
          issueDate: {
            between: { ...(from !== undefined && { from }), ...(to !== undefined && { to }) },
          },
        }),
      };
      const res = await browseIssues(
        repo,
        coverage,
        filter,
        {
          page: intArg(args, 'page', 1),
          pageSize: Math.min(intArg(args, 'pageSize', 20), 50),
        },
        'issue_date_desc'
      );
      if (res.isErr()) return mcpToolError(MO_MCP_KINDS.issues, res.error);
      return {
        ok: true,
        kind: MO_MCP_KINDS.issues,
        query: { year: Math.floor(year), partCode: parts },
        items: res.value.items,
        item: { items: res.value.items, total: res.value.total, coverage: res.value.coverage },
        summary: `${num(res.value.total)} gazette issue(s) in ${String(Math.floor(year))}.`,
      };
    },
  };

  const countMoPublicationsByIssuer: KernelMcpTool = {
    name: 'count_mo_publications_by_issuer',
    title: 'Gazette publication counts',
    description:
      'Monitorul Oficial publication counts for a year by issuer, act type or year, with denominator and coverage.',
    inputShape: {
      year: z.number().int().describe('Year (required; bounds the scan).'),
      issuerSlug: z.string().optional().describe('Restrict to one issuer slug.'),
      actType: z.array(z.string()).optional().describe('Restrict to act type(s).'),
      groupBy: z
        .enum(['issuer', 'act_type', 'year'])
        .optional()
        .describe('Grouping dimension (default issuer).'),
    },
    async handler(args): Promise<McpToolOutput> {
      const year = args['year'];
      if (typeof year !== 'number' || !Number.isFinite(year)) {
        return mcpToolError(MO_MCP_KINDS.aggregate, invalidInput('year is required'));
      }
      const issuerSlug = str(args, 'issuerSlug');
      const actType = strArr(args, 'actType');
      const groupBy = (str(args, 'groupBy') ?? 'issuer') as MoAggGroupBy;
      const res = await issuerYearBreakdown(repo, coverage, {
        year: Math.floor(year),
        ...(issuerSlug !== undefined && { issuerSlug }),
        ...(actType !== undefined && { actType }),
        groupBy,
      });
      if (res.isErr()) return mcpToolError(MO_MCP_KINDS.aggregate, res.error);
      const { items, denominator, coverage: cov } = res.value;
      const dimension = { year: 'act year', issuer: 'issuer', act_type: 'act type' }[groupBy];
      return {
        ok: true,
        kind: MO_MCP_KINDS.aggregate,
        query: { year: Math.floor(year), issuerSlug, groupBy },
        items,
        item: { items, denominator, coverage: cov, confidence: 'deterministic' },
        summary:
          `Gazette issue year ${String(Math.floor(year))}. ${num(denominator)} publication${denominator === 1 ? '' : 's'} grouped by ${dimension}.` +
          (actType !== undefined && actType.length > 0 ? ' Act type filter applied.' : ''),
      };
    },
  };

  return [
    resolveMoFilter,
    findActPublications,
    getActGazetteTimeline,
    browseMoIssues,
    countMoPublicationsByIssuer,
  ];
};
