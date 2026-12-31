/**
 * Procurement module — MCP tools (plan §8). Each tool → the SAME usecase the
 * GraphQL resolver calls; output is the kernel `{ ok, kind, query?, link?, item|
 * items, summary }` shape. Every aggregate carries the grain + the gate caveats.
 * PII-free (procurement has none). The DA search tool's filter is REQUIRED +
 * runtime-validated (the selective-filter rule, §3a(1)).
 */

import { ok } from 'neverthrow';
import { z } from 'zod';

import {
  GRAPHQL_ERROR_CODE,
  disclosureKeyOf,
  invalidInput,
  isWithheldOrganizationIdentifier,
  mcpShapeIssue,
  normalizeCui,
  type ApiError,
  type FilterInput,
  type KernelMcpTool,
  type McpToolOutput,
  type SupplierDisclosurePort,
} from '@/modules/shared/index.js';

import { parseAnalysisScope, type AnalysisScope } from '../../core/analysis-scope.js';
import {
  analysisBreakdown,
  analysisConcentration,
  analysisRecords,
  analysisSeries,
  analysisStats,
  type AnalysisBreakdownBlock,
  type AnalysisConcentrationBlock,
  type AnalysisSeriesBlock,
  type AnalysisStatsBlock,
} from '../../core/analysis-usecases.js';
import {
  ANALYSIS_GRAINS,
  BREAKDOWN_DIMENSIONS,
  MEASURE_IDS,
  PROCUREMENT_GRAIN_NOTE,
  FRAMEWORK_ROLE_FILTERS,
  RECORD_KINDS,
  SERIES_BUCKETS,
  type BreakdownDimension,
  type MeasureId,
  type SeriesBucket,
  VALUE_STATES,
} from '../../core/constants.js';
import { publicPartyName } from '../../core/free-text-rule.js';
import { resolveCpv, searchContracts, searchDirectAcquisitions } from '../../core/usecases.js';
import { withDisplayTitles } from '../records-display.js';

import type {
  AnalysisRepo,
  BreakdownRanking,
  DaSupplierNamesPort,
  ProcurementRepo,
} from '../../core/ports.js';
import type { SupplierClearancePort } from '../../core/supplier-naming.js';

export interface ProcurementMcpDeps {
  readonly repo: ProcurementRepo;
  readonly analysis: AnalysisRepo;
  readonly clientBaseUrl: string;
  /** Site-wide D6 (bucket kinds, no withheld code echoed); absent means not enforced. */
  readonly supplierDisclosure?: SupplierDisclosurePort;
  /** The D6-gated names of DA supplier buckets (PROC-B51G). */
  readonly daSupplierNames?: DaSupplierNamesPort;
  /** PROC-DG0B: the names view's clearance (scope echo); absent, no supplier code is echoed. */
  readonly supplierClearance?: SupplierClearancePort;
}

/** The party fields a legacy record item carries (procedures have no supplier). */
interface PartyFields {
  readonly authorityCui?: string | null;
  readonly authorityName?: string | null;
  readonly supplierCui?: string | null;
  readonly supplierName?: string | null;
}

/**
 * A record item's parties as served: an identifier the platform withholds (CNP-shaped, kernel
 * P0 containment) and a name that may carry a personal numeric code never leave the tool, as on
 * the GraphQL party block. The rest of the item is unchanged.
 */
export const withServedParties = <T extends PartyFields>(
  item: T
): Omit<T, keyof PartyFields> & PartyFields => {
  const code = (cui: string | null | undefined): string | null =>
    cui !== undefined && cui !== null && !isWithheldOrganizationIdentifier(cui) ? cui : null;
  return {
    ...item,
    ...(item.authorityCui !== undefined && { authorityCui: code(item.authorityCui) }),
    ...(item.authorityName !== undefined && { authorityName: publicPartyName(item.authorityName) }),
    ...(item.supplierCui !== undefined && { supplierCui: code(item.supplierCui) }),
    ...(item.supplierName !== undefined && { supplierName: publicPartyName(item.supplierName) }),
  };
};

/**
 * The `aggregate_procurement` scope shape — field names MUST equal the SDL
 * `ProcurementAnalysisScopeInput` fields and the core `SCOPE_FIELDS` (the
 * surface-parity test asserts all three). Exported for that test.
 */
export const ANALYSIS_SCOPE_ZOD_SHAPE = {
  authorityCui: z.string().optional(),
  supplierCui: z.string().optional(),
  cpvDivision: z
    .string()
    .optional()
    .describe('2-digit CPV division (at most ONE CPV level per scope).'),
  cpvGroup: z
    .string()
    .optional()
    .describe('Canonical 8-digit CPV group code, XXY00000 with Y≠0 (one CPV level per scope).'),
  cpvClass: z
    .string()
    .optional()
    .describe('Canonical 8-digit CPV class code, XXXY0000 with Y≠0 (one CPV level per scope).'),
  cpvCategory: z
    .string()
    .optional()
    .describe('Canonical 8-digit CPV category code, XXXXY000 with Y≠0 (one CPV level per scope).'),
  cpvCode: z.string().optional().describe('8-digit CPV code (at most ONE CPV level per scope).'),
  buyerCounty: z.string().optional().describe('Buyer registered-office county code.'),
  buyerRegion: z.string().optional(),
  buyerSiruta: z
    .string()
    .optional()
    .describe('Buyer registered-office territorial SIRUTA (UAT natural key).'),
  supplierCounty: z.string().optional().describe('Supplier registered-office county code.'),
  supplierRegion: z.string().optional(),
  supplierSiruta: z
    .string()
    .optional()
    .describe('Supplier registered-office territorial SIRUTA (UAT natural key).'),
  status: z.string().optional(),
  procedureType: z.string().optional(),
  recordKind: z
    .enum(RECORD_KINDS)
    .optional()
    .describe('Contract grain only: award record vs framework umbrella.'),
  frameworkRole: z
    .enum(FRAMEWORK_ROLE_FILTERS)
    .optional()
    .describe(
      'Contract scope. Default awards include ordinary contracts and call-offs on the money build, standalone or unstamped on legacy. framework_ceiling selects agreement limits. all includes both bases.'
    ),
  grain: z
    .enum(ANALYSIS_GRAINS)
    .optional()
    .describe(
      'Records require scope.grain (contract or direct_acquisition). Stats default to all supported grains.'
    ),
  from: z.string().optional().describe('YYYY-MM, inclusive (XOR year).'),
  to: z.string().optional().describe('YYYY-MM, inclusive (XOR year).'),
  year: z.number().int().optional(),
  q: z
    .string()
    .optional()
    .describe('Free-text title filter on aggregates (title coverage is partial per grain).'),
  valueMin: z
    .number()
    .optional()
    .describe('Awarded-value lower bound, RON (restricts to accepted-value rows in range).'),
  valueMax: z
    .number()
    .optional()
    .describe('Awarded-value upper bound, RON (restricts to accepted-value rows in range).'),
} as const;

const AWARDED_NOTE =
  'Read awarded value, not payments, for awards. Estimates, framework ceilings and modification-adjusted amounts are separate measures.';
/** Direct acquisitions on release 1 sum the counted value, not the awarded value. */
const COUNTED_NOTE =
  'Direct-acquisition amounts are the counted value, lei excluding VAT (release 1), not payments.';
const moneyNote = (envelopes: readonly { caveats: readonly string[] }[]): string =>
  envelopes.some((e) => e.caveats.some((c) => c.includes('counted value')))
    ? `${AWARDED_NOTE} ${COUNTED_NOTE}`
    : AWARDED_NOTE;

const strArg = (args: Record<string, unknown>, key: string): string => {
  const v = args[key];
  return typeof v === 'string' ? v : '';
};
const intArg = (args: Record<string, unknown>, key: string, dflt: number): number => {
  const v = args[key];
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.floor(n) : dflt;
};
// Scope and build apply to every shape.
const ANALYSIS_FIELDS = {
  stats: [],
  series: ['bucket', 'measure'],
  breakdown: ['dimension', 'topN', 'rankBy'],
  concentration: ['basis'],
  records: ['page', 'pageSize', 'sort'],
} as const;

const optStr = (args: Record<string, unknown>, key: string): string | undefined => {
  const v = args[key];
  return typeof v === 'string' && v !== '' ? v : undefined;
};
const errorOut = (kind: string, error: ApiError): McpToolOutput => ({
  ok: false,
  kind: error.type === 'Timeout' ? 'timeout' : kind,
  errorType: error.type,
  errorCode: GRAPHQL_ERROR_CODE[error.type],
  error: error.message,
  ...(error.type === 'ServiceUnavailable' &&
    error.retryAfterSeconds !== undefined && { retryAfterSeconds: error.retryAfterSeconds }),
});
const errorFrom = (kind: string, error: ApiError): McpToolOutput => errorOut(kind, error);
const invalidOut = (kind: string, message: string, field?: string): McpToolOutput =>
  errorOut(kind, invalidInput(message, field));
const n = (x: number): string => String(x);

// Analytics uses a separate published record population. Link only shared filters; a
// supplier argument can be withheld, and never belongs in an outgoing address here.
const recordsBrowseLink = (
  base: string,
  kind: 'contracte' | 'directe',
  args: Record<string, unknown>
): string | undefined => {
  if (
    ['supplierCui', 'uniqueCode', 'valueState', 'minValueRon'].some(
      (key) => optStr(args, key) !== undefined
    )
  )
    return undefined;
  const query = new URLSearchParams({ tip: kind, dupa: 'inregistrari' });
  if (typeof args['year'] === 'number') query.set('perioada', String(args['year']));
  const buyer = optStr(args, 'authorityCui');
  if (buyer !== undefined) {
    const code = normalizeCui(buyer);
    if (code === null || !/^[1-9][0-9]{0,9}$/u.test(code)) return undefined;
    query.set('cumparator', code);
  }
  const division = optStr(args, 'cpvDivision');
  if (division !== undefined) {
    if (!/^[0-9]{2}$/u.test(division)) return undefined;
    query.set('cpv', division);
  }
  return `${base}/procurement/analytics?${query.toString()}`;
};

/** The party-code argument holding a person's code (never a lookup key, never echoed), if any. */
const personCodeField = (args: Record<string, unknown>): string | undefined =>
  ['authorityCui', 'supplierCui'].find((field) => {
    const raw = strArg(args, field);
    return raw !== '' && isWithheldOrganizationIdentifier(normalizeCui(raw) ?? raw);
  });

export const makeProcurementMcpTools = (deps: ProcurementMcpDeps): readonly KernelMcpTool[] => {
  const { repo, analysis, clientBaseUrl } = deps;
  const disclosure = deps.supplierDisclosure;
  const analysisDeps = {
    analysisRepo: analysis,
    ...(disclosure !== undefined && { supplierDisclosure: disclosure }),
    ...(deps.daSupplierNames !== undefined && { daSupplierNames: deps.daSupplierNames }),
    ...(deps.supplierClearance !== undefined && { supplierClearance: deps.supplierClearance }),
  };
  /** The dated D6 keys an answer's DA envelopes were served under. */
  const daKeysOf = (output: McpToolOutput): readonly string[] => {
    const meta = output.meta as { envelopes?: readonly { disclosureKey?: unknown }[] } | undefined;
    return (meta?.envelopes ?? []).flatMap((envelope) =>
      typeof envelope.disclosureKey === 'string' ? [envelope.disclosureKey] : []
    );
  };

  /**
   * The answer's FINAL D6 check (a fresh load), run after the whole answer is
   * built. The scope's supplier is echoed, and the answer served as read, only
   * when that check lists the supplier public AND comes from the very publication
   * every DA envelope is keyed by, AND the names view clears it (PROC-DG0B). Otherwise the answer is not trusted (a publish
   * may have withheld the supplier after its rows were read, or the echo would
   * not match the key): it is re-read ONCE (the whole-page rule) and the supplier
   * echoed as withheld. The re-read starts after this check, so its own D6
   * decisions read a publication at least as new. A check that cannot be read refuses the answer
   * (PROC-GK3G): it says nothing about the supplier.
   */
  const finalChecked = async (
    scope: AnalysisScope,
    shape: string,
    run: () => Promise<McpToolOutput>
  ): Promise<McpToolOutput> => {
    const first = await run();
    if (!first.ok || disclosure?.enforced !== true || scope.supplierCui === undefined) return first;
    const code = scope.supplierCui;
    const codes = await disclosure.publicSupplierCodes({ fresh: true });
    if (codes.isErr()) return errorFrom(`analysis_${shape}`, codes.error);
    // PROC-DG0B: and the names view clears it, as the answer's own canonicalScope requires.
    const cleared =
      deps.supplierClearance === undefined
        ? ok<ReadonlySet<string>, ApiError>(new Set())
        : await deps.supplierClearance.clearedSupplierCodes([code]);
    if (cleared.isErr()) return errorFrom(`analysis_${shape}`, cleared.error);
    if (
      codes.value.has(code) &&
      daKeysOf(first).every((key) => key === disclosureKeyOf(codes.value)) &&
      cleared.value.has(code)
    )
      return first;
    const again = await run();
    return again.ok
      ? { ...again, query: { scope: { ...scope, supplierCui: 'withheld' }, shape } }
      : again;
  };

  // ── (1) discovery ──────────────────────────────────────────────────────────
  const resolveFilter: KernelMcpTool = {
    name: 'resolve_procurement_filter',
    title: 'CPV division lookup',
    description:
      'Matches a procurement category or CPV label to a two-digit division. Names of buyers, suppliers and regions are outside this lookup.',
    strictInput: true,
    inputShape: {
      dim: z.enum(['cpvDivision', 'cpv']).describe('Which procurement-owned dimension to resolve.'),
      q: z.string().describe('The free-text query (label or code prefix).'),
      limit: z.number().int().min(1).max(50).optional().describe('Max hits (default 10).'),
    },
    async handler(args): Promise<McpToolOutput> {
      const q = strArg(args, 'q');
      const res = await resolveCpv(repo, q, intArg(args, 'limit', 10));
      if (res.isErr()) return errorFrom('resolution', res.error);
      const lowConf = res.value.some((m) => m.level === 'code');
      return {
        ok: true,
        kind: 'resolution',
        query: { dim: strArg(args, 'dim'), q },
        items: res.value,
        summary:
          `Found ${n(res.value.length)} CPV match(es) for «${q}».` +
          (lowConf
            ? ' (8-digit code matches are low-confidence; prefer the 2-digit division.)'
            : ''),
      };
    },
  };

  // ── (2) query / rank ────────────────────────────────────────────────────────
  const searchContractsTool: KernelMcpTool = {
    name: 'search_procurement_contracts',
    title: 'SEAP contract search',
    description:
      'First page of supplier-level SEAP procurement contracts (contracte) by buyer or supplier CUI, CPV division, year, value state or minimum comparable RON. Canonical records by default. Includes how values were resolved, without totals.',
    strictInput: true,
    inputShape: {
      authorityCui: z.string().optional(),
      supplierCui: z.string().optional(),
      cpvDivision: z.string().optional().describe('2-digit CPV division.'),
      minValueRon: z.string().optional().describe('Decimal string (resolved comparable value).'),
      valueState: z
        .enum(VALUE_STATES)
        .optional()
        .describe('Value-model state filter; accepted states carry a comparable value.'),
      year: z.number().int().optional(),
      first: z.number().int().min(1).max(100).optional(),
    },
    async handler(args): Promise<McpToolOutput> {
      const person = personCodeField(args);
      if (person !== undefined) {
        return invalidOut('contract_list', `${person} is not an organization identifier`, person);
      }
      const filter = buildContractFilter(args);
      const res = await searchContracts(repo, filter, { first: intArg(args, 'first', 20) });
      if (res.isErr()) return errorFrom('contract_list', res.error);
      const link = recordsBrowseLink(clientBaseUrl, 'contracte', args);
      return {
        ok: true,
        kind: 'contract_list',
        query: filter,
        ...(link !== undefined && { link, meta: { linkScope: 'related_published_records' } }),
        items: res.value.items.map(withServedParties),
        summary: `${n(res.value.items.length)} contract(s)${res.value.next !== null ? ' (more available)' : ''}.`,
      };
    },
  };

  const searchDaTool: KernelMcpTool = {
    name: 'search_procurement_direct_acquisitions',
    title: 'SEAP direct acquisition search',
    description:
      'First page of SEAP catalog purchases by buyer or supplier CUI, CPV division, portal code or year. No totals.',
    strictInput: true,
    inputShape: {
      authorityCui: z.string().optional(),
      supplierCui: z.string().optional(),
      cpvDivision: z.string().optional(),
      uniqueCode: z.string().optional(),
      valueState: z.enum(VALUE_STATES).optional().describe('Value-model state filter.'),
      year: z.number().int().optional(),
      first: z.number().int().min(1).max(100).optional(),
    },
    async handler(args): Promise<McpToolOutput> {
      const person = personCodeField(args);
      if (person !== undefined) {
        return invalidOut('da_list', `${person} is not an organization identifier`, person);
      }
      const filter = buildDaFilter(args);
      const res = await searchDirectAcquisitions(repo, filter, {
        first: intArg(args, 'first', 20),
      });
      if (res.isErr()) return errorFrom('da_list', res.error);
      const link = recordsBrowseLink(clientBaseUrl, 'directe', args);
      return {
        ok: true,
        kind: 'da_list',
        // Under D6 a supplier code is never echoed back: it may name a person.
        query:
          disclosure?.enforced === true
            ? Object.fromEntries(Object.entries(filter).filter(([key]) => key !== 'supplierCui'))
            : filter,
        ...(link !== undefined && { link }),
        items: res.value.items.map(withServedParties),
        // D6: the key the page was served under (docs 10, monotonic keys).
        meta: {
          ...(link !== undefined && { linkScope: 'related_published_records' }),
          disclosureKey:
            res.value.disclosureKey ?? (disclosure?.enforced === true ? 'unavailable' : 'off'),
        },
        summary: `${n(res.value.items.length)} direct acquisition(s)${res.value.next !== null ? ' (more available)' : ''}.`,
      };
    },
  };

  // ── the analysis surface (design §5.5 — one tool, four shapes) ──────────────

  /** Deduped caveats across per-grain envelopes, for the human summary tail. */
  const caveatTail = (envelopes: readonly { caveats: readonly string[] }[]): string => {
    const caveats = [...new Set(envelopes.flatMap((e) => e.caveats))];
    return caveats.length > 0 ? ` (${caveats.join('; ')})` : '';
  };

  /** The scope is echoed as asked; `finalChecked` replaces a supplier D6 withholds. */
  const analysisOutput = (
    shape: string,
    scope: AnalysisScope,
    items: readonly unknown[],
    envelopes: readonly { caveats: readonly string[] }[],
    moneyShown: boolean,
    headline: string
  ): McpToolOutput => {
    return {
      ok: true,
      kind: `analysis_${shape}`,
      query: { scope, shape },
      items,
      meta: { envelopes },
      summary:
        headline +
        (moneyShown ? ` ${moneyNote(envelopes)}` : '') +
        ` ${PROCUREMENT_GRAIN_NOTE}` +
        caveatTail(envelopes),
    };
  };

  const aggregateProcurement: KernelMcpTool = {
    name: 'aggregate_procurement',
    title: 'Procurement analytics',
    description:
      'Procurement statistics, time series, breakdowns by supplier (achiziții pe furnizori) or other dimensions, concentration and records for one scope. The build pins the analysis and defines supported combinations. Awarded, counted, estimated, ceiling and adjusted values have separate bases. None establishes payment.',
    strictInput: true,
    inputShape: {
      scope: z.object(ANALYSIS_SCOPE_ZOD_SHAPE).strict().optional(),
      shape: z.enum(['stats', 'series', 'breakdown', 'concentration', 'records']),
      build: z
        .string()
        .optional()
        .describe(
          'An analysis build to pin (a buildId an earlier answer carried); refused when it is no longer the active build.'
        ),
      sort: z
        .enum(['date_desc', 'date_asc', 'value_desc', 'value_asc'])
        .optional()
        .describe('For shape=records; default date_desc.'),
      page: z.number().optional().describe('For shape=records; 1-based, default 1.'),
      pageSize: z.number().optional().describe('For shape=records; default 25, max 100.'),
      dimension: z.enum(BREAKDOWN_DIMENSIONS).optional().describe('Required for shape=breakdown.'),
      bucket: z.enum(SERIES_BUCKETS).optional().describe('For shape=series; default month.'),
      measure: z
        .enum(MEASURE_IDS)
        .optional()
        .describe(
          'Series measure. For a ceiling-only contract selection, valueCeilingSum is the framework limit. distinctSuppliers and distinctAuthorities also count parties of refused or expired direct purchases; the distinctCounted measures do not.'
        ),
      // Core owns the shared integer/range contract so GraphQL and MCP return
      // the same InvalidInput category/message for explicit numeric values.
      topN: z.number().optional(),
      basis: z.enum(['count', 'value']).optional().describe('For concentration; default count.'),
      rankBy: z
        .enum(['count', 'value', 'countedCount'])
        .optional()
        .describe(
          'Breakdown ranking. Mixed awards and ceilings use counts. Otherwise the default is value where available. count ranks by every record, refused and expired direct purchases included; countedCount, on direct acquisitions only, by the counted ones.'
        ),
    },
    async handler(args): Promise<McpToolOutput> {
      const scopeR = parseAnalysisScope(args['scope'] as Record<string, unknown> | undefined);
      if (scopeR.isErr()) return errorFrom('analysis', scopeR.error);
      const scope = scopeR.value;
      const shape = strArg(args, 'shape');
      // Generic clients restate the first page even for unpaged results.
      // Later pages, page sizes and sort orders always carry intent.
      const issue = mcpShapeIssue(
        args['page'] === 1 ? { ...args, page: undefined } : args,
        shape,
        ANALYSIS_FIELDS
      );
      if (issue !== null) return invalidOut('analysis', issue.message, issue.field);
      const answer = async (): Promise<McpToolOutput> => {
        const topNValue = args['topN'];
        const topN = typeof topNValue === 'number' ? topNValue : undefined;
        const rankBy = optStr(args, 'rankBy') as BreakdownRanking | undefined;
        const build = optStr(args, 'build');
        const pin = build === undefined ? {} : { build };

        if (shape === 'stats') {
          const res = await analysisStats(analysisDeps, { scope, ...pin });
          if (res.isErr()) return errorFrom('analysis_stats', res.error);
          const blocks: readonly AnalysisStatsBlock[] = res.value.blocks;
          return analysisOutput(
            'stats',
            scope,
            blocks,
            blocks.map((b) => b.meta),
            blocks.some(
              (b) =>
                b.valueAwardedSum !== null ||
                b.valueEstimatedSum !== null ||
                (b.valueCeilingSum !== null && b.grain !== 'contract') ||
                b.valueModAdjustedSum !== null
            ),
            blocks.length === 1 && blocks[0]?.contractAmounts !== undefined
              ? 'Ordinary awards, call-offs and framework limits in lei, separately.'
              : `${n(blocks.length)} per-grain stats block(s).`
          );
        }

        if (shape === 'series') {
          const measure = optStr(args, 'measure') as MeasureId | undefined;
          if (measure === undefined)
            return invalidOut('analysis_series', "shape 'series' requires a measure", 'measure');
          const bucket = (optStr(args, 'bucket') ?? 'month') as SeriesBucket;
          const res = await analysisSeries(analysisDeps, { scope, bucket, measure, ...pin });
          if (res.isErr()) return errorFrom('analysis_series', res.error);
          const blocks: readonly AnalysisSeriesBlock[] = res.value;
          return analysisOutput(
            'series',
            scope,
            blocks,
            blocks.map((b) => b.meta),
            blocks.some(
              (b) =>
                b.meta.valueBasis !== null &&
                !(b.grain === 'contract' && b.meta.valueBasis === 'ceiling') &&
                b.points.length > 0
            ),
            blocks.length === 1 && blocks[0]?.meta.answerability === 'abstained'
              ? 'Series unavailable.'
              : `${n(blocks.length)} per-grain ${blocks[0]?.measure ?? measure} series (${bucket} buckets).`
          );
        }

        if (shape === 'breakdown') {
          const dimension = optStr(args, 'dimension') as BreakdownDimension | undefined;
          if (dimension === undefined) {
            return invalidOut(
              'analysis_breakdown',
              "shape 'breakdown' requires a dimension",
              'dimension'
            );
          }
          const res = await analysisBreakdown(analysisDeps, {
            scope,
            dimension,
            ...(topN !== undefined && { topN }),
            ...(rankBy !== undefined && { rankBy }),
            ...pin,
          });
          if (res.isErr()) return errorFrom('analysis_breakdown', res.error);
          const blocks: readonly AnalysisBreakdownBlock[] = res.value;
          return analysisOutput(
            'breakdown',
            scope,
            blocks,
            blocks.map((b) => b.meta),
            blocks.some((b) => b.buckets.some((bucket) => bucket.valueAwardedSum !== null)),
            `${n(blocks.length)} per-grain ${dimension} breakdown(s): top-N + other + unknown reconcile to the scope stats.`
          );
        }

        if (shape === 'concentration') {
          const basis = optStr(args, 'basis') as 'count' | 'value' | undefined;
          const res = await analysisConcentration(analysisDeps, {
            scope,
            ...(basis === undefined ? {} : { basis }),
            ...pin,
          });
          if (res.isErr()) return errorFrom('analysis_concentration', res.error);
          const blocks: readonly AnalysisConcentrationBlock[] = res.value;
          return analysisOutput(
            'concentration',
            scope,
            blocks,
            blocks.map((b) => b.meta),
            blocks.some((b) => b.totalRon !== null),
            `${n(blocks.length)} per-grain concentration block(s). High concentration is a signal, not a finding.`
          );
        }

        if (shape === 'records') {
          const page = args['page'];
          const pageSize = args['pageSize'];
          const sort = optStr(args, 'sort');
          const res = await analysisRecords(analysisDeps, {
            scope,
            ...pin,
            ...(sort !== undefined && { sort }),
            ...(typeof page === 'number' && { page }),
            ...(typeof pageSize === 'number' && { pageSize }),
          });
          if (res.isErr()) return errorFrom('analysis_records', res.error);
          const result = res.value;
          // Display-only titles (the same labels GraphQL serves), after membership and money.
          const items = await withDisplayTitles(repo, result);
          return analysisOutput(
            'records',
            scope,
            items,
            [result.meta],
            result.items.some((item) => item.valueRon !== null),
            `${n(result.items.length)} ${result.grain} record(s), page ${n(result.page)} of a population of ${result.total ?? 'withheld (gate abstained)'} — exactly the stats recordCount of this scope.`
          );
        }

        return invalidOut('analysis', `unknown shape '${shape}'`, 'shape');
      };
      return finalChecked(scope, strArg(args, 'shape'), answer);
    },
  };

  return [resolveFilter, searchContractsTool, searchDaTool, aggregateProcurement];
};

// ── filter builders (scalar MCP args → kernel FilterInput) ──────────────────────

const buildContractFilter = (args: Record<string, unknown>): FilterInput => {
  const f: Record<string, FilterInput[string]> = {};
  const au = strArg(args, 'authorityCui');
  const su = strArg(args, 'supplierCui');
  const cd = strArg(args, 'cpvDivision');
  const mv = strArg(args, 'minValueRon');
  const yr = args['year'];
  if (au !== '') f['authorityCui'] = { in: [au] };
  if (su !== '') f['supplierCui'] = { in: [su] };
  if (cd !== '') f['cpvDivision'] = { in: [cd] };
  if (mv !== '') f['minValueRon'] = { gte: mv };
  const vsC = strArg(args, 'valueState');
  if (vsC !== '') f['valueState'] = { in: [vsC] };
  if (typeof yr === 'number') f['year'] = { eq: yr };
  return f;
};

const buildDaFilter = (args: Record<string, unknown>): FilterInput => {
  const f: Record<string, FilterInput[string]> = {};
  const au = strArg(args, 'authorityCui');
  const su = strArg(args, 'supplierCui');
  const cd = strArg(args, 'cpvDivision');
  const uc = strArg(args, 'uniqueCode');
  const yr = args['year'];
  if (au !== '') f['authorityCui'] = { in: [au] };
  if (su !== '') f['supplierCui'] = { in: [su] };
  if (cd !== '') f['cpvDivision'] = { in: [cd] };
  if (uc !== '') f['uniqueCode'] = { eq: uc };
  const vsD = strArg(args, 'valueState');
  if (vsD !== '') f['valueState'] = { in: [vsD] };
  if (typeof yr === 'number') f['year'] = { eq: yr };
  return f;
};
