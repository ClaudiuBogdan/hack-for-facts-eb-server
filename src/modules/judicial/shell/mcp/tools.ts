/**
 * Judicial module — MCP tools (plan 08 §8). Each tool → the SAME usecase the
 * GraphQL resolver calls; output is the kernel `{ ok, kind, query?, link?,
 * item|items?, summary? }` object. Two families: discovery
 * (`resolve_judicial_filters`) + query.
 *
 * PRIVACY: every `item`/`items` here is a TYPED view model from the usecase layer
 * (JudicialCaseDetail / JudicialCompanyLitigation / JudicialLegalRef / aggregate
 * rows / ResolveHit) — NEVER a raw DB row. None carries a name beyond gated
 * company/public names. No tool returns party rows; person/unknown parties surface
 * ONLY as `personPartyCount` inside `get_judicial_case`. The leak audit (§12)
 * covers the MCP outputs.
 *
 * A3: handlers forward the ORIGINAL argument values (no Number/String coercion,
 * no flooring or clamping); null at an optional argument means absent; every
 * failure carries the typed `errorType` / `errorCode` beside its message.
 */

import { Decimal } from 'decimal.js';

import {
  mcpToolError,
  invalidInput,
  type ApiError,
  type CursorPageRequest,
  type FilterInput,
  type KernelMcpTool,
  type McpToolOutput,
} from '@/modules/shared/index.js';

import { companyLitigationLink, judicialCaseLink, judicialCaseloadLink } from './client-links.js';
import {
  JUDICIAL_MCP_KINDS,
  getCaseLegalReferencesInput,
  getCaseLineageInput,
  getCompanyLitigationInput,
  getCourtCaseloadInput,
  getJudicialCaseInput,
  getJudicialCourtInput,
  getJudicialDecisionBySourceInput,
  getJudicialDecisionInput,
  listCasesCitingActInput,
  listCompanyLitigationCasesInput,
  listJudicialCasesInput,
  listJudicialCourtsInput,
  listJudicialDecisionSubjectLinksInput,
  listJudicialDecisionsInput,
  listJudicialIssuingBodiesInput,
  resolveJudicialDecisionFiltersInput,
  resolveJudicialFiltersInput,
} from './io.js';
import {
  JUDICIAL_DECISION_PAGE_DEFAULT,
  JUDICIAL_MISSING_CASES_NOTE,
  isJudicialAggregateGroupBy,
  isJudicialDecisionPageSize,
  isJudicialDirectId,
} from '../../core/types.js';
import {
  getCaseDetail,
  getCaseLegalRefs,
  getCaseLineage,
  getCompanyLitigation,
  getCourtCaseload,
  getCourtTree,
  getDecision,
  getDecisionBySource,
  listCases,
  listCasesCitingAct,
  listCompanyLitigationCases,
  listCourts,
  listDecisionIssuingBodies,
  listDecisionSubjectLinks,
  listDecisions,
  resolveDecisionFilters,
  resolveJudicialFilters,
  type JudicialRepos,
} from '../../core/usecases.js';
import {
  CASE_FLAT_RULES,
  COURT_FLAT_RULES,
  DECISION_FLAT_RULES,
  DECISION_LINK_FLAT_RULES,
  flatToFilter,
} from '../filters/transport-input.js';
import { normalizeCompanyLitigationFilter } from '../repo/company-link-repo.js';

export interface JudicialMcpDeps {
  readonly repos: JudicialRepos;
  readonly clientBaseUrl: string;
  /** Whether the case list by legal act is offered; without it there is no such tool. */
  readonly casesByActEnabled?: boolean;
}

/** An optional argument: null and omitted are both absent; anything else as received. */
const optionalArg = (args: Record<string, unknown>, key: string): unknown => {
  const v = args[key];
  return v === null ? undefined : v;
};

/**
 * An optional STRING argument: absent when omitted, null or empty (the existing
 * empty-string meaning); a present non-string is a typed input error.
 */
const optionalString = (
  args: Record<string, unknown>,
  key: string
): { ok: true; value: string | undefined } | { ok: false; error: ApiError } => {
  const v = optionalArg(args, key);
  if (v === undefined || v === '') return { ok: true, value: undefined };
  if (typeof v !== 'string')
    return { ok: false, error: invalidInput(`${key} must be a string`, key) };
  return { ok: true, value: v };
};

/**
 * An optional DIRECT id argument: absent ONLY when omitted or null. A supplied
 * value (including the empty string) is never dropped: it must pass the exact
 * digit / int8 guard here, before any repo access, so a malformed id can never
 * silently fall back to the natural key.
 */
const optionalDirectId = (
  args: Record<string, unknown>,
  key: string
): { ok: true; value: string | undefined } | { ok: false; error: ApiError } => {
  const v = optionalArg(args, key);
  if (v === undefined) return { ok: true, value: undefined };
  if (!isJudicialDirectId(v)) {
    return {
      ok: false,
      error: invalidInput(
        `${key} must be a decimal digit string of at most 9223372036854775807`,
        key
      ),
    };
  }
  return { ok: true, value: v };
};

/** The typed failure envelope (message + errorType + aligned errorCode). */
const required = (kind: string, message: string, field: string): McpToolOutput =>
  mcpToolError(kind, invalidInput(message, field));
const n = (x: number): string => String(x);

/**
 * Build a kernel FilterInput for the case-aggregate bound args. The ORIGINAL
 * values are forwarded unchanged; the cases repo normalizes and validates them
 * (list shapes and member types, court levels, nonzero 32-bit years) before SQL.
 */
const aggregateFilter = (args: Record<string, unknown>): FilterInput => {
  const filter: Record<string, unknown> = {};
  for (const key of ['institutionCode', 'courtLevel', 'category'] as const) {
    const v = optionalArg(args, key);
    if (v !== undefined) filter[key] = { in: v };
  }
  const yearFrom = optionalArg(args, 'yearFrom');
  const yearTo = optionalArg(args, 'yearTo');
  if (yearFrom !== undefined || yearTo !== undefined) {
    filter['year'] = {
      between: {
        ...(yearFrom !== undefined && { from: yearFrom }),
        ...(yearTo !== undefined && { to: yearTo }),
      },
    };
  }
  return filter as FilterInput;
};

/**
 * The ORIGINAL page of a new case-family list tool (direct calls bypass Zod):
 * `first` an integer 1..50 (omitted/null = 20), never clamped; `after` a string.
 */
const pageOf = (
  args: Record<string, unknown>
): { ok: true; page: CursorPageRequest } | { ok: false; error: ApiError } => {
  const first = optionalArg(args, 'first') ?? JUDICIAL_DECISION_PAGE_DEFAULT;
  if (!isJudicialDecisionPageSize(first)) {
    return { ok: false, error: invalidInput('first must be an integer from 1 to 50', 'first') };
  }
  const after = optionalArg(args, 'after');
  if (after !== undefined && typeof after !== 'string') {
    return { ok: false, error: invalidInput('after must be a cursor string', 'after') };
  }
  return { ok: true, page: { first, ...(after !== undefined && { after }) } };
};

/** The optional `link`: present only when the client page shows exactly the result (see client-links.ts). */
const withLink = (link: string | null): { link?: string } => (link === null ? {} : { link });

/** Echo the arguments without the free-text `q` (discovery/search text is never echoed). */
const withoutQ = (args: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'q'));

const cursorMeta = (next: string | null): Readonly<Record<string, unknown>> => ({
  cursor: { next },
});

export const makeJudicialMcpTools = (deps: JudicialMcpDeps): readonly KernelMcpTool[] => {
  const { repos, clientBaseUrl } = deps;

  const resolveFilters: KernelMcpTool = {
    name: 'resolve_judicial_filters',
    title: 'Court and case filter lookup',
    description:
      'Matches court names, levels and case categories (categorii de dosare) to filters. Party names are withheld, so companyName returns no matches.',
    inputShape: resolveJudicialFiltersInput,
    async handler(args): Promise<McpToolOutput> {
      // The usecase validates dim / q / limit before any repo access.
      const dim = args['dim'];
      const res = await resolveJudicialFilters(repos, dim, args['q'], args['limit']);
      if (res.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.resolve, res.error);
      // PRIVACY (S1, codex P0): NEVER echo the raw query `q` back on the output —
      // for dim='companyName' a person-name query reflected into the envelope would
      // itself be a leak. The output carries ONLY matched dictionary values (which
      // are company/public by construction) + the dim + the match count.
      return {
        ok: true,
        kind: JUDICIAL_MCP_KINDS.resolve,
        query: { dim },
        items: res.value,
        summary: `Resolved to ${n(res.value.length)} ${String(dim)} value(s).`,
      };
    },
  };

  const getJudicialCase: KernelMcpTool = {
    name: 'get_judicial_case',
    title: 'Court case details',
    description: `One case (dosar) by ID or court code and case number, with hearings, appeals, party roles, legal references and possible links. Empty lineage means no match in the files held. No party names, legal forms or hearing outcomes. sourceOpenedAt depends on the source. asOf is the latest modification stored for that source. It cannot date an individual case or establish freshness. personPartyCount includes unknown parties. ${JUDICIAL_MISSING_CASES_NOTE}`,
    inputShape: getJudicialCaseInput,
    async handler(args): Promise<McpToolOutput> {
      const caseIdArg = optionalDirectId(args, 'caseId');
      if (!caseIdArg.ok) return mcpToolError(JUDICIAL_MCP_KINDS.caseDetail, caseIdArg.error);
      const institutionArg = optionalString(args, 'institutionCode');
      if (!institutionArg.ok)
        return mcpToolError(JUDICIAL_MCP_KINDS.caseDetail, institutionArg.error);
      const numberArg = optionalString(args, 'caseNumber');
      if (!numberArg.ok) return mcpToolError(JUDICIAL_MCP_KINDS.caseDetail, numberArg.error);
      const caseId = caseIdArg.value;
      const institutionCode = institutionArg.value;
      const caseNumber = numberArg.value;
      if (caseId === undefined && (institutionCode === undefined || caseNumber === undefined)) {
        return required(
          JUDICIAL_MCP_KINDS.caseDetail,
          'caseId or (institutionCode + caseNumber) is required',
          'caseId'
        );
      }
      const res = await getCaseDetail(repos, {
        ...(caseId !== undefined && { caseId }),
        ...(institutionCode !== undefined && { institutionCode }),
        ...(caseNumber !== undefined && { caseNumber }),
      });
      if (res.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.caseDetail, res.error);
      const detail = res.value;
      if (detail === null) {
        return {
          ok: true,
          kind: JUDICIAL_MCP_KINDS.caseDetail,
          query: args,
          summary: 'No matching case.',
        };
      }
      return {
        ok: true,
        kind: JUDICIAL_MCP_KINDS.caseDetail,
        query: { caseId, institutionCode, caseNumber },
        ...withLink(
          judicialCaseLink(clientBaseUrl, detail.case.institutionCode, detail.case.caseNumber)
        ),
        item: detail,
        summary: `Case ${detail.case.caseNumber} at ${detail.case.institutionCode}: ${detail.case.stageName ?? detail.case.stage ?? 'n/a'}, ${n(detail.hearings.length)} hearings, ${n(detail.personPartyCount)} parties classified as person or unknown (names withheld).`,
      };
    },
  };

  const getCourtCaseloadTool: KernelMcpTool = {
    name: 'get_court_caseload',
    title: 'Court caseloads',
    description: `Case counts (dosare) by court, category, level or year with denominator and coverage. Requires a court, level or period. Year means the session calendar year of the source-dependent sourceOpenedAt and can combine different source dates. ${JUDICIAL_MISSING_CASES_NOTE}`,
    inputShape: getCourtCaseloadInput,
    async handler(args): Promise<McpToolOutput> {
      const groupBy = args['groupBy'];
      if (!isJudicialAggregateGroupBy(groupBy)) {
        return required(
          JUDICIAL_MCP_KINDS.caseload,
          'groupBy must be one of court, category, year, courtLevel',
          'groupBy'
        );
      }
      const filter = aggregateFilter(args);
      const res = await getCourtCaseload(repos, groupBy, filter);
      if (res.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.caseload, res.error);
      const agg = res.value;
      return {
        ok: true,
        kind: JUDICIAL_MCP_KINDS.caseload,
        query: { groupBy, filter },
        ...withLink(
          judicialCaseloadLink(
            clientBaseUrl,
            {
              institutionCode: optionalArg(args, 'institutionCode'),
              courtLevel: optionalArg(args, 'courtLevel'),
              category: optionalArg(args, 'category'),
              yearFrom: optionalArg(args, 'yearFrom'),
              yearTo: optionalArg(args, 'yearTo'),
            },
            agg.denominator
          )
        ),
        items: agg.groups,
        item: agg,
        summary:
          agg.denominator === 0
            ? 'No cases match these filters.'
            : `${n(agg.groups.length)} ${groupBy} group(s); ${n(agg.denominator)} cases; ${new Decimal(agg.coverage).times(100).toFixed(0)}% have a recorded group value.`,
      };
    },
  };

  const getCompanyLitigationTool: KernelMcpTool = {
    name: 'get_company_litigation',
    title: 'Company litigation summary',
    description:
      'Litigation counts (litigii) by court level and source-dependent year for a CUI, with coverage. Zero means no published links matched. Other litigation is possible. Personal data is excluded.',
    inputShape: getCompanyLitigationInput,
    async handler(args): Promise<McpToolOutput> {
      const cuiArg = args['cui'];
      if (typeof cuiArg !== 'string' || cuiArg === '') {
        return required(JUDICIAL_MCP_KINDS.companyLitigation, 'cui is required', 'cui');
      }
      const cui = cuiArg;
      const filter = normalizeCompanyLitigationFilter({
        courtLevel: args['courtLevel'],
        category: args['category'],
        yearFrom: args['yearFrom'],
        yearTo: args['yearTo'],
      });
      if (filter.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.companyLitigation, filter.error);
      const res = await getCompanyLitigation(repos, cui, filter.value);
      if (res.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.companyLitigation, res.error);
      const s = res.value;
      return {
        ok: true,
        kind: JUDICIAL_MCP_KINDS.companyLitigation,
        query: {
          cui: s.cui,
          courtLevel: filter.value?.courtLevels,
          category: filter.value?.categories,
          yearFrom: filter.value?.yearFrom,
          yearTo: filter.value?.yearTo,
        },
        // The usecase's normalized CUI (`RO 14399840` reads as `14399840`), the one the client's profile route accepts;
        // a filtered summary is not what the profile's litigation band shows, so it gets no link.
        ...withLink(
          ['courtLevel', 'category', 'yearFrom', 'yearTo'].some(
            (key) => optionalArg(args, key) !== undefined
          )
            ? null
            : companyLitigationLink(clientBaseUrl, s.cui)
        ),
        item: s,
        summary: `Company ${s.cui}: ${n(s.caseCount)} published case links.${s.caveats.length > 0 ? ` ${s.caveats.join(' ')}` : ''}`,
      };
    },
  };

  const getCaseLegalReferencesTool: KernelMcpTool = {
    name: 'get_case_legal_references',
    title: 'Laws cited in a court case',
    description:
      'Stored citation tokens (legi citate) from the case object or hearing fields, with source and hearing anchors. Act identity and resolution fields are returned as stored, including nulls. Excludes solution_summary references.',
    inputShape: getCaseLegalReferencesInput,
    async handler(args): Promise<McpToolOutput> {
      const caseIdArg = args['caseId'];
      if (typeof caseIdArg !== 'string' || caseIdArg === '') {
        return required(JUDICIAL_MCP_KINDS.legalRefs, 'caseId is required', 'caseId');
      }
      const caseId = caseIdArg;
      // The usecase rejects a negative, malformed or overflowing id before SQL.
      const res = await getCaseLegalRefs(repos, caseId);
      if (res.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.legalRefs, res.error);
      const refs = res.value;
      const resolved = refs.filter((r) => r.resolutionStatus === 'unique').length;
      return {
        ok: true,
        kind: JUDICIAL_MCP_KINDS.legalRefs,
        query: { caseId },
        // No link: the client addresses a case by its court and number, which
        // this result does not carry; a numeric-id path would be a 404.
        items: refs,
        summary: `Case ${caseId} has ${n(refs.length)} legal citation(s) (${n(resolved)} uniquely resolved).`,
      };
    },
  };

  // ── API-04: thin tools over the SAME usecases (no new client deep links) ─────

  const listCourtsTool: KernelMcpTool = {
    name: 'list_judicial_courts',
    title: 'Court directory',
    description:
      'All matching Portal Just and ICCJ courts (instanțe) by level, county abbreviation, specialization or locality. The deprecated countySiruta alias also takes the county abbreviation.',
    inputShape: listJudicialCourtsInput,
    strictInput: true,
    async handler(args): Promise<McpToolOutput> {
      const res = await listCourts(repos, flatToFilter(COURT_FLAT_RULES, args));
      if (res.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.courts, res.error);
      return {
        ok: true,
        kind: JUDICIAL_MCP_KINDS.courts,
        query: withoutQ(args),
        items: res.value,
        meta: { count: res.value.length },
        summary: `${n(res.value.length)} court(s).`,
      };
    },
  };

  const getCourtTool: KernelMcpTool = {
    name: 'get_judicial_court',
    title: 'Court and subordinate courts',
    description: `One court (instanță) by exact institution code and its immediate subordinate courts. An unknown code returns no item. ${JUDICIAL_MISSING_CASES_NOTE}`,
    inputShape: getJudicialCourtInput,
    strictInput: true,
    async handler(args): Promise<McpToolOutput> {
      const code = args['institutionCode'];
      if (typeof code !== 'string' || code === '') {
        return required(JUDICIAL_MCP_KINDS.court, 'institutionCode is required', 'institutionCode');
      }
      const res = await getCourtTree(repos, code);
      if (res.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.court, res.error);
      if (res.value === null) {
        return {
          ok: true,
          kind: JUDICIAL_MCP_KINDS.court,
          query: { institutionCode: code },
          summary: 'No matching court.',
        };
      }
      return {
        ok: true,
        kind: JUDICIAL_MCP_KINDS.court,
        query: { institutionCode: code },
        item: res.value,
        summary: `Court ${code}: ${n(res.value.children.length)} direct child court(s).`,
      };
    },
  };

  const listCasesTool: KernelMcpTool = {
    name: 'list_judicial_cases',
    title: 'Court case list',
    description: `Latest known cases (dosare) by court, level, year or modification date. At least one bound is required. Year uses a source-dependent date. Pages default to 20 cases, most recently modified first. ${JUDICIAL_MISSING_CASES_NOTE}`,
    inputShape: listJudicialCasesInput,
    strictInput: true,
    async handler(args): Promise<McpToolOutput> {
      const sortArg = optionalArg(args, 'sort') ?? 'modifiedAt';
      if (sortArg !== 'modifiedAt' && sortArg !== 'openedAt') {
        return required(JUDICIAL_MCP_KINDS.cases, 'sort must be modifiedAt or openedAt', 'sort');
      }
      const dirArg = optionalArg(args, 'dir') ?? 'DESC';
      if (dirArg !== 'ASC' && dirArg !== 'DESC') {
        return required(JUDICIAL_MCP_KINDS.cases, 'dir must be ASC or DESC', 'dir');
      }
      const page = pageOf(args);
      if (!page.ok) return mcpToolError(JUDICIAL_MCP_KINDS.cases, page.error);
      const res = await listCases(repos, {
        filter: flatToFilter(CASE_FLAT_RULES, args),
        sort: sortArg,
        dir: dirArg === 'ASC' ? 'asc' : 'desc',
        page: page.page,
      });
      if (res.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.cases, res.error);
      const items = res.value.items.map((item) => item.node);
      return {
        ok: true,
        kind: JUDICIAL_MCP_KINDS.cases,
        query: withoutQ(args),
        items,
        meta: cursorMeta(res.value.next),
        summary: `${n(items.length)} case(s)${res.value.next === null ? '' : '; more available (meta.cursor.next)'}.`,
      };
    },
  };

  const getCaseLineageTool: KernelMcpTool = {
    name: 'get_case_lineage',
    title: 'Possible links between court cases',
    description:
      'Candidate links (dosare conexe) in either direction for one case. A null toCaseId means unresolved. These links are unconfirmed. An empty list means no match in the files held. Other courts may have the case.',
    inputShape: getCaseLineageInput,
    strictInput: true,
    async handler(args): Promise<McpToolOutput> {
      const caseId = args['caseId'];
      if (typeof caseId !== 'string' || caseId === '') {
        return required(JUDICIAL_MCP_KINDS.lineage, 'caseId is required', 'caseId');
      }
      const res = await getCaseLineage(repos, caseId);
      if (res.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.lineage, res.error);
      return {
        ok: true,
        kind: JUDICIAL_MCP_KINDS.lineage,
        query: { caseId },
        items: res.value,
        meta: { count: res.value.length },
        summary: `Case ${caseId}: ${n(res.value.length)} lineage candidate edge(s).`,
      };
    },
  };

  const listCompanyCasesTool: KernelMcpTool = {
    name: 'list_company_litigation_cases',
    title: 'Company litigation cases',
    description:
      'Paged court cases (dosare) linked to a company CUI by published links only, with optional court level, category and year filters. Ordered by case ID.',
    inputShape: listCompanyLitigationCasesInput,
    strictInput: true,
    async handler(args): Promise<McpToolOutput> {
      const cui = args['cui'];
      if (typeof cui !== 'string' || cui === '') {
        return required(JUDICIAL_MCP_KINDS.companyCases, 'cui is required', 'cui');
      }
      const filter = normalizeCompanyLitigationFilter({
        courtLevel: args['courtLevel'],
        category: args['category'],
        yearFrom: args['yearFrom'],
        yearTo: args['yearTo'],
      });
      if (filter.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.companyCases, filter.error);
      const page = pageOf(args);
      if (!page.ok) return mcpToolError(JUDICIAL_MCP_KINDS.companyCases, page.error);
      const res = await listCompanyLitigationCases(repos, cui, page.page, filter.value);
      if (res.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.companyCases, res.error);
      return {
        ok: true,
        kind: JUDICIAL_MCP_KINDS.companyCases,
        query: { cui },
        items: res.value.items,
        meta: cursorMeta(res.value.next),
        summary: `Company ${cui}: ${n(res.value.items.length)} published case link(s) on this page.`,
      };
    },
  };

  const listCasesCitingActTool: KernelMcpTool = {
    name: 'list_cases_citing_act',
    title: 'Court cases citing a law',
    description:
      'Paged references to one legal act (lege citată) by reference ID. Each row represents a citation, so cases can repeat. Excludes solution_summary references.',
    inputShape: listCasesCitingActInput,
    strictInput: true,
    async handler(args): Promise<McpToolOutput> {
      const targetActId = args['targetActId'];
      if (typeof targetActId !== 'string' || targetActId === '') {
        return required(JUDICIAL_MCP_KINDS.citingAct, 'targetActId is required', 'targetActId');
      }
      const page = pageOf(args);
      if (!page.ok) return mcpToolError(JUDICIAL_MCP_KINDS.citingAct, page.error);
      const res = await listCasesCitingAct(repos, targetActId, page.page);
      if (res.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.citingAct, res.error);
      const items = res.value.items.map((item) => item.node);
      return {
        ok: true,
        kind: JUDICIAL_MCP_KINDS.citingAct,
        query: { targetActId },
        items,
        meta: cursorMeta(res.value.next),
        summary: `${n(items.length)} stored citation row(s) for act ${targetActId} on this page.`,
      };
    },
  };

  const listIssuingBodiesTool: KernelMcpTool = {
    name: 'list_judicial_issuing_bodies',
    title: 'Judicial decision issuers',
    description:
      'Complete list of issuing authorities (organe emitente) for stored decisions, ordered by key. Keys come from the current data.',
    inputShape: listJudicialIssuingBodiesInput,
    strictInput: true,
    async handler(): Promise<McpToolOutput> {
      const res = await listDecisionIssuingBodies(repos);
      if (res.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.issuingBodies, res.error);
      return {
        ok: true,
        kind: JUDICIAL_MCP_KINDS.issuingBodies,
        items: res.value,
        meta: { count: res.value.length },
        summary: `${n(res.value.length)} issuing bod(ies).`,
      };
    },
  };

  const listDecisionsTool: KernelMcpTool = {
    name: 'list_judicial_decisions',
    title: 'Public judicial decisions',
    description:
      'Public decisions (hotărâri) by exact source system or issuing body. Filters include decision number, kind, outcome, ECLI, application number, stored year and missing fields. Descending ID order has no chronological meaning.',
    inputShape: listJudicialDecisionsInput,
    strictInput: true,
    async handler(args): Promise<McpToolOutput> {
      const res = await listDecisions(repos, {
        filter: flatToFilter(DECISION_FLAT_RULES, args),
        first: args['first'],
        after: args['after'],
      });
      if (res.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.decisions, res.error);
      const items = res.value.items.map((item) => item.node);
      return {
        ok: true,
        kind: JUDICIAL_MCP_KINDS.decisions,
        query: args,
        items,
        meta: cursorMeta(res.value.next),
        summary: `${n(items.length)} stored decision(s)${res.value.next === null ? '' : '; more available (meta.cursor.next)'}.`,
      };
    },
  };

  const getDecisionTool: KernelMcpTool = {
    name: 'get_judicial_decision',
    title: 'Judicial decision by ID',
    description:
      'One public decision (hotărâre judecătorească) by internal decisionId, a signed 64-bit integer in canonical decimal text. An unknown ID returns no item.',
    inputShape: getJudicialDecisionInput,
    strictInput: true,
    async handler(args): Promise<McpToolOutput> {
      const res = await getDecision(repos, args['decisionId']);
      if (res.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.decision, res.error);
      const query = { decisionId: args['decisionId'] };
      if (res.value === null) {
        return {
          ok: true,
          kind: JUDICIAL_MCP_KINDS.decision,
          query,
          summary: 'No matching decision.',
        };
      }
      return {
        ok: true,
        kind: JUDICIAL_MCP_KINDS.decision,
        query,
        item: res.value,
        summary: `Decision ${res.value.decisionId} (${res.value.sourceSystem}).`,
      };
    },
  };

  const getDecisionBySourceTool: KernelMcpTool = {
    name: 'get_judicial_decision_by_source',
    title: 'Judicial decision by source reference',
    description:
      'One public decision (hotărâre) by exact sourceSystem and sourceRef, including whitespace. This lookup excludes ECLI and application numbers.',
    inputShape: getJudicialDecisionBySourceInput,
    strictInput: true,
    async handler(args): Promise<McpToolOutput> {
      const res = await getDecisionBySource(repos, args['sourceSystem'], args['sourceRef']);
      if (res.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.decision, res.error);
      const query = { sourceSystem: args['sourceSystem'], sourceRef: args['sourceRef'] };
      if (res.value === null) {
        return {
          ok: true,
          kind: JUDICIAL_MCP_KINDS.decision,
          query,
          summary: 'No matching decision.',
        };
      }
      return {
        ok: true,
        kind: JUDICIAL_MCP_KINDS.decision,
        query,
        item: res.value,
        summary: `Decision ${res.value.decisionId} (${res.value.sourceSystem}).`,
      };
    },
  };

  const listDecisionLinksTool: KernelMcpTool = {
    name: 'list_judicial_decision_subject_links',
    title: 'Court decision links to cases and entities',
    description:
      'Links to companies, public bodies, cases, contracts or notices in descending link ID order. Exactly one anchor, either decisionId or subjectKind with exact subjectRef. The API does no identity resolution. Recorded status labels cannot verify a link.',
    inputShape: listJudicialDecisionSubjectLinksInput,
    strictInput: true,
    async handler(args): Promise<McpToolOutput> {
      const res = await listDecisionSubjectLinks(repos, {
        filter: flatToFilter(DECISION_LINK_FLAT_RULES, args),
        first: args['first'],
        after: args['after'],
      });
      if (res.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.decisionLinks, res.error);
      const items = res.value.items.map((item) => item.node);
      return {
        ok: true,
        kind: JUDICIAL_MCP_KINDS.decisionLinks,
        query: args,
        items,
        meta: cursorMeta(res.value.next),
        summary: `${n(items.length)} stored link row(s)${res.value.next === null ? '' : '; more available (meta.cursor.next)'}.`,
      };
    },
  };

  const resolveDecisionFiltersTool: KernelMcpTool = {
    name: 'resolve_judicial_decision_filters',
    title: 'Judicial decision filter lookup',
    description:
      'Available issuing bodies, source systems, subject kinds and validation status labels (stări de validare) for decisions. Recorded statuses imply no approval.',
    inputShape: resolveJudicialDecisionFiltersInput,
    strictInput: true,
    async handler(args): Promise<McpToolOutput> {
      const dim = args['dim'];
      const res = await resolveDecisionFilters(repos, dim, args['q'], args['limit']);
      if (res.isErr()) return mcpToolError(JUDICIAL_MCP_KINDS.resolve, res.error);
      // The query text is never echoed (same rule as resolve_judicial_filters).
      return {
        ok: true,
        kind: JUDICIAL_MCP_KINDS.resolve,
        query: { dim },
        items: res.value,
        summary: `Resolved to ${n(res.value.length)} ${String(dim)} value(s).`,
      };
    },
  };

  return [
    resolveFilters,
    getJudicialCase,
    getCourtCaseloadTool,
    getCompanyLitigationTool,
    getCaseLegalReferencesTool,
    listCourtsTool,
    getCourtTool,
    listCasesTool,
    getCaseLineageTool,
    listCompanyCasesTool,
    ...(deps.casesByActEnabled === true ? [listCasesCitingActTool] : []),
    listIssuingBodiesTool,
    listDecisionsTool,
    getDecisionTool,
    getDecisionBySourceTool,
    listDecisionLinksTool,
    resolveDecisionFiltersTool,
  ];
};
