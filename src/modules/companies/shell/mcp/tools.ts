/**
 * Companies module — MCP tools (plan §8). Each tool → the SAME usecase the GraphQL
 * resolver calls; output is the kernel `{ ok, kind, query?, link?, item|items?,
 * summary? }` object. Bounded results; the as-of watermark + coverage ride in the
 * output where a count/aggregate is returned. Naming `<verb>_company_<noun>`.
 *
 * The discovery tool `resolve_company_filter` is the §7.4 name→value resolver
 * (name→CUI via Meili, regnum→CUI list two-hop, caen-label→code, county→canonical)
 * — agents call it BEFORE the query tools (catalog Entity Resolution Gate).
 */

import { z } from 'zod';

import {
  normalizeOffset,
  normalizeCui,
  parseCuiLiteral,
  validateFilterKeys,
  describeKind,
  describeSum,
  invalidInput,
  listKinds,
  mcpToolError,
  type FilterInput,
  type KernelMcpTool,
  type McpToolOutput,
} from '@/modules/shared/index.js';

import { companiesFilterSpec } from '../../core/filters.js';
import { registryScopeKey, type CompanyRegistryEnvelope } from '../../core/registry.js';
import {
  COMPANY_RESOLVE_DIMS,
  COMPANY_SORTS,
  type CompanyFinancialYear,
  type CompanyGroupBy,
  type CompanyDirectPurchaseCoverage,
  type CompanyPublicMoney,
  type CompanyResolveDim,
  type CompanySort,
  type CompanySnapshot,
  type CompanyRegistrationDiff,
  type CompanyRegistrationDiffStatus,
  type CompanyRegistrationField,
} from '../../core/types.js';
import {
  makeCompanyCountyProfile,
  makeCompanyFinancialsAssessed,
  makeCompanyList,
  makeCompanyMainActivityHistory,
  makeCompanyProfile,
  makeCompanyRegistry,
  makeCompanyResolve,
  reportedValue,
  toCompanyResolveResult,
  type CompanyUsecaseDeps,
} from '../../core/usecases.js';

import type { HubStatsProvider } from '../hub-stats-cache.js';

export interface CompaniesMcpDeps extends CompanyUsecaseDeps {
  readonly clientBaseUrl: string;
  /** Shared with the GraphQL resolver, so both surfaces read the SAME cached snapshot. */
  readonly hubStats: HubStatsProvider;
}

const snapshotInput = z.strictObject({
  cui: z.string().describe('Whole tax ID (CUI or CIF). A number in a name is not an identifier.'),
});

const registryInput = z.strictObject({});

const statementInput = snapshotInput.extend({
  fiscalYear: z
    .number()
    .int()
    .min(1)
    .max(9999)
    .nullish()
    .describe('One filing year. Omit for the history and latest statement.'),
});

const strArg = (args: Record<string, unknown>, key: string): string => {
  const v = args[key];
  return typeof v === 'string' ? v : '';
};

const intArg = (args: Record<string, unknown>, key: string, dflt: number): number => {
  const v = args[key];
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.floor(n) : dflt;
};

const filterArg = (args: Record<string, unknown>) => {
  const filter = args['filter'] === undefined ? {} : args['filter'];
  return validateFilterKeys(companiesFilterSpec, filter).map(() => filter as FilterInput);
};

/**
 * A figure for a summary sentence: the original value only when the evaluator
 * REPORTED it; otherwise the status that keeps it out (a held or unassessed
 * original is never quoted as a fact).
 */
const qualifiedFigure = (
  year: CompanyFinancialYear,
  metric: 'turnover' | 'employees',
  unit: string
): string => {
  const value = reportedValue(year, metric);
  if (value !== null) return `${value}${unit}`;
  const { qualification } = year;
  if (qualification.assessment !== 'assessed') {
    return `n/a (not assessed: ${qualification.reason ?? 'unknown'})`;
  }
  const status = qualification.metrics.find((m) => m.metric === metric)?.status ?? 'unknown';
  return `n/a (${status})`;
};

const n = (x: number): string => String(x);

/**
 * Present territory with the SAME matchConfidence casing the GraphQL enum
 * serializes (SAFE/UNMATCHED) so an agent sees one value across both surfaces
 * (audit M13 — MCP emitted the lowercase domain value 'safe' while GraphQL emitted
 * the enum name 'SAFE').
 */
// Same M13 rule as mcpTerritory, for the diff enums: MCP must emit the
// GraphQL enum NAMES (CHANGED / LEGAL_NAME), never the lowercase domain
// values — an agent string-matching GraphQL vocabulary must match here too.
const MCP_DIFF_STATUS: Readonly<Record<CompanyRegistrationDiffStatus, string>> = {
  changed: 'CHANGED',
  unchanged: 'UNCHANGED',
  appeared: 'APPEARED',
  disappeared: 'DISAPPEARED',
  not_comparable: 'NOT_COMPARABLE',
  ambiguous: 'AMBIGUOUS',
};
const MCP_DIFF_FIELD: Readonly<Record<CompanyRegistrationField, string>> = {
  legalName: 'LEGAL_NAME',
  legalForm: 'LEGAL_FORM',
  county: 'COUNTY',
  locality: 'LOCALITY',
};
const mcpRegistrationDiff = (d: CompanyRegistrationDiff): Record<string, unknown> => ({
  fromEditionId: d.fromEditionId,
  toEditionId: d.toEditionId,
  fromCaptureDate: d.fromCaptureDate,
  toCaptureDate: d.toCaptureDate,
  status: MCP_DIFF_STATUS[d.status],
  reason: d.reason,
  changes: d.changes.map((c) => ({ field: MCP_DIFF_FIELD[c.field], from: c.from, to: c.to })),
});

const mcpTerritory = (t: { matchConfidence: 'safe' | 'unmatched' } | null): unknown =>
  t === null ? null : { ...t, matchConfidence: t.matchConfidence.toUpperCase() };

/** The envelope as MCP emits it: GraphQL enum casing for the state, plus the scope key. */
const mcpRegistry = (r: CompanyRegistryEnvelope): Record<string, unknown> => ({
  ...r,
  state: r.state.toUpperCase(),
  scopeKey: registryScopeKey(r),
});

/** One sentence an agent can quote about the registry state of an answer. */
const registrySentence = (r: CompanyRegistryEnvelope): string =>
  r.state === 'published'
    ? `ONRC edition ${r.editionId ?? '?'} (source ${r.sourcePublishedAt ?? 'date unknown'})`
    : `ONRC registry ${r.state} (${r.reason ?? 'no edition'}): registry fields are not available, not zero`;

/** Explain ambiguous fields only when they occur, after the snapshot's final access check. */
const snapshotNotes = (company: CompanySnapshot): string => {
  const notes: string[] = [];
  if (company.registry.cuiState === 'not_in_edition') {
    notes.push('No qualified profile in this edition. Registration and closure remain unknown.');
  } else if (company.headlineStatus === null) {
    notes.push('Incomplete or conflicting registry observations can leave fields unknown.');
  } else {
    notes.push('ONRC status is a consensus label, separate from ANAF fiscal inactivity.');
  }
  if (company.registrationDate !== null) {
    notes.push('The ONRC recording date does not establish company age.');
  }
  if (company.financials[0]?.sourceSystem === 'anaf') {
    notes.push('An ANAF statement link points to a current query. Its contents can change.');
  }
  const main = company.mainActivity;
  if (main?.availability !== 'assigned' || company.activitySelection?.code == null) {
    notes.push('Missing activity assignments do not imply inactivity.');
  }
  if (main?.availability === 'assigned') {
    if (main.activity.currentness !== 'current') {
      notes.push('The assumed main activity is not current or cannot be verified.');
    } else if (main.activity.status === 'no_onrc_match') {
      notes.push('The unmatched ANAF code has no known CAEN revision or confirmed label.');
    }
  }
  notes.push('Source and derivation dates do not establish legal effect.');
  return notes.join(' ');
};

/** The public money of a company: one sum, or the sum of each instrument when there are several. */
const publicMoneySentence = (money: CompanyPublicMoney): string => {
  const bases = new Set(money.byYear.flatMap((r) => r.pnrrPayment?.countBasis ?? []));
  if (bases.has('mixed')) {
    const other = money.byFlowType
      .filter((k) => k.flowType !== 'pnrr_payment')
      .map((k) => describeKind({ ...k, totalAmountRon: k.totalRon }));
    const warning =
      'Both PNRR payment projections contribute to the same year. Counts and amounts can overlap. The totals cannot identify duplicates';
    return other.length > 0 ? `${listKinds(other)}. ${warning}` : warning;
  }
  let note = '';
  if (bases.size > 0) {
    const grouped = bases.has('nonzero_grouped_lines');
    const references = bases.has('nonzero_payment_references');
    if (grouped && references) note = '. PNRR counting methods vary by year';
    if (bases.has('unknown'))
      note +=
        bases.size > 1
          ? '. PNRR count basis unknown for part of this profile'
          : '. PNRR count basis unknown';
    else if (grouped && !references)
      note = '. PNRR count covers nonzero lei lines before grouping, even when they cancel out';
    else if (references && !grouped)
      note = '. PNRR count covers references to payments with a nonzero lei amount';
    note +=
      '. These totals cannot identify matching or missing ledger entries or confirm a shared release';
  }
  const records = `${String(money.flowCount)} record(s)`;
  const kinds = money.byFlowType.map((kind) => ({ ...kind, totalAmountRon: kind.totalRon }));
  if (money.totalRon === null) {
    return `${records} of ${String(kinds.length)} kinds, not added together: ${listKinds(kinds.map(describeKind))}${note}`;
  }
  const { count, knownAmountCount } = kinds[0] ?? { count: 0, knownAmountCount: 0 };
  const sum = describeSum({ count, knownAmountCount, totalAmountRon: money.totalRon });
  return (knownAmountCount === count ? `${sum} over ${records}` : `${records}: ${sum}`) + note;
};

/** The period of the direct acquisitions, said whenever they could be read. */
const purchasePeriodSentence = (coverage: CompanyDirectPurchaseCoverage | null): string =>
  coverage === null
    ? ''
    : `; ${coverage.state === 'COVERED' ? 'direct acquisitions' : 'no direct acquisition shown'} from ${coverage.from} to ${coverage.through}, earlier ones not included`;

export const makeCompaniesMcpTools = (deps: CompaniesMcpDeps): readonly KernelMcpTool[] => {
  const { clientBaseUrl } = deps;
  const companyLink = (cui: string): string =>
    `${clientBaseUrl}/companies/${encodeURIComponent((normalizeCui(cui) ?? cui).replace(/^0+(?=\d)/u, ''))}`;

  const resolveFilter: KernelMcpTool = {
    name: 'resolve_company_filter',
    title: 'Company identifiers and filter values',
    description:
      'Company name or exact registration number to possible CUIs (cod fiscal) in one published ONRC edition. A single candidate does not prove uniqueness. registryCounty is the registered county in that edition when confirmed. Registration numbers ignore case and spaces. CAEN and county use catalogs. CAEN returns a broad code and an exact revision key.',
    inputShape: {
      dim: z.enum(['name', 'regnum', 'caen', 'county']).describe('Which dimension to resolve.'),
      q: z
        .string()
        .describe('The free-text query (name, registration number, CAEN label, or county).'),
      limit: z
        .number()
        .int()
        .min(0)
        .max(50)
        .optional()
        .describe(
          'Max returned hits. Name and CAEN default to 10. Other dimensions use their catalog limits. Zero returns none.'
        ),
      registryScope: z
        .string()
        .optional()
        .describe(
          'name/regnum only: a registry scope key from an earlier answer (meta.registryScope, scopeKey); the answer is bound to it or refused.'
        ),
    },
    async handler(args): Promise<McpToolOutput> {
      const dim = strArg(args, 'dim') as CompanyResolveDim;
      if (!COMPANY_RESOLVE_DIMS.includes(dim))
        return mcpToolError('resolution', invalidInput(`unknown dim '${dim}'`, 'dim'));
      const q = strArg(args, 'q');
      const expected = args['registryScope'];
      const res = await makeCompanyResolve(
        deps,
        dim,
        q,
        intArg(args, 'limit', 10),
        typeof expected === 'string' ? { expectedScopeKey: expected } : {}
      );
      if (res.isErr()) return mcpToolError('resolution', res.error);
      const r = res.value;
      // Only cap the returned view here. Ambiguity concerns the candidates observed upstream.
      const result = toCompanyResolveResult(r);
      const hits =
        typeof args['limit'] === 'number' ? result.hits.slice(0, args['limit']) : result.hits;
      const bound = intArg(args, 'limit', dim === 'caen' || dim === 'name' ? 10 : 50);
      const summary =
        `Showing ${n(hits.length)} candidate(s) for "${q}" as ${dim}.` +
        (result.ambiguous ? ' Multiple matches observed.' : '');
      return {
        ok: true,
        kind: 'resolution',
        query: { dim, q },
        items: hits,
        meta: {
          count: hits.length,
          ...(hits.length < Math.max(result.hits.length, r.matches.length) && { truncated: true }),
          ...(bound > 0 && hits.length >= bound && { limitReached: true }),
          degraded: result.degraded,
          ambiguous: result.ambiguous,
          registry: result.registry === null ? null : mcpRegistry(result.registry),
          registryScope: result.scopeKey,
        },
        summary: r.degraded
          ? `${summary} (name search degraded — search index unavailable or not current for this registry scope, so this is not evidence that no such company exists)`
          : summary,
      };
    },
  };

  const getSnapshot: KernelMcpTool = {
    name: 'get_company_snapshot',
    title: 'Company profile and public flows',
    description:
      "Company profile by CUI (firmă). ONRC registry edition and status, ANAF tax flags, CAEN codes, latest financial year and public flows as payee. The full series is separate. Separate instrument totals in byFlowType. Mixed totalRon is null. Check knownAmountCount: a sum of 0 can also mean that no record has an amount. Flows are not proof of payment. directPurchaseCoverage starts in 2018 with reviewed purchases only. Early 2018 counts include product rows. NONE_SHOWN is inconclusive. Only reported metrics qualify. A null reportingForm means not marked or not readable here, never the ordinary form. activitySelection is derived, never the 'principal' or 'main' activity. mainActivity is a separate ANAF-based assumption.",
    inputShape: snapshotInput.shape,
    strictInput: true,
    async handler(args): Promise<McpToolOutput> {
      const parsed = snapshotInput.safeParse(args);
      if (!parsed.success)
        return mcpToolError(
          'company',
          invalidInput('Expected only a CUI string. Editions are selected automatically.')
        );
      const { cui } = parsed.data;
      const res = await makeCompanyProfile(deps, cui);
      if (res.isErr()) return mcpToolError('company', res.error);
      const p = res.value;
      if (p === null)
        return { ok: true, kind: 'company', query: { cui }, summary: `No company for CUI ${cui}.` };
      const latest = p.financials[0];
      const pm = p.publicMoney;
      const evidence = p.registry;
      const summary =
        `${p.name} (CUI ${p.cui}${p.nameSource === 'core_organization' ? ', directory name' : ''})` +
        (p.territory?.countyName !== null && p.territory?.countyName !== undefined
          ? `, ${p.territory.countyName}`
          : '') +
        (p.headlineStatus !== null ? `, ONRC status ${p.headlineStatus.label}` : '') +
        (p.fiscal?.vatPayer === true ? ', VAT payer' : '') +
        (latest !== undefined
          ? `; ${String(latest.year)} turnover ${qualifiedFigure(latest, 'turnover', ' RON')}, employees ${qualifiedFigure(latest, 'employees', '')}`
          : '') +
        (pm === null
          ? '; no incoming public flow shown (amount unknown)'
          : `; incoming public flows as payee (not proof of payment): ${publicMoneySentence(pm)}`) +
        purchasePeriodSentence(p.directPurchaseCoverage) +
        `. ${registrySentence(evidence.registry)}; CUI ${evidence.cuiState.replace(/_/gu, ' ')}. ${snapshotNotes(p)}`;
      // The diff was read inside the snapshot's pin and covered by its single
      // recheck: an access or scope move refused the whole snapshot above.
      const diff = p.registrationDiff;
      return {
        ok: true,
        kind: 'company',
        query: { cui },
        link: companyLink(p.cui),
        item: {
          cui: p.cui,
          name: p.name,
          nameSource: p.nameSource,
          legalForm: p.legalForm,
          registrationDate: p.registrationDate,
          headlineStatus: p.headlineStatus,
          fiscal: p.fiscal,
          territory: mcpTerritory(p.territory),
          latestFinancial: latest ?? null,
          publicMoney: pm,
          directPurchaseCoverage: p.directPurchaseCoverage,
          registry: {
            registry: mcpRegistry(evidence.registry),
            cuiState: evidence.cuiState.toUpperCase(),
            profile: evidence.profile,
            identifiers: evidence.identifiers,
            observationCounts: {
              identity: evidence.identityObservations.length,
              caen: evidence.caenObservations.length,
              status: evidence.statusObservations.length,
              truncated: evidence.observationsTruncated,
            },
          },
          registrationDiff: diff === null ? null : mcpRegistrationDiff(diff),
          activitySelection: p.activitySelection,
          mainActivity: p.mainActivity,
          // The profile's activity rows with the two flags of the same
          // settled main read (null = unknown / not applicable).
          caenActivities: p.caenActivities,
          asOf: p.asOf,
        },
        ...((p.activitySelectionRefusal !== null || p.mainActivityRefusal !== null) && {
          meta: {
            ...(p.activitySelectionRefusal !== null && {
              activitySelectionRefusal: p.activitySelectionRefusal,
            }),
            ...(p.mainActivityRefusal !== null && { mainActivityRefusal: p.mainActivityRefusal }),
          },
        }),
        summary,
      };
    },
  };

  const getFinancials: KernelMcpTool = {
    name: 'get_company_financials',
    title: 'Company financial statements by year',
    description:
      'Annual statements (bilanțuri) by CUI, one fiscal year or the full series with the latest change. A CUI need not represent a company. Known non-public organizations are excluded. Only reported metrics qualify, with net result from qualification.netResult. Missing flags give no assurance. A null reportingForm means unmarked, never the ordinary form. Years across a form change, missing year or unmarked year lack a comparable basis. Different forms or intervening years in ifrsFormYears or longFormOnly (filerClass ir) can trigger reporting_form_changed. longFormOnly records filings outside the series, even when years is empty. IFRS file figures are unqualified. A null figure means no value, never zero. IFRS blanks or layouts without exactly one verified rule return null. Null lists mean unknown, empty lists mean none.',
    inputShape: statementInput.shape,
    strictInput: true,
    async handler(args): Promise<McpToolOutput> {
      const parsed = statementInput.safeParse(args);
      if (!parsed.success)
        return mcpToolError(
          'financials',
          invalidInput('Expected a whole tax ID and an optional fiscal year.')
        );
      const { cui, fiscalYear } = parsed.data;
      // The statements and the advisory assessment are read under ONE pin, so
      // the parent is rechecked once after both (an assessment failure is null
      // beside the statements, never an error: H2).
      const res = await makeCompanyFinancialsAssessed(deps, cui);
      if (res.isErr()) return mcpToolError('financials', res.error);
      const f = res.value.financials;
      if (f === null)
        return {
          ok: true,
          kind: 'financials',
          query: { cui, ...(fiscalYear != null && { fiscalYear }) },
          summary:
            fiscalYear == null
              ? `No financials for CUI ${cui}.`
              : 'No public statement returned for this CUI and year.',
        };
      // Select only after the pinned history and its disclosure recheck.
      // No other year's summary, trajectory or advisory flags belong here.
      if (fiscalYear != null) {
        const years = f.years.filter((row) => row.year === fiscalYear);
        const longFormOnly = f.longFormOnly?.filter((row) => row.year === fiscalYear) ?? null;
        const ifrsFormYears = f.ifrsFormYears?.filter((row) => row.year === fiscalYear) ?? null;
        const one = years.length === 1 ? years[0] : undefined;
        // assessedYears is corpus-wide. It cannot say whether this
        // statement was assessed. Empty means no dated warning returned.
        const flags =
          one !== undefined
            ? (res.value.qualityAssessment?.flags.filter((flag) => flag.year === fiscalYear) ??
              null)
            : null;
        const link = one?.source.url;
        const publisher =
          one?.source.urlKind === 'anaf_statement'
            ? 'selected_statement_publisher'
            : 'selected_resource_file';
        return {
          ok: true,
          kind: 'financials',
          query: { cui, fiscalYear },
          ...(link != null && { link }),
          item: {
            cui: parseCuiLiteral(cui),
            fiscalYear,
            years,
            longFormOnly,
            ifrsFormYears,
            qualityFlags: flags,
          },
          meta: {
            ...(link != null && { linkScope: publisher }),
            qualification:
              'Only reported metrics in years qualify. IFRS-file observations are unqualified. Historical flags are advisory. No flag means unassessed, never clean.',
          },
          summary:
            (one !== undefined
              ? `Fiscal ${String(fiscalYear)} turnover ${qualifiedFigure(one, 'turnover', ' RON')}.`
              : years.length > 1
                ? 'Multiple observations, no unique typed statement.'
                : 'No typed statement returned for this fiscal year.') +
            (link != null && publisher === 'selected_statement_publisher'
              ? ' ANAF links are current queries and can differ from the capture.'
              : '') +
            ((longFormOnly?.length ?? 0) > 0
              ? ' Long-format filing outside the typed series.'
              : '') +
            ((ifrsFormYears?.length ?? 0) > 0
              ? ' Separate IFRS-file figures are unqualified.'
              : '') +
            (longFormOnly === null || ifrsFormYears === null
              ? ' Alternative form coverage is unknown.'
              : ''),
        };
      }
      const ifrsYears = f.ifrsFormYears?.length ?? 0;
      return {
        ok: true,
        kind: 'financials',
        query: { cui },
        ...(f.latest?.source.url != null && {
          link: f.latest.source.url,
          meta: { linkScope: 'latest_statement_publisher' },
        }),
        item: { cui: parseCuiLiteral(cui), ...f, qualityAssessment: res.value.qualityAssessment },
        summary:
          `${n(f.years.length)} financial year(s) for CUI ${cui}` +
          (f.latest !== null
            ? `; latest ${String(f.latest.year)} turnover ${qualifiedFigure(f.latest, 'turnover', ' RON')}`
            : '') +
          (f.longFormOnly === null
            ? '; long-format-only statements unknown'
            : f.longFormOnly.length > 0
              ? `; ${n(f.longFormOnly.length)} long-format-only statement(s) outside the series${f.ifrsFormYears?.length === 0 ? ' (no figures)' : ''}`
              : '') +
          (f.ifrsFormYears === null
            ? '; IFRS-form years unknown'
            : ifrsYears > 0
              ? `; ${n(ifrsYears)} IFRS-form year(s) from the Ministry of Finance IFRS file (source observations, not qualified)`
              : '') +
          '.' +
          (f.trajectory?.fromYear != null &&
          f.trajectory.toYear !== null &&
          f.trajectory.toYear - f.trajectory.fromYear > 1
            ? ' The latest series entries span a gap. Other filings can exist. Year-on-year change is unknown.'
            : '') +
          (f.years.some((year) => year.sourceSystem === 'anaf')
            ? ' ANAF links are current queries and can differ from the capture.'
            : '') +
          (ifrsYears > 0
            ? " IFRS file turnover is the form's net turnover. Employees are a headcount. Missing figures differ from zero."
            : ''),
      };
    },
  };

  const listCompanies: KernelMcpTool = {
    name: 'list_companies',
    strictInput: true,
    title: 'Company directory by registry and tax filters',
    description:
      'Lists firms (firme) in one published ONRC edition. Status, county and CAEN filters match the same identifier. Status can match one of several observations. caenCode covers current ONRC classes across revisions, onrcCaen fixes one. Exclusions require complete evidence. ONRC dates record entries and cannot establish founding dates. ANAF fiscal status and activity codes are separate. Counts cap at 10,000 with totalEstimated. Continuation reuses the query, filters, sort and page size. registryScope pins the edition and epochs. nameCandidates pins the matched CUI set for a name search. Unpinned pages may drift.',
    inputShape: {
      filter: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          'A companies filter object (e.g. { county: { in: ["CJ"] }, status: { in: ["1048"] }, onrcCaen: { eq: "rev2:6201" } }).'
        ),
      registryScope: z
        .string()
        .optional()
        .describe(
          'meta.registryScope of the previous page; binds this page to the same edition/epochs or refuses it.'
        ),
      q: z
        .string()
        .optional()
        .describe('Company-name search (Meili-primary; degrades to a capped pg scan).'),
      nameCandidates: z
        .string()
        .optional()
        .describe(
          'meta.nameCandidates of the previous page of the same q; binds this page to the same candidate companies or refuses it.'
        ),
      sort: z
        .enum(['name', 'registrationDate', 'cui'])
        .optional()
        .describe('Sort key (default name). Value sorts (turnover/employees) are not offered.'),
      page: z.number().int().min(1).optional().describe('1-based page (default 1).'),
      pageSize: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe('Page size (default 20, max 100).'),
    },
    async handler(args): Promise<McpToolOutput> {
      const sortRaw = strArg(args, 'sort');
      const sort: CompanySort = (COMPANY_SORTS as readonly string[]).includes(sortRaw)
        ? (sortRaw as CompanySort)
        : 'name';
      const page = normalizeOffset(intArg(args, 'page', 1), intArg(args, 'pageSize', 20));
      const q = strArg(args, 'q');
      const registryScope = strArg(args, 'registryScope');
      const nameCandidates = strArg(args, 'nameCandidates');
      const parsed = filterArg(args);
      if (parsed.isErr()) return mcpToolError('list', parsed.error);
      const filter = parsed.value;
      const res = await makeCompanyList(deps, {
        filter,
        ...(q !== '' && { q }),
        sort,
        page,
        ...(registryScope !== '' && { expectedScopeKey: registryScope }),
        ...(nameCandidates !== '' && { expectedCandidateKey: nameCandidates }),
      });
      if (res.isErr()) return mcpToolError('list', res.error);
      const { rows, total, totalEstimated, caveats, registry, scopeKey, candidateKey } = res.value;
      const unpinned =
        page.page > 1 && (registryScope === '' || (q.trim() !== '' && nameCandidates === ''));
      return {
        ok: true,
        kind: 'list',
        query: { filter, sort, page: page.page, pageSize: page.pageSize },
        link: `${clientBaseUrl}/companies`,
        items: rows,
        // Structured totals so an agent can tell a capped estimate (≥10,000) from an
        // exact count without parsing the summary text (audit H6).
        meta: {
          linkScope: 'company_hub',
          ...(unpinned && { continuity: 'unverified' }),
          totalCount: total,
          totalEstimated,
          pageCount: rows.length,
          registry: mcpRegistry(registry),
          registryScope: scopeKey,
          ...(candidateKey !== '' && { nameCandidates: candidateKey }),
          ...(caveats.length > 0 && { caveats }),
        },
        summary:
          (unpinned ? 'Unpinned page. Matches may have changed. ' : '') +
          `${n(rows.length)} company(ies) on page ${n(page.page)}` +
          `; ${totalEstimated ? '≥' : ''}${n(total)} match(es)` +
          (caveats.length > 0 ? `. ${caveats.join('; ')}` : '') +
          `. ${registrySentence(registry)}.`,
      };
    },
  };

  const countyProfile: KernelMcpTool = {
    name: 'company_county_profile',
    strictInput: true,
    title: 'Company counts by county, status or CAEN division',
    description:
      'Company counts by county (firme pe județe), status or CAEN division in one published ONRC edition, with filtered population and coverage. County counts need a county, status, caenCode or onrcCaen filter. County and status use consensus or explicit uncertainty groups. CAEN groups can overlap and need not sum to the population. caenDivision needs the companies named by cui (one or at most 10,000), without caenCode or onrcCaen filters, even in exclusions.',
    inputShape: {
      filter: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('A companies filter object (e.g. { county: { in: ["Cluj"] } }).'),
      groupBy: z
        .enum(['county', 'status', 'caenDivision'])
        .describe(
          'Grouping dimension. county requires a selective filter; caenDivision a cui eq or a cui in list, and no caenCode or onrcCaen. One request takes at most 1,000 list elements in all.'
        ),
    },
    async handler(args): Promise<McpToolOutput> {
      const groupBy = strArg(args, 'groupBy') as CompanyGroupBy;
      const parsed = filterArg(args);
      if (parsed.isErr()) return mcpToolError('aggregate', parsed.error);
      const filter = parsed.value;
      const res = await makeCompanyCountyProfile(deps, groupBy, filter);
      if (res.isErr()) return mcpToolError('aggregate', res.error);
      const top = res.value.groups[0];
      return {
        ok: true,
        kind: 'aggregate',
        query: { groupBy, filter },
        link: `${clientBaseUrl}/companies`,
        items: res.value.groups,
        // Structured denominator + territory coverage (audit H6 — were summary-only).
        meta: {
          linkScope: 'company_hub',
          denominator: res.value.denominator,
          groupCount: res.value.groups.length,
          coverage: res.value.coverage,
          registry: mcpRegistry(res.value.registry),
        },
        summary:
          `${n(res.value.groups.length)} ${groupBy} group(s); ${n(res.value.denominator)} companies` +
          (top !== undefined
            ? `; top ${top.label ?? top.key} = ${n(top.count)}. ${res.value.coverage.note}`
            : `. ${res.value.coverage.note}`) +
          ` ${registrySentence(res.value.registry)}.`,
      };
    },
  };

  const hubStats: KernelMcpTool = {
    name: 'company_hub_stats',
    title: 'Company directory overview',
    description:
      'Directory totals, status distribution and ten leading counties among active companies in the current ONRC edition. Coverage is limited to directory CUIs. Any public 1048 observation counts as active, including conflicts. caenDivisions is null because those counts are unavailable.',
    inputShape: {},
    async handler(): Promise<McpToolOutput> {
      const res = await deps.hubStats.get();
      if (res.isErr()) return mcpToolError('aggregate', res.error);
      const s = res.value;
      const topCounty = s.topCounties[0];
      return {
        ok: true,
        kind: 'aggregate',
        link: `${clientBaseUrl}/companies`,
        item: { ...s, registry: mcpRegistry(s.registry) },
        // Structured totals + as-of so an agent never parses the summary text (audit H6).
        meta: {
          totalCompanies: s.totalCompanies,
          activeCompanies: s.activeCompanies,
          computedAt: s.computedAt,
          coverage: s.coverage,
          registry: mcpRegistry(s.registry),
        },
        summary:
          `${n(s.totalCompanies)} companies on the directory spine; ${n(s.activeCompanies)} with an ONRC 1048 (funcțiune) observation` +
          (topCounty !== undefined
            ? `; most active in ${topCounty.label ?? topCounty.key} (${n(topCounty.count)})`
            : '') +
          (s.caenDivisions === null
            ? '; CAEN buckets: not available'
            : `; ${n(s.caenDivisions.length)} CAEN bucket(s)`) +
          `. Computed ${s.computedAt}. ${registrySentence(s.registry)}. ${s.coverage.note}`,
      };
    },
  };

  const mainActivityHistory: KernelMcpTool = {
    name: 'get_company_main_activity_history',
    title: 'Company activity assignment history',
    description:
      'Changes in a firm’s assumed main activity by CUI, newest first. Outcomes describe ANAF-based assignments, corrections and policy changes. Evidence traces source observations. Dates describe observation or derivation and cannot establish when a company changed activity. Withdrawn fields are withheld. Unavailable history remains unknown. Each cursor belongs to one CUI and history type.',
    inputShape: {
      cui: z.string().describe('CUI/CIF (digits only).'),
      kind: z.enum(['outcomes', 'evidence']).optional().describe('Default outcomes.'),
      first: z.number().int().min(1).max(50).optional().describe('Page size, default 20.'),
      after: z.string().optional().describe('endCursor of the previous page.'),
    },
    async handler(args): Promise<McpToolOutput> {
      const cui = strArg(args, 'cui');
      const kind = args['kind'] === 'evidence' ? 'evidence' : 'outcomes';
      const after = args['after'];
      const res = await makeCompanyMainActivityHistory(deps, cui, {
        kind,
        first: intArg(args, 'first', 20),
        ...(typeof after === 'string' && { after }),
      });
      if (res.isErr()) return mcpToolError('main_activity_history', res.error);
      const page = res.value;
      if (page === null) {
        return {
          ok: true,
          kind: 'main_activity_history',
          query: { cui, kind },
          summary: `No company for CUI ${cui}.`,
        };
      }
      const rows = kind === 'outcomes' ? page.outcomes : page.evidence;
      return {
        ok: true,
        kind: 'main_activity_history',
        query: { cui, kind },
        link: companyLink(cui),
        items: rows,
        meta: {
          state: page.state,
          reason: page.reason,
          hasNextPage: page.hasNextPage,
          endCursor: page.endCursor,
          registry: mcpRegistry(page.registry),
          note: page.note,
        },
        summary:
          page.state === 'unavailable'
            ? `Main-activity history is not readable by this runtime for CUI ${cui}; nothing is inferred.`
            : `${n(rows.length)} ${kind} record(s) of the ANAF-assumed main activity for CUI ${cui}${page.hasNextPage ? ' (more available)' : ''}. ${page.note}`,
      };
    },
  };

  const registry: KernelMcpTool = {
    name: 'get_company_registry',
    title: 'ONRC registry editions and availability',
    description:
      'Current ONRC publication status, edition, source date, scope key, accessible editions, supported filters and CAEN revisions. The scope can change between calls. Unpublished facts remain unknown.',
    inputShape: registryInput.shape,
    strictInput: true,
    async handler(args = {}): Promise<McpToolOutput> {
      if (!registryInput.safeParse(args).success)
        return mcpToolError('registry', invalidInput('Registry availability takes no arguments.'));
      const res = await makeCompanyRegistry(deps);
      if (res.isErr()) return mcpToolError('registry', res.error);
      const r = res.value;
      return {
        ok: true,
        kind: 'registry',
        item: { ...r, registry: mcpRegistry(r.registry) },
        summary: `${registrySentence(r.registry)}; ${n(r.editions.length)} accessible published edition(s).`,
      };
    },
  };

  return [
    resolveFilter,
    getSnapshot,
    listCompanies,
    getFinancials,
    countyProfile,
    hubStats,
    registry,
    mainActivityHistory,
  ];
};
