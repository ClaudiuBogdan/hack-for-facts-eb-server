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
  describeKind,
  describeSum,
  invalidInput,
  listKinds,
  mcpToolError,
  type FilterInput,
  type KernelMcpTool,
  type McpToolOutput,
} from '@/modules/shared/index.js';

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

const strArg = (args: Record<string, unknown>, key: string): string => {
  const v = args[key];
  return typeof v === 'string' ? v : '';
};

const intArg = (args: Record<string, unknown>, key: string, dflt: number): number => {
  const v = args[key];
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.floor(n) : dflt;
};

const filterArg = (args: Record<string, unknown>): FilterInput => {
  const v = args['filter'];
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as FilterInput) : {};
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

/** The public money of a company: one sum, or the sum of each instrument when there are several. */
const publicMoneySentence = (money: CompanyPublicMoney): string => {
  const records = `${String(money.flowCount)} record(s)`;
  const kinds = money.byFlowType.map((kind) => ({ ...kind, totalAmountRon: kind.totalRon }));
  if (money.totalRon === null) {
    return `${records} of ${String(kinds.length)} kinds, not added together: ${listKinds(kinds.map(describeKind))}`;
  }
  const { count, knownAmountCount } = kinds[0] ?? { count: 0, knownAmountCount: 0 };
  const sum = describeSum({ count, knownAmountCount, totalAmountRon: money.totalRon });
  return knownAmountCount === count ? `${sum} over ${records}` : `${records}: ${sum}`;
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
    description:
      "Resolve a free-text company query to a filter value: company name → CUI (Meili candidates rehydrated from the public company spine; label = the pinned ONRC edition's qualified name or the directory name, see labelSource; refused while no edition is published), registration number → CUI list (exact match of the pinned edition's normalized identifier key: whitespace removed, upper-cased; no old/new format inference; refused while no edition is published), CAEN label/code → catalog code with its revision and the exact onrcCaen key '<revision>:<code>' (value = bare code for the broad caenCode filter), county name → canonical county. meta carries degraded (name search used a stale index or could not verify a current index), ambiguous, and for name/regnum the registry scope the hits were read under (meta.registry, meta.registryScope; also for zero hits). CAEN and county are catalog reads: meta.registry and meta.registryScope are null. registryScope (name/regnum only) binds the answer to a scope from an earlier answer: another or malformed scope is refused, never re-pinned.",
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
        .describe('Max hits (default 10; 0 = no hits).'),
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
      // Shared mappers — items and metadata are identical to GraphQL
      // companyResolveResult on every dim, incl. county (audit M14).
      const result = toCompanyResolveResult(r);
      const top = r.matches[0];
      const summary =
        top !== undefined && (dim === 'name' || dim === 'regnum')
          ? `Resolved "${q}" to CUI ${top.cui ?? top.value} (${top.label}).`
          : `Found ${n(result.hits.length)} match(es) for "${q}" as ${dim}.`;
      return {
        ok: true,
        kind: 'resolution',
        query: { dim, q },
        items: result.hits,
        meta: {
          count: result.hits.length,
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
    description:
      "Compact profile for a directory company by CUI: the pinned ONRC edition's QUALIFIED values (name/legal form/recorded date/status/territory are null when public observations conflict, are absent or unresolved; refused while no edition is published, since a company name is served only with the edition that says which legal form it is; financial statements stay available without one), fiscal flags, latest financial year, and the incoming public flows naming it as payee (publicMoney: awards, direct acquisitions, PNRR payments/commitments, instrument totals in byFlowType; totalRon is null with more than one instrument, because unlike instruments are never added; whoever wants procurement in all can add two named sums, procurement_contract and direct_acquisition; sums are not proof of payment; a sum of 0 can also mean that no record has an amount: see knownAmountCount in byFlowType; publicMoney null = no flow is shown, not a verified zero; directPurchaseCoverage gives the period of the direct acquisitions, which are the reviewed purchases only and start in 2018: earlier ones are in no figure, their number in 2018 does not compare with later years (until March the portal recorded each product separately), and state NONE_SHOWN means that none is shown, never that there are none). registry carries the envelope (state, edition, epochs), cuiState (NOT_IN_EDITION = no qualified public profile in that edition, never 'not legally registered'), the qualified profile with bases, and the identifier groups; the full observation lists are on the GraphQL company query. registrationDate is the date ONRC RECORDED, never a founding date or age. headlineStatus is a complete consensus only (label from the API nomenclature, never an ONRC-observed label); an ONRC 1048 observation and ANAF declaredFiscallyInactive=false are different, separate facts. asOf carries SOURCE dates: onrc = the pinned edition's source date, anaf = ANAF state date (null = unknown). The latest financial year keeps its exact ORIGINAL source values and carries `qualification` (assessment, policy version/digest/approval date, 21 metric statuses) and `source` (publisher URL; for ANAF the current query of that statement, not the retained capture): only a value whose status is reported is a qualified figure; a held or not-assessed value is a source observation, not a qualified fact. The latest financial year also carries reportingForm (ifrs = the publisher's IFRS form; null = not marked or not readable here, never the ordinary form). The full financial series is outside this snapshot; in it, FY2019+ is published by ANAF and FY2008-2018 by MFP (different publishers; each year carries sourceSystem), and its quality flags are dated advisories - a figure without a flag is unassessed, not verified. activitySelection is a DERIVED activity selection, never the 'principal' or 'main' activity: basis onrc_single_class = the only classified ONRC observation in the edition (not an exclusive authorization), onrc_class_anaf_numeric_match = one of several classified ONRC observations picked because the usable ANAF fiscal code has the same digits, anaf_fiscal_code = no classified ONRC observation and the ANAF code (ANAF publishes no revision: catalog candidates only), anaf_fiscal_uncatalogued = an ANAF code without any catalog label (a source observation, not a sector), onrc_multiple_classes / no_qualified_selection = none selected (never 'no activity'). The ANAF code is usable only when anafCodeUsable (its form admitted by the database form policy anafCaenFormPolicy AND not a placeholder 0000/9999, which is never usable; e.g. a three_digit code is a three-digit source token the normalizer pads, its interpretation unqualified, so it is not usable). editionSourceDate and anafStatusDate date it, and caenCoverage / unqualifiedObservationCount qualify it; observationCount is exact while registry lists at most 500 rows. mainActivity is a DIFFERENT, separately versioned fact: the ANAF-ASSUMED main activity (policy anaf-assumed-main-caen-v1; basis anaf_assumed_main = ANAF's fiscal code assumed to be the main activity, never an ONRC principal flag; anaf.sourceSnapshotId null = no fiscal source, every anaf locator null too): availability assigned | no_assignment (none derived yet, never 'no main activity') | unavailable (this runtime cannot read it; unknown, not absent). activity.currentness: current, pending_refresh (last assignment, inputs moved: not current), source_withdrawn (ANAF fields and the interpretation suppressed: no ANAF code is available), onrc_unavailable (ONRC part suppressed). status resolved / resolved_latest_revision / corrected select activity.resolved {revision, code, label frozen at derivation}: the ONRC key's revision (ANAF publishes none); matchBasis leading_zero_match means ANAF '610' matched ONRC 0610 after stripping leading zeros; resolved_latest_revision lists every candidate key. no_onrc_match keeps anaf.assumedCode with an UNKNOWN revision and no label (no catalog label applies); unresolved_token_form has no code. Dates: anaf.statusDate is ANAF's requested status date, edition.sourcePublishedAt the ONRC edition date, derivedAt/evidenceAt/refreshedAt derivation times; none is a legal effective date. caenActivities lists the profile's activity rows (the pinned edition's ONRC (revision, code, classState) rows, then the ANAF fiscal row) with isMainCaen (true only on the ONRC CLASS row that is the selected key while the assignment is current; null otherwise, including the ANAF row and every non-CLASS row) and matchesAssumedMainCode (same gates; same leading-zero-free digits).",
    inputShape: { cui: z.string().describe('CUI/CIF (digits only).') },
    async handler(args): Promise<McpToolOutput> {
      const cui = strArg(args, 'cui');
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
          ? '; no incoming public flow shown'
          : `; incoming public flows as payee (not proof of payment): ${publicMoneySentence(pm)}`) +
        purchasePeriodSentence(p.directPurchaseCoverage) +
        `. ${registrySentence(evidence.registry)}; CUI ${evidence.cuiState.replace(/_/gu, ' ')}.`;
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
    description:
      "Financial-statement (bilanț) year series by CUI, plus computed latest year and a latest-vs-prior trajectory (exact decimals at the inputs' own scale). Source observations by CUI, not company membership: the CUI may have no directory company (no core organization, or a public NGO/public body) - it is not necessarily a company. Statements are withheld when a known organization for the CUI is non-public. Values are the exact ORIGINAL source strings; employees is a bigint string. Each year carries sourceSystem (anaf FY2019+, mfp FY2008-2018), source (the publisher URL, never guessed: for anaf the CURRENT ANAF query of that statement's year and CUI, which can differ from the retained capture and is no custody proof; statementProfileHash fingerprints the indicator layout, not values) and qualification under the active published admission policy: assessment (not_assessed never means reported), policy version/digest/approval date, 21 metric statuses and the evaluator's netResult. Only a value whose status is reported is qualified for use, sums or comparison (the net result only via qualification.netResult); held values stay visible with their status and hold reason. trajectory deltas use reported values only and name the reason when null (reporting_form_changed = the two years are on different reporting forms, or IFRS-file years, known from ifrsFormYears or longFormOnly (filerClass ir), lie between them: such years are not comparable). qualityAssessment carries dated, warn-only legacy anomaly flags plus assessedYears (years with any flag corpus-wide, context only): advisory context, not admission. A missing flag is NOT an assessment: a statement without a flag is unassessed, neither checked nor clean, in any year. longFormOnly lists statements kept outside the typed series by policy (long format only, e.g. MFP IFRS filers, filerClass ir): year, class and anchor file only (file-level: no row is named), no figures; those years are not missing filings, and figures for them come only from ifrsFormYears. longFormOnly null = unknown (the ledger is not readable here), [] = none. A CUI with only long-format statements answers years [] and latest null. ifrsFormYears carries the figures of the Ministry of Finance IFRS-file years (filerClass ir, FY2012-2018): turnover (the reporting form's net turnover, not an IFRS income-statement sales line), netProfit, netLoss, netResult (only when both legs were filed) and employees (a headcount, never money), each with its file URL, capture and line. They are source observations with a verified mapping, outside the admission policy: not qualified, never part of years, latest or trajectory, and null means no figure (a blank source cell, or a layout without exactly one verified rule for the metric), never 0. ifrsFormYears null = unknown (the views are not readable here; no year is marked then), [] = none. Each typed year carries reportingForm: ifrs with formEvidence (FY2019+: ANAF published it on its IFRS statement layout), or null = not marked, never the ordinary form. Years are not joinable, additive or comparable across a change of form or across an unmarked or missing year; the net result of an IFRS-form typed year comes only from qualification.netResult.",
    inputShape: { cui: z.string().describe('CUI/CIF (digits only).') },
    async handler(args): Promise<McpToolOutput> {
      const cui = strArg(args, 'cui');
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
          query: { cui },
          summary: `No financials for CUI ${cui}.`,
        };
      const ifrsYears = f.ifrsFormYears?.length ?? 0;
      return {
        ok: true,
        kind: 'financials',
        query: { cui },
        ...(f.latest?.source.url != null && {
          link: f.latest.source.url,
          meta: { linkScope: 'latest_statement_publisher' },
        }),
        item: { ...f, qualityAssessment: res.value.qualityAssessment },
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
          '.',
      };
    },
  };

  const listCompanies: KernelMcpTool = {
    name: 'list_companies',
    description:
      "Filterable directory company list (bounded), pinned to ONE ONRC edition (meta.registry). Registry criteria status/county/caenCode/onrcCaen must all hold on the SAME resolved identifier: status = ANY public original observation with that code (1048 matches even next to a conflicting code), county = the identifier's derived-geography county (code like CJ or name), caenCode = a qualified CURRENT ONRC class observation of that code in ANY known revision (short tokens, unknown revisions and unlabeled keys never match; no older editions, not the ANAF fiscal CAEN code), onrcCaen = exact '<revision>:<code>' (rev0..rev3). legalForm and registrationDate (the date ONRC RECORDED, never founding) use the CUI's qualified values. exclude/absence forms need complete evidence: unknown, partial or unresolved never counts as absence; a CAEN exclusion needs complete CAEN coverage (unparsed or unknown-revision rows make it partial) and means no qualified class match, not that no source row carries the code. ANAF fields (vatPayer, declaredFiscallyInactive, mainCaenCode) are independent; declaredFiscallyInactive=false is only ANAF's list state, not an ONRC status. The list is refused while no edition is published (an error, not an empty list). Sorts: name (directory name)/registrationDate/cui. Returns rows + bounded total (≤10,000; totalEstimated flags the cap) + meta.registryScope, which the next page takes as registryScope; a changed scope refuses the page (paging restarts at page 1). With q, the next page also takes meta.nameCandidates as nameCandidates: a changed name-candidate set refuses the page (paging restarts at page 1).",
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
      const res = await makeCompanyList(deps, {
        filter: filterArg(args),
        ...(q !== '' && { q }),
        sort,
        page,
        ...(registryScope !== '' && { expectedScopeKey: registryScope }),
        ...(nameCandidates !== '' && { expectedCandidateKey: nameCandidates }),
      });
      if (res.isErr()) return mcpToolError('list', res.error);
      const { rows, total, totalEstimated, caveats, registry, scopeKey, candidateKey } = res.value;
      return {
        ok: true,
        kind: 'list',
        query: { filter: filterArg(args), sort, page: page.page, pageSize: page.pageSize },
        link: `${clientBaseUrl}/companies`,
        items: rows,
        // Structured totals so an agent can tell a capped estimate (≥10,000) from an
        // exact count without parsing the summary text (audit H6).
        meta: {
          linkScope: 'company_hub',
          totalCount: total,
          totalEstimated,
          pageCount: rows.length,
          registry: mcpRegistry(registry),
          registryScope: scopeKey,
          ...(candidateKey !== '' && { nameCandidates: candidateKey }),
          ...(caveats.length > 0 && { caveats }),
        },
        summary:
          `${n(rows.length)} company(ies) on page ${n(page.page)}` +
          `; ${totalEstimated ? '≥' : ''}${n(total)} match(es)` +
          (caveats.length > 0 ? `. ${caveats.join('; ')}` : '') +
          `. ${registrySentence(registry)}.`,
      };
    },
  };

  const countyProfile: KernelMcpTool = {
    name: 'company_county_profile',
    description:
      "Count-ranked company aggregate over EXACTLY the company-list predicates and one pinned ONRC edition (meta.registry), with the filtered population as denominator and a coverage block. county/status: each company counts once, under its complete consensus value (county key = county code, label = canonical name; status label = API nomenclature) or an explicit basis bucket ((multiple_values), (partial_observations), (missing), (unresolved), (not_in_edition)) - never coerced into a value. caenDivision: buckets '<revision>:<division>' ('unknown:' for an unknown revision) of the public ONRC observations on identifiers that satisfy the filter's same-identifier criteria; a company counts once per bucket and buckets overlap, so they do not sum to the population. caenDivision needs the companies named by cui: a cui eq, or a cui in list of at most 10,000 CUIs, which other predicates may narrow. Without one (no filter, a county, a status), or with a CAEN-code predicate (caenCode, onrcCaen, also under exclude), the tool answers an error, never a partial result. Refused while no edition is published (an error, never zeros). Value-weighted (\"biggest by turnover\") rankings are NOT offered (count-only).",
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
      const res = await makeCompanyCountyProfile(deps, groupBy, filterArg(args));
      if (res.isErr()) return mcpToolError('aggregate', res.error);
      const top = res.value.groups[0];
      return {
        ok: true,
        kind: 'aggregate',
        query: { groupBy, filter: filterArg(args) },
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
    description:
      'CUI directory-spine company overview under the CURRENT ONRC edition (NOT the whole ONRC registry): total spine companies; activeCompanies = companies with ANY public original 1048 observation (counted on its own; a company with a conflicting code is active here and in the (multiple_values) status bucket); the status consensus mix with explicit basis buckets; and the top 10 county consensus buckets among active companies. caenDivisions is null: the CAEN buckets of active companies are not computed (not available, never zero); CAEN division buckets are offered only for companies named by cui (at most 10,000). Takes no arguments. Cached per registry scope: every call rechecks the current scope, never serves figures of another edition, and errors (never zeros) when no edition is published. computedAt says when the legs ran.',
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
    description:
      "Bounded newest-first page (first 1..50, default 20) of the ANAF-ASSUMED main activity's history for a directory company by CUI: kind outcomes (each change of status, ANAF token, candidates, selected exact ONRC key with its frozen label, correction or policy) or evidence (each change of the fiscal observation, its dates, raw custody or ONRC diagnostics). Derivation and source-observation history: derivedAt / evidenceAt are when this platform derived or recorded it, anaf.statusDate is ANAF's requested status date; none of them is a legal effective date or when the company changed activity. anafWithdrawn / onrcWithdrawn mean the source is no longer public or the edition no longer published: the suppressed fields are withheld, not empty. state unavailable = this runtime cannot read the history (unknown, not empty). Policy anaf-assumed-main-caen-v1; anaf.sourceSnapshotId is null when the evidence has no fiscal source. after = endCursor continues to the next page; the cursor is bound to the CUI and kind.",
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
    description:
      'The current ONRC registry envelope (state PUBLISHED / UNPUBLISHED / WITHDRAWN / UNAVAILABLE, edition, source date, interpretation/dimension/eligibility versions, publication and access epochs), its scope key, the accessible published editions, the edition-bound filter fields and the known CAEN revisions. The envelope can change between calls. A non-published state means registry facts are unavailable, never zero. Takes no arguments.',
    inputShape: {},
    async handler(): Promise<McpToolOutput> {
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
