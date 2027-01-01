/**
 * Companies module — repository over the live `companies_v2.*` + allowed `core.*`
 * schema (plan §3). The ONLY place that reads `companies_v2.*`. Reads through the
 * kernel's typed Kysely instance (`Kysely<ProdDatabase>` augmented by
 * `shell/db/schema.ts`).
 *
 * Contracts enforced here:
 *  - **link-not-merge** (§2.1): a company is addressed by normalized CUI; per-CUI
 *    seeks hit `organizations_cui_uq`; `org_id` is projected for identity only and
 *    NEVER used as a cross-source key or reassigned.
 *  - **`is_active` dropped** (§13-R1): v2 has no `fiscal_status.is_active`;
 *    no method recreates it.
 *  - **ONRC registry edition** (scrapper 20261003T172000): every registry read
 *    goes through the public `onrc_published_*` views bound to the pinned
 *    scope's `edition_id` (`registry-sql.ts`). The legacy registry projection
 *    (registrations, registration history/identifiers, status flags, CAEN
 *    profile, EU branches, source snapshots) is not read: no fallback when
 *    the registry is unpublished, withdrawn or unreadable.
 *  - **directory population**: public `company` spines of `core.organizations`
 *    (no rekey, rename, re-kind or privacy write; a spine without an edition
 *    profile is `not_in_edition`, never legally unregistered).
 *  - **no-unaccent name search** (§15.7): the pg fallback folds diacritics in TS
 *    and is hard-capped; the default path is Meili. The repo never calls `unaccent()`.
 *  - **money/bigint as strings** (§14.1): cast `::text` at the SQL boundary;
 *    `employees` never coerced to a JS number.
 *  - **NOT flows** (§4.3): this repo never reads `flows.money_flows`.
 *  - **privacy allowlist on every `companies_v2` table read**: each consumed
 *    table carries `privacy_class`, and every read, join, filter, count and
 *    existence probe pins it to `public`. On a LEFT JOIN the predicate sits
 *    in the ON clause, so a public organization whose auxiliary row is
 *    non-public reads exactly like one with no auxiliary row. The ONRC views
 *    apply their own public, parent and row predicates.
 */

import { sql, type Kysely, type RawBuilder, type SqlBool } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import { buildEntitiesFilter } from '@/modules/shared/core/filters/index.js';
import {
  MAX_SERVED_CUI_DIGITS,
  asksForPerson,
  databaseError,
  invalidInput,
  isCountyTerritory,
  isNaturalPersonForm,
  normalizeCui,
  parseCuiLiteral,
  offsetFor,
  organizationRowIsPublic,
  readGenerationControl,
  searchEntitiesByName,
  toConditionBuilders,
  witnessGeneration,
  type ApiError,
  type FilterInput,
  type MeiliClient,
  type NaturalPersonFormRepo,
  type OffsetParams,
} from '@/modules/shared/index.js';
import { foldDiacritics } from '@/modules/shared/shell/repo/fold.js';

import {
  fieldOf,
  isNullValue,
  normalizeCountyNeedle,
  requireAggregateDriver,
  splitVirtual,
} from './filter-helpers.js';
import {
  readMainActivity,
  readMainActivityHistory,
  readMainActivityHistoryVisibility,
  readMainActivityWitness,
  type MainHistoryPageRequest,
} from './main-activity-sql.js';
import {
  caenActivitiesOf,
  mapCountyDisplayName,
  mapFinancialYear,
  mapIfrsFormYear,
  mapLongFormStatement,
  mapReportingFormMark,
  mapQualityFlag,
  mapFiscal,
  statusFlagsOf,
  territoryOf,
  type FinancialRow,
} from './mappers.js';
import {
  FOLD_FROM,
  FOLD_TO,
  captureRegistryScope,
  confirmRegistryScope,
  countyNameOf,
  editionParam,
  inTextList,
  noProfileColumns,
  profileColumns,
  profileFromRow,
  profileJoin,
  readActiveCuis,
  readActivityAggregate,
  readActivityFiscal,
  readCaenCatalogCandidates,
  readCaenObservations,
  readDiffSides,
  readPublishedEditions,
  readQualifiedNames,
  resolutionCounty,
  type QualifiedName,
  readRegistryEvidence,
  registryConditions,
  type ProfileColumnsRow,
} from './registry-sql.js';
import {
  ACTIVITY_AGGREGATE_GROUP_BOUND,
  activityCatalogCodes,
  type CompanyActivityEvidence,
} from '../../core/activity-selection.js';
import {
  CAEN_DIVISION_MAX_COMPANIES,
  COMPANY_AGGREGATE_DRIVING_FIELDS,
  caenDivisionScopeRefusal,
  companiesFilterSpec,
  type CaenDivisionScopeRefusal,
} from '../../core/filters.js';
import {
  compatStatus,
  companyNamesRefusal,
  displayName,
  isOnrcQualifiedCui,
  isPublished,
  onrcCaenKey,
  onrcIdentifierKey,
  registryCapabilityLost,
  registryNotPublished,
  registryScopeKey,
  servedCompanyName,
  singleIdentifierKey,
  usesRegistryFilters,
  type CompanyRegistryEnvelope,
  type RegistryUnavailableCause,
} from '../../core/registry.js';
import { markReportingForms } from '../../core/reporting-form.js';
import {
  COMPANY_FINANCIAL_METRICS,
  COMPANY_TERRITORY_COVERAGE_NOTE,
  type CaenCodeHit,
  type CompanyEntitySlice,
  type CompanyFinancialQualityAssessment,
  type CompanyRegistrationDiffData,
  type CompanyFinancialYear,
  type CompanyGroupBy,
  type CompanyGroupCount,
  type CompanyIfrsFormSeries,
  type CompanyListRow,
  type CompanyLongFormStatement,
  type CompanyNameHit,
  type CompanyReportingFormMark,
  type CompanySort,
} from '../../core/types.js';

import type { CompanyMainActivityHistoryKind } from '../../core/main-activity.js';
import type {
  CompaniesRepository,
  CompanyCountByResult,
  CompanyListResult,
  CompanyPresenceCounts,
  CompanyProfileData,
} from '../../core/ports.js';

type Db = Kysely<import('@/modules/shared/index.js').ProdDatabase>;

const LIST_TOTAL_CAP = 10_000;
const NAME_FALLBACK_SCAN = 200;
/** The most companies a name resolves to, and the candidates the index is asked for. */
const MAX_NAME_HITS = 50;

/** What each caenDivision refusal tells the caller: the rule, and what to change. */
const CAEN_DIVISION_REFUSALS: Readonly<
  Record<CaenDivisionScopeRefusal, (bound: number) => string>
> = {
  cuiRequired: (bound) =>
    `groupBy=caenDivision is read per named company: the filter needs a cui eq or a cui in list of at most ${String(bound)} CUIs. A county, a status or another predicate is not enough on its own; beside the cui list it narrows it`,
  cuiListTooLong: (bound) =>
    `groupBy=caenDivision is served for at most ${String(bound)} companies: shorten the cui list`,
  caenPredicate: () =>
    'groupBy=caenDivision does not accept a CAEN-code predicate (caenCode or onrcCaen, also under exclude): remove it; the answer lists the divisions of the named companies',
};

const caenDivisionRefused = (reason: CaenDivisionScopeRefusal, bound: number): ApiError =>
  invalidInput(CAEN_DIVISION_REFUSALS[reason](bound), 'filter');

const composeWhere = (conds: readonly RawBuilder<unknown>[]): RawBuilder<SqlBool> =>
  conds.length === 0 ? sql<SqlBool>`true` : sql<SqlBool>`${sql.join(conds, sql` and `)}`;

/**
 * The kernel's positive `privacy_class = 'public'` allowlist for the RAW-SQL
 * legs (list, count and aggregate statements). Kysely-built queries pin the
 * same class through checked column references.
 */
const publicRow = organizationRowIsPublic;

/** The ANAF fiscal row every list/aggregate/slice reads beside the spine `o` (public in ON). */
const FISCAL_JOIN = sql`left join companies_v2.fiscal_status f on f.cui = o.cui and ${publicRow('f.privacy_class')}`;

/** The pinned profile join (published) or nothing (any other state: views untouched). */
const registryJoin = (scope: CompanyRegistryEnvelope): RawBuilder<unknown> =>
  isPublished(scope) ? profileJoin(scope.editionId) : sql``;

/** The profile columns (published) or the same names as NULLs. */
const registryColumns = (scope: CompanyRegistryEnvelope): RawBuilder<unknown> =>
  isPublished(scope) ? profileColumns : noProfileColumns;

/** ANAF's main-activity label by its OWN reported revision (none when unknown). */
const fiscalMainLabel = sql<string | null>`(select cc.label from core.classification_codes cc
  where cc.system = 'caen_' || nullif(f.main_caen_rev, '') and cc.code = f.main_caen_code limit 1)`;

/**
 * Standalone financial history by CUI (CD-08, user decision 2026-10-03) is a
 * set of attributed SOURCE OBSERVATIONS, not company membership: a public
 * statement stays readable when the CUI has no core organization (13,151 MFP
 * statements for 2,449 CUIs) or a public non-company one (1,107 statements on
 * 360 NGO/public/unknown CUIs). No kind or existence gate. It is denied only
 * when a KNOWN core organization for the CUI is not public — a NULL class
 * fails closed (`is distinct from`). Zero current rows are affected (census:
 * 0 non-public parents); it keeps a later withdrawal of an organization from
 * leaking through its statements. Used inside a correlated NOT EXISTS.
 */
const PARENT_PRIVACY_ALLOWED = 'public';

/**
 * Source as-of dates (CD-13), never write or fetch times:
 *  - ONRC: the pinned edition's source publication date (the envelope's
 *    `sourcePublishedAt`); null unless an edition is published.
 *  - ANAF: `f.status_date`, the state date ANAF answered for (the dimension the
 *    analytics release exports as `anaf_status_date`), never the retrieval or
 *    write time. NULL stays unknown.
 */
const onrcAsOf = (scope: CompanyRegistryEnvelope): string | null =>
  isPublished(scope) ? scope.sourcePublishedAt : null;

/**
 * The full financials column list of `companies_v2.financials as fin` (cast
 * money/bigint → text): the exact ORIGINAL source values, never qualified or
 * rewritten here.
 */
const financialColumns = () =>
  [
    // The statement's own identity: the ANAF query is bound to it, and a batch
    // read maps rows of several CUIs through one mapper.
    'fin.cui',
    'fin.year',
    'fin.source_system',
    'fin.source_snapshot_id',
    'fin.statement_profile_hash',
    'fin.metric_rule_version',
    'fin.source_url',
    sql<string | null>`fin.turnover::text`.as('turnover'),
    sql<string | null>`fin.net_profit::text`.as('net_profit'),
    sql<string | null>`fin.net_loss::text`.as('net_loss'),
    sql<string | null>`fin.employees::text`.as('employees'),
    sql<string | null>`fin.total_revenue::text`.as('total_revenue'),
    sql<string | null>`fin.total_expenses::text`.as('total_expenses'),
    sql<string | null>`fin.gross_profit::text`.as('gross_profit'),
    sql<string | null>`fin.gross_loss::text`.as('gross_loss'),
    sql<string | null>`fin.receivables::text`.as('receivables'),
    sql<string | null>`fin.current_assets::text`.as('current_assets'),
    sql<string | null>`fin.fixed_assets::text`.as('fixed_assets'),
    sql<string | null>`fin.cash_and_bank::text`.as('cash_and_bank'),
    sql<string | null>`fin.prepaid_expenses::text`.as('prepaid_expenses'),
    sql<string | null>`fin.deferred_income::text`.as('deferred_income'),
    sql<string | null>`fin.subscribed_capital::text`.as('subscribed_capital'),
    sql<string | null>`fin.inventories::text`.as('inventories'),
    sql<string | null>`fin.debts::text`.as('debts'),
    sql<string | null>`fin.provisions::text`.as('provisions'),
    sql<string | null>`fin.total_equity::text`.as('total_equity'),
    sql<string | null>`fin.patrimony_regie::text`.as('patrimony_regie'),
    // v2 keeps the canonical full statement in financial_indicators, not as the
    // old financials.lines jsonb. Keep the public nullable field stable.
    sql<Record<string, unknown> | null>`null::jsonb`.as('lines'),
  ] as const;

/**
 * The evaluator columns of `financial_qualification_active as q` (scraper
 * migration 20261003T170000, sql-v1). The 21 statuses travel as ONE text[] in
 * `COMPANY_FINANCIAL_METRICS` order; NULL when the LEFT JOIN found no row.
 */
const qualificationColumns = () =>
  [
    sql<string | null>`q.release_id::text`.as('q_release_id'),
    'q.policy_sha256 as q_policy_sha256',
    'q.policy_version as q_policy_version',
    'q.policy_approved_on as q_policy_approved_on',
    'q.evaluator_version as q_evaluator_version',
    'q.assessment as q_assessment',
    'q.assessment_reason as q_assessment_reason',
    sql<(string | null)[] | null>`case when q.cui is null then null else array[${sql.join(
      COMPANY_FINANCIAL_METRICS.map((metric) => sql.ref(`q.${metric}_status`))
    )}]::text[] end`.as('q_statuses'),
    sql<string | null>`q.net_result_value::text`.as('q_net_result_value'),
    'q.hold_reason as q_hold_reason',
    'q.hold_drift as q_hold_drift',
  ] as const;

/**
 * What this runtime's PostgreSQL lets the financial reads join: the sql-v1
 * qualification view and the MFP resource dimension. Each is optional by
 * design: a database without the migration or the grant still serves every
 * source financial, with `not_assessed / qualification_unavailable` and no
 * MFP URL — never an invented `reported`.
 */
interface ServingCapabilities {
  readonly qualification: boolean;
  readonly resources: boolean;
  /** The selection ledger + its public indicator witness (long-format-only statements). */
  readonly selection: boolean;
  /** The two IFRS-form views with their witness (PRIV-ZVPV): readable together or not at all. */
  readonly ifrsForm: boolean;
}

/** The capabilities of the typed and long-format statements: one probe. */
type StatementCapabilities = Pick<ServingCapabilities, 'qualification' | 'resources' | 'selection'>;

/** The capability of the two IFRS-form views: its own probe. */
type IfrsFormCapabilities = Pick<ServingCapabilities, 'ifrsForm'>;

/** No optional financial capability: the typed statements alone. */
const NO_CAPABILITIES: ServingCapabilities = {
  qualification: false,
  resources: false,
  selection: false,
  ifrsForm: false,
};

/**
 * One lazily probed capability answer (singleflight): a complete answer is
 * kept, an incomplete one is probed again after `CAPABILITY_RETRY_MS`, and a
 * probe that fails with a real error leaves nothing behind.
 */
const makeCapabilityCache = <T extends Readonly<Record<string, boolean>>>(
  probe: () => Promise<T>
): {
  readonly read: () => Promise<T>;
  readonly markUnreadable: (lost: Partial<T>, seen: T) => void;
} => {
  let entry: { at: number; promise: Promise<T> } | null = null;
  const keep = (promise: Promise<T>): void => {
    entry = { at: Date.now(), promise };
    promise.catch(() => {
      if (entry?.promise === promise) entry = null;
    });
  };
  const read = async (): Promise<T> => {
    if (entry !== null) {
      const cached = entry;
      const known = await cached.promise;
      // Replaced while this caller waited (another caller's re-probe after the
      // retry window, or a downgrade): read that entry, never probe beside it.
      if (entry !== cached) return read();
      if (
        Object.values(known).every((readable) => readable) ||
        Date.now() - cached.at < CAPABILITY_RETRY_MS
      ) {
        return known;
      }
    }
    const promise = probe();
    keep(promise);
    return promise;
  };
  /**
   * A read found capabilities unreadable after the probe. They are marked on
   * top of what the cache holds NOW, not of the snapshot the read started
   * with, so two fallbacks of one request cannot undo each other; `seen` is
   * used only when no entry is left. When the entry is a probe still in
   * flight and that probe fails, nothing is kept: its error is not replaced
   * by an answer built from older flags, and the next caller probes again.
   * Re-probed after CAPABILITY_RETRY_MS like every incomplete answer.
   */
  const markUnreadable = (lost: Partial<T>, seen: T): void => {
    const current = entry?.promise ?? Promise.resolve(seen);
    keep(current.then((known) => ({ ...known, ...lost })));
  };
  return { read, markUnreadable };
};

/** A missing or ungranted capability is re-probed this long after it was seen. */
const CAPABILITY_RETRY_MS = 10 * 60 * 1000;

/** A syntactically valid CUI no statement carries: the probe reads its plan, not data. */
const PROBE_CUI = '0';

/**
 * SQLSTATEs that mean "this runtime cannot read the capability" (undefined
 * table/column/function/schema/object, insufficient privilege). Anything else
 * is a real error and is never masked by the fallback.
 */
const CAPABILITY_SQLSTATES = new Set(['42P01', '42703', '42883', '3F000', '42704', '42501']);

const isCapabilityError = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && CAPABILITY_SQLSTATES.has(code);
};

/**
 * Two reads in parallel, and the failure that matters: a real database error
 * is the one reported, even when the other read failed first with a
 * capability SQLSTATE. `Promise.all` would report whichever settled first and
 * let a capability error hide a timeout.
 */
const settleBoth = async <A, B>(first: Promise<A>, second: Promise<B>): Promise<[A, B]> => {
  const [a, b] = await Promise.allSettled([first, second]);
  if (a.status === 'fulfilled' && b.status === 'fulfilled') return [a.value, b.value];
  const reasons = [a, b].flatMap((result): unknown[] =>
    result.status === 'rejected' ? [result.reason] : []
  );
  const reason = reasons.find((candidate) => !isCapabilityError(candidate)) ?? reasons[0];
  throw reason instanceof Error ? reason : new Error('a financial read failed');
};

interface ListConditions {
  readonly conds: RawBuilder<unknown>[];
  /** The same-identifier predicate (alias `i`) for the CAEN facet; null without one. */
  readonly identifierPredicate: RawBuilder<boolean> | null;
}

/**
 * Compile the physical (kernel-composable) filter into SQL, then add the
 * edition-bound registry predicates (`registry-sql.ts`) and `hasFinancials`.
 * Aliases: o organizations, p the pinned edition profile, f fiscal_status.
 * A registry field without a published edition is refused, never empty.
 */
const buildListConditions = (
  input: FilterInput,
  scope: CompanyRegistryEnvelope
): Result<ListConditions, ApiError> => {
  const { physical, virtual } = splitVirtual(input);
  const built = toConditionBuilders(companiesFilterSpec, physical);
  if (built.isErr()) return err(built.error);
  // P0 containment on the LIST path. `o.kind = 'company'` does not exclude
  // natural persons: all 117,688 CNP-shaped identifiers carry kind='company'
  // (they arrive via the ONRC company registry) and every one of them is a
  // PF/AF/PFA/II/IF legal form. Without this, paging the public list reached a
  // natural person's name at offset 698 — 2.95% of the table is PF, so deep
  // paging returns them steadily. Filtering the INPUT cui filter was not enough;
  // an unfiltered browse never passes a cui at all.
  //
  // Placed here so the rows query and the bounded-total subquery, which share
  // this `where`, can never disagree about the population.
  const conds: RawBuilder<unknown>[] = [
    sql`o.kind = 'company'`,
    sql`(o.cui is null or length(o.cui) <= ${sql.lit(MAX_SERVED_CUI_DIGITS)})`,
    // Same identity gate as the kernel identity repo: every row is public today,
    // the platform gates on class, not distribution (review M/M02).
    organizationRowIsPublic('o.privacy_class'),
    ...built.value,
  ];

  let identifierPredicate: RawBuilder<boolean> | null = null;
  if (usesRegistryFilters(input)) {
    if (!isPublished(scope)) return err(registryNotPublished(scope, 'registry filters'));
    const registry = registryConditions(input, scope.editionId);
    if (registry.isErr()) return err(registry.error);
    conds.push(...registry.value.conds);
    identifierPredicate = registry.value.identifierPredicate;
  }

  const hasFin = isNullValue(fieldOf(virtual, 'hasFinancials'));
  if (hasFin !== undefined) {
    // hasFinancials isNull:false → "has at least one financial row" (NOT NULL presence).
    const wantPresent = !hasFin;
    // Presence is a read too: a company whose only financial rows are
    // non-public must answer "absent", the same allowlist the row reads apply.
    conds.push(
      wantPresent
        ? sql`exists (select 1 from companies_v2.financials fz where fz.cui = o.cui and fz.privacy_class = 'public')`
        : sql`not exists (select 1 from companies_v2.financials fz where fz.cui = o.cui and fz.privacy_class = 'public')`
    );
  }

  return ok({ conds, identifierPredicate });
};

/**
 * Sorts. `name` is the directory spine's name (the core organization label,
 * not an edition observation); `registrationDate` is the pinned edition's
 * qualified RECORDED date, NULL last, CUI tie-break (refused without one).
 */
const orderByFor = (
  sort: CompanySort,
  scope: CompanyRegistryEnvelope
): Result<RawBuilder<unknown>, ApiError> => {
  switch (sort) {
    case 'registrationDate':
      if (!isPublished(scope)) return err(registryNotPublished(scope, 'recorded-date sorting'));
      return ok(sql`p.recorded_date desc nulls last, o.cui asc`);
    case 'cui':
      return ok(sql`o.cui asc`);
    case 'name':
    default:
      return ok(sql`o.name asc, o.cui asc`);
  }
};

/** One spine row with the pinned profile (or its NULL columns) and the ANAF flags. */
interface SpineRow extends ProfileColumnsRow {
  cui: string;
  org_id: string;
  core_name: string;
  is_vat_payer: boolean | null;
  is_inactive: boolean | null;
}

const spineColumns = (scope: CompanyRegistryEnvelope) => sql`
  o.cui, o.org_id::text as org_id, o.name as core_name, ${registryColumns(scope)},
  f.is_vat_payer, f.is_inactive`;

const cuiStateOf = (
  scope: CompanyRegistryEnvelope,
  inEdition: boolean
): CompanyListRow['registryCuiState'] => {
  if (isPublished(scope)) return inEdition ? 'in_edition' : 'not_in_edition';
  // A published state always carries its edition id; this arm is unreachable.
  return scope.state === 'published' ? 'not_in_edition' : scope.state;
};

const mapListRow = (
  row: SpineRow,
  scope: CompanyRegistryEnvelope,
  active: ReadonlySet<string>,
  inFormsRead: ReadonlySet<string>
): CompanyListRow => {
  const person = inFormsRead.has(row.cui);
  const profile = profileFromRow(row, person);
  const { name, nameSource } = displayName(row.core_name, profile, row.cui, person);
  const status = profile?.statusCode.value ?? null;
  return {
    cui: row.cui,
    orgId: row.org_id,
    name,
    nameSource,
    legalForm: profile?.legalForm.value ?? null,
    headlineStatus: status === null ? null : compatStatus(status),
    county: profile === null ? null : mapCountyDisplayName(profile.countyName),
    vatPayer: row.is_vat_payer,
    declaredFiscallyInactive: row.is_inactive,
    registrationDate: profile?.recordedDate.value ?? null,
    registrationDatePresent: (profile?.recordedDate.value ?? null) !== null,
    registryCuiState: cuiStateOf(scope, profile !== null),
    hasActiveObservation: profile === null ? null : active.has(row.cui),
    statusBasis: profile?.statusCode.basis ?? null,
    countyBasis: profile?.countyCode.basis ?? null,
    recordedDateBasis: profile?.recordedDate.basis ?? null,
  };
};

/**
 * Status / county facet key: the consensus value, else an explicit basis
 * bucket; a spine without a profile is `(not_in_edition)`. Each CUI lands
 * in exactly one bucket.
 */
const facetKey = (value: string, basis: string) => sql`case
  when p.cui is null then '(not_in_edition)'
  when ${sql.ref(value)} is not null then ${sql.ref(value)}
  else '(' || ${sql.ref(basis)} || ')' end`;
const facetBasis = (value: string, basis: string) => sql`case
  when p.cui is null then 'not_in_edition'
  when ${sql.ref(value)} is null then ${sql.ref(basis)} end`;

interface FlagCoverage {
  readonly years: readonly number[];
  readonly assessed_at: string | null;
}

export interface CompaniesRepoOptions {
  /**
   * The Meili index for name resolution — the kernel-configured palette index
   * (`PROD_MEILI_INDEXES[0]`, default `entities`). The previous hardcoded
   * `['organizations','companies']` pair named indexes retired with the
   * palette cutover; multiSearch answered ok-with-empty-hits on their absence,
   * so every resolve silently took the pg fallback with no log and no
   * degraded signal (SEARCH_LAYER_REVIEW_2026-08-25.md F11).
   */
  readonly meiliEntitiesIndex?: string;
  /**
   * The largest population `groupBy=caenDivision` is served for. Defaults to
   * `CAEN_DIVISION_MAX_COMPANIES`; the tests pass a small one.
   */
  readonly caenDivisionMaxCompanies?: number;
  /** Told why the registry is unavailable, for the server's log. */
  readonly registryUnavailable?: (cause: RegistryUnavailableCause) => void;
}

/**
 * @param naturalPersonForms the kernel's registry forms. Every read that serves a company name
 *   asks it once for the codes it serves, after the module's own refusals, and masks the name of
 *   a code it gives (beside the ones the pinned profile gives). Its refusal is the read's.
 */
export const makeCompaniesRepo = (
  db: Db,
  naturalPersonForms: NaturalPersonFormRepo,
  repoOptions: CompaniesRepoOptions = {}
): CompaniesRepository => {
  const meiliEntitiesIndex = repoOptions.meiliEntitiesIndex ?? 'entities';
  const caenDivisionBound = repoOptions.caenDivisionMaxCompanies ?? CAEN_DIVISION_MAX_COMPANIES;
  // The bound is written into the statement text: a wiring mistake fails here, not in SQL.
  if (!Number.isSafeInteger(caenDivisionBound) || caenDivisionBound < 1) {
    throw new Error('caenDivisionMaxCompanies must be a positive integer');
  }
  // The quality-flag coverage triple is CUI-invariant (a corpus-wide constant),
  // so recomputing it per request would heap-scan the whole flags table on every
  // profile view — and that table grows on the next derive run. Memoized with a
  // short TTL; the only cost of staleness is the range widening a few minutes
  // late after a lane re-run.
  const COVERAGE_TTL_MS = 10 * 60 * 1000;
  // Singleflight: the PROMISE is cached, so concurrent misses share one scan
  // instead of dogpiling at TTL expiry; a rejected promise is evicted so an
  // error is never served from cache.
  let coverageCache: { at: number; promise: Promise<FlagCoverage> } | null = null;
  const getFlagCoverage = (): Promise<FlagCoverage> => {
    if (coverageCache !== null && Date.now() - coverageCache.at < COVERAGE_TTL_MS) {
      return coverageCache.promise;
    }
    const promise = (async (): Promise<FlagCoverage> => {
      const row = await db
        .selectFrom('companies_v2.financial_quality_flags as qf')
        .select([
          // The SET of flagged years, not min/max: FY2020 has zero flags while
          // its neighbours have tens of thousands (measured 2026-08-25), and a
          // range would invent coverage for that interior gap. Even inside the
          // set, a missing flag is not an assessment of a statement.
          sql<number[] | null>`array_agg(distinct year order by year)`.as('years'),
          sql<string | null>`max(created_at)::date::text`.as('assessed_at'),
        ])
        // Same allowlists as the per-CUI read: neither a non-public flag row nor
        // a flag under a non-public organization may move the coverage set
        // every public caller sees.
        .where('qf.privacy_class', '=', 'public')
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('core.organizations as parent')
                .select('parent.org_id')
                .whereRef('parent.cui', '=', 'qf.cui')
                .where('parent.privacy_class', 'is distinct from', PARENT_PRIVACY_ALLOWED)
            )
          )
        )
        .executeTakeFirst();
      return { years: row?.years ?? [], assessed_at: row?.assessed_at ?? null };
    })();
    coverageCache = { at: Date.now(), promise };
    promise.catch(() => {
      if (coverageCache?.promise === promise) coverageCache = null;
    });
    return promise;
  };

  // ── financial statements: originals + source + sql-v1 qualification ─────────
  //
  // Probed lazily before the first financial read, then cached (singleflight):
  // a complete answer is kept, a missing or ungranted capability is re-probed
  // after CAPABILITY_RETRY_MS. The probes read the exact columns the reads
  // select, so a stale view (a renamed column) degrades instead of failing.
  // Only a capability SQLSTATE degrades: any other probe error (a timeout, a
  // lost connection) fails the read, and the next read probes again.
  const probeCapability = async (run: () => Promise<unknown>): Promise<boolean> => {
    try {
      await run();
      return true;
    } catch (error) {
      if (isCapabilityError(error)) return false;
      throw error;
    }
  };
  const statementCapabilities = makeCapabilityCache(async (): Promise<StatementCapabilities> => {
    const [qualification, resources, selection] = await Promise.all([
      probeCapability(() =>
        db
          .selectFrom('companies_v2.financial_qualification_active as q')
          .select(qualificationColumns())
          .where('q.cui', '=', PROBE_CUI)
          .where('q.privacy_class', '=', 'public')
          .limit(1)
          .execute()
      ),
      probeCapability(() =>
        db
          .selectFrom('companies_v2.financial_source_resources as res')
          .select('res.captured_source_url')
          .where('res.privacy_class', '=', 'public')
          .limit(1)
          .execute()
      ),
      // The exact long-format read (ledger, witness, parent), without the
      // optional file URL that the `resources` probe covers.
      probeCapability(() =>
        longFormStatements({ ...NO_CAPABILITIES, selection: true }, PROBE_CUI)
          .limit(1)
          .execute()
      ),
    ]);
    return { qualification, resources, selection };
  });
  /**
   * The IFRS-form views have their OWN probe, started only by a read that
   * needs them (the series, or a profile that asks for the form marks): a
   * read that serves no form never waits on it, and a real error of it fails
   * only the reads that need the views. Both reads as served, without the
   * optional file URL.
   */
  const ifrsFormCapabilities = makeCapabilityCache(async (): Promise<IfrsFormCapabilities> => ({
    ifrsForm: await probeCapability(() =>
      settleBoth(
        ifrsFormYears({ ...NO_CAPABILITIES, ifrsForm: true }, PROBE_CUI)
          .limit(1)
          .execute(),
        reportingFormMarks(PROBE_CUI).limit(1).execute()
      )
    ),
  }));
  /** What a typed or long-format read may join; the IFRS-form views are not part of it. */
  const servingCapabilities = async (): Promise<ServingCapabilities> => ({
    ...(await statementCapabilities.read()),
    ifrsForm: false,
  });

  /**
   * An MFP statement's provenance (CQA-14), read only where one company's
   * statements are shown: the ledger's `selection_basis` for its selected typed
   * row, and every public indicator line that contributed cells, grouped by
   * its own capture and row, with the indicators it supplied and (when readable)
   * its captured file URL. A cross-copy union lists both files; ANAF
   * statements (one answer) read null. Both are scalar subqueries over
   * one-row keys (`financial_source_selection_pkey`,
   * `financial_indicators_pkey`), so a statement is never dropped or
   * duplicated by them.
   */
  const provenanceColumns = (capabilities: ServingCapabilities) => [
    sql<string | null>`(
      select s.selection_basis from companies_v2.financial_source_selection s
      where s.cui = fin.cui and s.fiscal_year = fin.year
        and s.source_system = fin.source_system
        and s.source_snapshot_id = fin.source_snapshot_id
        and s.selection_status = 'selected_typed'
        and s.deleted_at is null and s.privacy_class = 'public'
    )`.as('selection_basis'),
    sql`case when fin.source_system = 'mfp' then (
      select coalesce(jsonb_agg(jsonb_build_object(
          'sourceSnapshotId', g.source_snapshot_id,
          'rowNumber', g.source_row_number::text,
          'url', g.url,
          'indicators', g.indicators)
        order by g.anchor desc, g.source_snapshot_id, g.source_row_number), '[]'::jsonb)
      from (
        select i.source_snapshot_id, i.source_row_number,
          ${capabilities.resources ? sql`max(res.captured_source_url)` : sql`null::text`} as url,
          jsonb_agg(jsonb_build_object('code', i.indicator_code, 'name', i.indicator_name)
            order by length(i.indicator_code), i.indicator_code) as indicators,
          bool_or(i.source_snapshot_id = fin.source_snapshot_id) as anchor
        from companies_v2.financial_indicators i
        ${
          capabilities.resources
            ? sql`left join companies_v2.financial_source_resources res
                on res.source_system = i.source_system
                and res.source_snapshot_id = i.source_snapshot_id
                and res.privacy_class = 'public'`
            : sql``
        }
        where i.cui = fin.cui and i.year = fin.year
          and i.source_system = fin.source_system
          and i.statement_profile_hash is not distinct from fin.statement_profile_hash
          and i.privacy_class = 'public'
        group by i.source_snapshot_id, i.source_row_number
      ) g
    ) end`.as('contributions'),
  ];

  /**
   * ONE statement per read (one snapshot): the public financials rows, the
   * MFP resource URL and the active publication's qualification, both LEFT
   * JOINed with their own public gate in ON, so a statement is never dropped
   * or duplicated by them (resource and view are keyed one-to-one). With
   * `provenance`, also the CQA-14 provenance columns (selection ledger
   * capability only).
   */
  const financialStatements = (
    capabilities: ServingCapabilities,
    options: { readonly provenance?: boolean } = {}
  ) =>
    db
      .selectFrom('companies_v2.financials as fin')
      .$if(capabilities.resources, (qb) =>
        qb
          .leftJoin('companies_v2.financial_source_resources as res', (join) =>
            join
              .onRef('res.source_system', '=', 'fin.source_system')
              .onRef('res.source_snapshot_id', '=', 'fin.source_snapshot_id')
              .on('res.privacy_class', '=', 'public')
          )
          .select('res.captured_source_url as resource_url')
      )
      .$if(capabilities.qualification, (qb) =>
        qb
          .leftJoin('companies_v2.financial_qualification_active as q', (join) =>
            join
              .onRef('q.cui', '=', 'fin.cui')
              .onRef('q.year', '=', 'fin.year')
              .on('q.privacy_class', '=', 'public')
          )
          .select(qualificationColumns())
      )
      .$if(options.provenance === true && capabilities.selection, (qb) =>
        qb.select(provenanceColumns(capabilities))
      )
      .select(financialColumns());

  /**
   * Run a financial read with the capabilities this runtime has. If a
   * capability disappears between the probe and the read (a revoked grant, a
   * dropped view), the read is retried once WITHOUT the optional joins and the
   * capability is re-probed later: source financials never fail because the
   * qualification layer is unavailable.
   */
  const readStatements = async <T>(
    run: (capabilities: ServingCapabilities) => Promise<T>
  ): Promise<{ rows: T; qualificationReadable: boolean }> => {
    const capabilities = await servingCapabilities();
    try {
      return { rows: await run(capabilities), qualificationReadable: capabilities.qualification };
    } catch (error) {
      if (
        !(capabilities.qualification || capabilities.resources || capabilities.selection) ||
        !isCapabilityError(error)
      ) {
        throw error;
      }
      // The IFRS-form views are not part of this statement: what is known of
      // them stays.
      statementCapabilities.markUnreadable(
        { qualification: false, resources: false, selection: false },
        capabilities
      );
      return { rows: await run(NO_CAPABILITIES), qualificationReadable: false };
    }
  };

  /**
   * The CUI's long-format-only statements (`selected_long_only`, publisher
   * mfp), newest first. The selection row alone is not proof a retained line
   * is public: EXISTS a public indicator of the SAME CUI, year, publisher,
   * anchor capture and layout. That proves the file, not the selected row, so
   * no row locator is projected. The standalone parent rule of `getFinancials`
   * applies. The anchor file URL is an optional LEFT JOIN on publisher + exact
   * snapshot with its own public gate: an unreadable or missing URL never hides
   * an observation.
   */
  const longFormStatements = (capabilities: ServingCapabilities, cui: string) =>
    db
      .selectFrom('companies_v2.financial_source_selection as s')
      .$if(capabilities.resources, (qb) =>
        qb
          .leftJoin('companies_v2.financial_source_resources as res', (join) =>
            join
              .onRef('res.source_system', '=', 's.source_system')
              .onRef('res.source_snapshot_id', '=', 's.source_snapshot_id')
              .on('res.privacy_class', '=', 'public')
          )
          .select('res.captured_source_url as resource_url')
      )
      .select([
        's.fiscal_year as year',
        's.source_system',
        // A non-string evidence value is never stringified into a class.
        sql<
          string | null
        >`case when jsonb_typeof(s.selection_evidence -> 'filer_class') = 'string' then s.selection_evidence ->> 'filer_class' end`.as(
          'filer_class'
        ),
        's.source_snapshot_id',
      ])
      .where('s.cui', '=', cui)
      .where('s.privacy_class', '=', 'public')
      .where('s.deleted_at', 'is', null)
      .where('s.selection_status', '=', 'selected_long_only')
      .where('s.source_system', '=', 'mfp')
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('companies_v2.financial_indicators as i')
            .select('i.cui')
            .whereRef('i.cui', '=', 's.cui')
            .whereRef('i.year', '=', 's.fiscal_year')
            .whereRef('i.source_system', '=', 's.source_system')
            .whereRef('i.source_snapshot_id', '=', 's.source_snapshot_id')
            .whereRef('i.statement_profile_hash', '=', 's.statement_profile_hash')
            .where('i.privacy_class', '=', 'public')
        )
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('core.organizations as parent')
              .select('parent.org_id')
              .whereRef('parent.cui', '=', 's.cui')
              .where('parent.privacy_class', 'is distinct from', PARENT_PRIVACY_ALLOWED)
          )
        )
      )
      .orderBy('s.fiscal_year', 'desc')
      .$narrowType<{ source_system: string; source_snapshot_id: string }>();

  /**
   * Long-format-only statements of one CUI. Unknown (null) when the ledger
   * or its witness is not readable; a capability lost after the probe drops
   * the optional file URL first, then reads as unknown, and is re-probed
   * later. Any other database error stays an error.
   */
  const getLongFormOnlyStatements = async (
    rawCui: string
  ): Promise<Result<readonly CompanyLongFormStatement[] | null, ApiError>> => {
    const cui = normalizeCui(rawCui);
    if (cui === null) return err(invalidInput('invalid CUI format', 'cui'));
    try {
      const capabilities = await servingCapabilities();
      if (!capabilities.selection) return ok(null);
      try {
        return ok(
          (await longFormStatements(capabilities, cui).execute()).map(mapLongFormStatement)
        );
      } catch (error) {
        if (!isCapabilityError(error)) throw error;
      }
      const withoutUrls: ServingCapabilities = { ...capabilities, resources: false };
      try {
        const rows = await longFormStatements(withoutUrls, cui).execute();
        statementCapabilities.markUnreadable({ resources: false }, capabilities);
        return ok(rows.map(mapLongFormStatement));
      } catch (error) {
        if (!isCapabilityError(error)) throw error;
        statementCapabilities.markUnreadable({ resources: false, selection: false }, capabilities);
        return ok(null);
      }
    } catch (error) {
      return err(databaseError('getLongFormOnlyStatements failed', error));
    }
  };

  /**
   * The CUI's Ministry IFRS-file years with their figures (PRIV-ZVPV), newest
   * first: ONE one-company statement over `ifrs_form_financials`, never folded
   * into the typed statements read (whose planner estimate is already
   * inflated, CQA-22). The view's own class is the most restrictive of the
   * selection row and the indicator rows it used; the long-format list's
   * witness and parent rule apply on top, so a year served here is also a
   * `longFormOnly` statement. The file URL is this repo's own LEFT JOIN with
   * its public gate in ON: the view's `source_url` has no gate and is not
   * read. Money and headcount leave as exact text.
   */
  const ifrsFormYears = (capabilities: ServingCapabilities, cui: string) =>
    db
      .selectFrom('companies_v2.ifrs_form_financials as v')
      .$if(capabilities.resources, (qb) =>
        qb
          .leftJoin('companies_v2.financial_source_resources as res', (join) =>
            join
              .onRef('res.source_system', '=', 'v.source_system')
              .onRef('res.source_snapshot_id', '=', 'v.source_snapshot_id')
              .on('res.privacy_class', '=', 'public')
          )
          .select('res.captured_source_url as resource_url')
      )
      .select([
        'v.year',
        'v.source_system',
        'v.reporting_form',
        'v.form_evidence',
        'v.statement_profile_hash',
        'v.metric_rule_version',
        sql<string | null>`v.turnover::text`.as('turnover'),
        sql<string | null>`v.net_profit::text`.as('net_profit'),
        sql<string | null>`v.net_loss::text`.as('net_loss'),
        sql<string | null>`v.net_result::text`.as('net_result'),
        sql<string | null>`v.employees::text`.as('employees'),
        'v.source_snapshot_id',
        sql<string | null>`v.source_row_number::text`.as('source_row_number'),
      ])
      .where('v.cui', '=', cui)
      .where('v.privacy_class', '=', 'public')
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('companies_v2.financial_indicators as i')
            .select('i.cui')
            .whereRef('i.cui', '=', 'v.cui')
            .whereRef('i.year', '=', 'v.year')
            .whereRef('i.source_system', '=', 'v.source_system')
            .whereRef('i.source_snapshot_id', '=', 'v.source_snapshot_id')
            .whereRef('i.statement_profile_hash', '=', 'v.statement_profile_hash')
            .where('i.privacy_class', '=', 'public')
        )
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('core.organizations as parent')
              .select('parent.org_id')
              .whereRef('parent.cui', '=', 'v.cui')
              .where('parent.privacy_class', 'is distinct from', PARENT_PRIVACY_ALLOWED)
          )
        )
      )
      .orderBy('v.year', 'desc');

  /**
   * The CUI's company-years reported on the IFRS form (PRIV-ZVPV): ONE
   * one-company statement over `statement_reporting_form`, public rows, under
   * the standalone parent rule. A mark carries no figure; it labels the typed
   * statement of the same year, publisher and layout.
   */
  const reportingFormMarks = (cui: string) =>
    db
      .selectFrom('companies_v2.statement_reporting_form as rf')
      .select([
        'rf.year',
        'rf.source_system',
        'rf.statement_profile_hash',
        'rf.reporting_form',
        'rf.form_evidence',
      ])
      .where('rf.cui', '=', cui)
      .where('rf.privacy_class', '=', 'public')
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('core.organizations as parent')
              .select('parent.org_id')
              .whereRef('parent.cui', '=', 'rf.cui')
              .where('parent.privacy_class', 'is distinct from', PARENT_PRIVACY_ALLOWED)
          )
        )
      )
      .orderBy('rf.year', 'desc');

  /**
   * Both IFRS-form reads of one CUI, in parallel. Unknown (null) when the
   * views are not readable; a capability lost after the probe drops the
   * optional file URL first, then reads as unknown, and is re-probed later.
   * Any other database error stays an error.
   */
  const getIfrsFormSeries = async (
    rawCui: string
  ): Promise<Result<CompanyIfrsFormSeries | null, ApiError>> => {
    const cui = normalizeCui(rawCui);
    if (cui === null) return err(invalidInput('invalid CUI format', 'cui'));
    const read = async (capabilities: ServingCapabilities): Promise<CompanyIfrsFormSeries> => {
      const [years, marks] = await settleBoth(
        ifrsFormYears(capabilities, cui).execute(),
        reportingFormMarks(cui).execute()
      );
      return { years: years.flatMap(mapIfrsFormYear), marks: marks.flatMap(mapReportingFormMark) };
    };
    try {
      // The views' own probe, and the statements' probe for the file URL join.
      const [views, statements] = await settleBoth(
        ifrsFormCapabilities.read(),
        statementCapabilities.read()
      );
      if (!views.ifrsForm) return ok(null);
      const capabilities: ServingCapabilities = { ...statements, ...views };
      const withoutUrls: ServingCapabilities = { ...capabilities, resources: false };
      for (const attempt of capabilities.resources ? [capabilities, withoutUrls] : [capabilities]) {
        try {
          const series = await read(attempt);
          if (attempt !== capabilities) {
            statementCapabilities.markUnreadable({ resources: false }, statements);
          }
          return ok(series);
        } catch (error) {
          if (!isCapabilityError(error)) throw error;
        }
      }
      // The read without the URL join failed too, so the resource join was
      // not the cause: only the views are marked unreadable.
      ifrsFormCapabilities.markUnreadable({ ifrsForm: false }, views);
      return ok(null);
    } catch (error) {
      return err(databaseError('getIfrsFormSeries failed', error));
    }
  };

  /**
   * The form marks of a profile's own typed years, read only for a profile
   * that asks for them (`formMarks`): a profile that serves no form never
   * waits on this statement. No mark (every year unmarked) when the views are
   * not readable, also when that is found out by this read; they are re-probed
   * later. Any other error is real.
   */
  const readFormMarks = async (cui: string): Promise<readonly CompanyReportingFormMark[]> => {
    const views = await ifrsFormCapabilities.read();
    if (!views.ifrsForm) return [];
    try {
      return (await reportingFormMarks(cui).execute()).flatMap(mapReportingFormMark);
    } catch (error) {
      if (!isCapabilityError(error)) throw error;
      ifrsFormCapabilities.markUnreadable({ ifrsForm: false }, views);
      return [];
    }
  };

  /**
   * ANAF fiscal row of one CUI (mandatory: its own public gate), with the main
   * activity's catalog label by its own revision (optional). The catalog is
   * presentation data: a catalog this runtime cannot read (a capability
   * SQLSTATE) re-reads the row without it, so the label is null (never a
   * label of another revision) and every fiscal fact stays. An unreadable
   * fiscal row still fails: the re-read cannot reach it either.
   */
  const fiscalRow = (cui: string, withLabel: boolean) =>
    db
      .selectFrom('companies_v2.fiscal_status as f')
      .select([
        'f.is_vat_payer',
        'f.is_inactive',
        'f.main_caen_code',
        'f.main_caen_rev',
        'f.status_date',
        (withLabel ? fiscalMainLabel : sql<string | null>`null::text`).as('main_caen_label'),
      ])
      .where('f.cui', '=', cui)
      .where('f.privacy_class', '=', 'public')
      .limit(1)
      .executeTakeFirst();
  const readFiscal = async (cui: string) => {
    try {
      return await fiscalRow(cui, true);
    } catch (error) {
      if (!isCapabilityError(error)) throw error;
      return fiscalRow(cui, false);
    }
  };

  // ── detail (per-CUI fan-out) ────────────────────────────────────────────────
  const getProfileData = async (
    rawCui: string,
    scope: CompanyRegistryEnvelope,
    options: { readonly formMarks?: boolean } = {}
  ): Promise<Result<CompanyProfileData | null, ApiError>> => {
    const cui = normalizeCui(rawCui);
    if (cui === null) return err(invalidInput('invalid CUI format', 'cui'));
    const refusal = companyNamesRefusal(scope);
    if (refusal !== null) return err(refusal);
    try {
      // Presence first via the cheap org seek (organizations_cui_uq).
      const org = await db
        .selectFrom('core.organizations')
        .select(['org_id', 'cui', 'name'])
        .where('cui', '=', cui)
        .where('kind', '=', 'company')
        .where(organizationRowIsPublic('privacy_class'))
        .limit(1)
        .executeTakeFirst();
      if (org === undefined) return ok(null);
      const forms = await naturalPersonForms.naturalPersonCodes([cui]);
      if (forms.isErr()) return err(forms.error);
      const person = forms.value.has(cui);

      // ONRC evidence of the pinned edition (or the envelope state alone),
      // ANAF fiscal and the financial statements: independent reads, so the
      // safe fiscal/financial content stays available when ONRC is not (the
      // capture pins `unavailable` when the registry footprint is unreadable).
      // An evidence read that loses the registry capability AFTER the capture
      // is not a database failure: the whole attempt, partial evidence
      // included, is discarded as a moved scope and re-pinned.
      const [fiscal, fin, formMarks, registry] = await Promise.all([
        readFiscal(cui),
        readStatements((capabilities) =>
          financialStatements(capabilities, { provenance: true })
            .where('fin.cui', '=', cui)
            // The CHECK admits 'personal_moderate'/'restricted'; all rows are
            // public today, but the platform gates on class, not distribution.
            .where('fin.privacy_class', '=', 'public')
            .orderBy('fin.year', 'desc')
            .execute()
        ),
        // Its own one-company statement, beside the statements read, and only
        // for a profile that serves the form of its years.
        options.formMarks === true ? readFormMarks(cui) : [],
        readRegistryEvidence(db, scope, cui, isOnrcQualifiedCui(cui), person).then(
          (evidence) => ({ evidence, lost: false as const }),
          (error: unknown) => {
            if (isPublished(scope) && isCapabilityError(error)) {
              return { evidence: null, lost: true as const };
            }
            throw error;
          }
        ),
      ]);
      if (registry.lost) return err(registryCapabilityLost());

      const evidence = registry.evidence;
      const profile = evidence.profile;
      const { name, nameSource } = displayName(org.name, profile, cui, person);
      const status = profile?.statusCode.value ?? null;
      const territory = territoryOf(profile);

      const data: CompanyProfileData = {
        cui,
        orgId: org.org_id,
        name,
        nameSource,
        legalForm: profile?.legalForm.value ?? null,
        codInmatriculare: singleIdentifierKey(evidence),
        registrationDate: profile?.recordedDate.value ?? null,
        registrationDatePresent: (profile?.recordedDate.value ?? null) !== null,
        headlineStatus: status === null ? null : compatStatus(status),
        statusFlags: statusFlagsOf(evidence.statusObservations),
        territory,
        // Never an address: the edition exposes derived geography only.
        address: { display: '', county: territory?.countyName ?? null, locality: null },
        fiscal: mapFiscal(fiscal),
        caenActivities: caenActivitiesOf(evidence.caenObservations, fiscal),
        // v2 person/role tables are privacy_class='restricted'. Keep the public
        // field stable but do not leak representative names without an API gate.
        representatives: [],
        financials: markReportingForms(
          fin.rows.map((r) => mapFinancialYear(r, fin.qualificationReadable)),
          formMarks
        ),
        // Not part of the ONRC edition contract; the legacy projection is not read.
        euBranches: [],
        registry: evidence,
        asOf: { onrc: onrcAsOf(scope), anaf: fiscal?.status_date ?? null },
      };
      return ok(data);
    } catch (error) {
      return err(databaseError('getProfileData failed', error));
    }
  };

  const getFinancials = async (
    rawCui: string
  ): Promise<Result<readonly CompanyFinancialYear[], ApiError>> => {
    const cui = normalizeCui(rawCui);
    if (cui === null) return err(invalidInput('invalid CUI format', 'cui'));
    try {
      // Source observations by CUI (CD-08): public rows, unless a KNOWN core
      // organization for the CUI is non-public. No kind or existence gate.
      // Each statement carries its sql-v1 qualification from the same read.
      const { rows, qualificationReadable } = await readStatements((capabilities) =>
        financialStatements(capabilities, { provenance: true })
          .where('fin.cui', '=', cui)
          .where('fin.privacy_class', '=', 'public')
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom('core.organizations as parent')
                  .select('parent.org_id')
                  .whereRef('parent.cui', '=', 'fin.cui')
                  .where('parent.privacy_class', 'is distinct from', PARENT_PRIVACY_ALLOWED)
              )
            )
          )
          .orderBy('fin.year', 'desc')
          .execute()
      );
      return ok(rows.map((r) => mapFinancialYear(r, qualificationReadable)));
    } catch (error) {
      return err(databaseError('getFinancials failed', error));
    }
  };

  /**
   * The CUI's public identity values in the pinned edition and in the newest
   * accessible published edition with an earlier source date. Not published,
   * or a CUI outside the qualified namespace: no edition side is read.
   */
  const getRegistrationDiffData = async (
    rawCui: string,
    scope: CompanyRegistryEnvelope
  ): Promise<Result<CompanyRegistrationDiffData, ApiError>> => {
    const cui = normalizeCui(rawCui);
    if (cui === null) return err(invalidInput('invalid CUI format', 'cui'));
    if (!isPublished(scope)) return ok({ registry: scope, later: null, earlier: null });
    try {
      if (!isOnrcQualifiedCui(cui)) {
        // Outside the edition namespace: never linked to edition evidence.
        const absent = {
          editionId: scope.editionId,
          sourcePublishedAt: scope.sourcePublishedAt,
          inEdition: false,
          values: { legalName: [], legalForm: [], county: [], locality: [] },
          valuesComplete: true,
        };
        return ok({ registry: scope, later: absent, earlier: null });
      }
      const forms = await naturalPersonForms.naturalPersonCodes([cui]);
      if (forms.isErr()) return err(forms.error);
      const sides = await readDiffSides(db, scope, cui, forms.value.has(cui));
      return ok({ registry: scope, later: sides.later, earlier: sides.earlier });
    } catch (error) {
      // Edition views and territory names only: a capability failure here is
      // the registry footprint lost under the pin (a moved scope).
      if (isCapabilityError(error)) return err(registryCapabilityLost());
      return err(databaseError('getRegistrationDiffData failed', error));
    }
  };

  const getFinancialQualityAssessment = async (
    rawCui: string
  ): Promise<Result<CompanyFinancialQualityAssessment, ApiError>> => {
    const cui = normalizeCui(rawCui);
    if (cui === null) return err(invalidInput('invalid CUI format', 'cui'));
    try {
      // Defence-in-depth: the table measures 100% public today, but the platform
      // rule gates on class, not on today's distribution — positive allowlist.
      const [rows, coverage] = await Promise.all([
        db
          .selectFrom('companies_v2.financial_quality_flags as qf')
          .select([
            'year',
            'flag_code',
            'metric_name',
            'severity',
            sql<string | null>`numeric_value::text`.as('numeric_value'),
            sql<string | null>`threshold_value::text`.as('threshold_value'),
          ])
          .where('qf.cui', '=', cui)
          .where('qf.privacy_class', '=', 'public')
          // The same parent rule as the statements they qualify (CD-08).
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom('core.organizations as parent')
                  .select('parent.org_id')
                  .whereRef('parent.cui', '=', 'qf.cui')
                  .where('parent.privacy_class', 'is distinct from', PARENT_PRIVACY_ALLOWED)
              )
            )
          )
          .orderBy('qf.year', 'desc')
          .orderBy('qf.flag_code', 'asc')
          .execute(),
        // Corpus-wide context, MEASURED not hardcoded: the years holding at
        // least one flag. The table stores dated anomalies only and is not
        // tied to a statement revision (flags 25 Aug, facts rebuilt 27 Sep), so
        // a CUI-year without a flag is UNASSESSED, never checked-and-clean.
        getFlagCoverage(),
      ]);
      return ok({
        assessedYears: coverage.years,
        assessedAt: coverage.assessed_at,
        flags: rows.map(mapQualityFlag),
      });
    } catch (error) {
      return err(databaseError('getFinancialQualityAssessment failed', error));
    }
  };

  // ── activity selection evidence (Company.activitySelection) ─────────────────

  /**
   * The bounded exact CAEN aggregate of the CUI in the pinned edition, its
   * public fiscal row with the database-decided form, usability, policy and
   * catalog membership, and the catalog candidates of every code the
   * selection may name (display only). Null without a published edition or
   * for a CUI outside the edition's qualified namespace. Every relation,
   * column and function read here is in the registry footprint: a capability
   * failure is the footprint lost under the pin (a moved scope), never an
   * empty aggregate or a guessed form.
   */
  const getActivityEvidence = async (
    rawCui: string,
    scope: CompanyRegistryEnvelope
  ): Promise<Result<CompanyActivityEvidence | null, ApiError>> => {
    const cui = normalizeCui(rawCui);
    if (cui === null) return err(invalidInput('invalid CUI format', 'cui'));
    if (!isPublished(scope) || !isOnrcQualifiedCui(cui)) return ok(null);
    try {
      const [fiscal, groups] = await Promise.all([
        readActivityFiscal(db, cui),
        readActivityAggregate(db, scope.editionId, cui, ACTIVITY_AGGREGATE_GROUP_BOUND),
      ]);
      // An overflow is refused by the selection: no catalog read for it.
      const catalog =
        groups.length > ACTIVITY_AGGREGATE_GROUP_BOUND
          ? new Map()
          : await readCaenCatalogCandidates(db, activityCatalogCodes(groups, fiscal?.code ?? null));
      return ok({ groups, fiscal, catalog });
    } catch (error) {
      if (isCapabilityError(error)) return err(registryCapabilityLost());
      return err(databaseError('activity selection evidence read failed', error));
    }
  };

  // ── ANAF-assumed main activity (four public views; optional) ──────────────
  const getMainActivity = (rawCui: string, options: { readonly flags: boolean }) => {
    const cui = normalizeCui(rawCui);
    if (cui === null) return Promise.resolve(err(invalidInput('invalid CUI format', 'cui')));
    return readMainActivity(db, cui, options);
  };
  const getMainActivityHistoryVisibility = (
    rawCui: string,
    kind: CompanyMainActivityHistoryKind,
    ids: readonly string[]
  ) => {
    const cui = normalizeCui(rawCui);
    if (cui === null) return Promise.resolve(err(invalidInput('invalid CUI format', 'cui')));
    return readMainActivityHistoryVisibility(db, cui, kind, ids);
  };
  const readMainWitness = (rawCui: string) => {
    const cui = normalizeCui(rawCui);
    if (cui === null) return Promise.resolve(err(invalidInput('invalid CUI format', 'cui')));
    return readMainActivityWitness(db, cui);
  };
  const getMainActivityHistory = (rawCui: string, request: MainHistoryPageRequest) => {
    const cui = normalizeCui(rawCui);
    if (cui === null) return Promise.resolve(err(invalidInput('invalid CUI format', 'cui')));
    return readMainActivityHistory(db, cui, request);
  };

  // ── list / filter ───────────────────────────────────────────────────────────
  /**
   * Rows and the bounded total share ONE WHERE over the same spine population
   * and the same pinned edition: every spine row joins at most one profile
   * (primary key) and the registry criteria are semijoins, so a CUI is listed
   * and counted once.
   */
  const listCompanies = async (
    filter: FilterInput,
    sort: CompanySort,
    page: OffsetParams,
    scope: CompanyRegistryEnvelope
  ): Promise<Result<CompanyListResult, ApiError>> => {
    const condsRes = buildListConditions(filter, scope);
    if (condsRes.isErr()) return err(condsRes.error);
    const order = orderByFor(sort, scope);
    if (order.isErr()) return err(order.error);
    // After the refusals of the criteria themselves, which say more.
    const refusal = companyNamesRefusal(scope);
    if (refusal !== null) return err(refusal);
    const where = composeWhere(condsRes.value.conds);
    try {
      const rows = await sql<SpineRow>`
        select ${spineColumns(scope)}
        from core.organizations o
        ${registryJoin(scope)}
        ${FISCAL_JOIN}
        where ${where}
        order by ${order.value}
        limit ${page.pageSize} offset ${offsetFor(page)}`.execute(db);

      // Bounded total (§14.4): count over a LIMIT cap+1 subquery so a large
      // unfiltered list never scans 3.99M rows — `estimated` flags the cap.
      const countRow = await sql<{ cnt: string }>`
        select count(*)::text as cnt from (
          select 1 from core.organizations o
          ${registryJoin(scope)}
          ${FISCAL_JOIN}
          where ${where}
          limit ${LIST_TOTAL_CAP + 1}
        ) capped`.execute(db);
      const rawCount = Number(countRow.rows[0]?.cnt ?? 0);
      const estimated = rawCount > LIST_TOTAL_CAP;
      const total = estimated ? LIST_TOTAL_CAP : rawCount;

      const [active, forms] = await Promise.all([
        isPublished(scope)
          ? readActiveCuis(
              db,
              scope.editionId,
              rows.rows.filter((r) => r.p_cui !== null).map((r) => r.cui)
            )
          : new Set<string>(),
        naturalPersonForms.naturalPersonCodes(rows.rows.map((r) => r.cui)),
      ]);
      if (forms.isErr()) return err(forms.error);
      return ok({
        rows: rows.rows.map((r) => mapListRow(r, scope, active, forms.value)),
        total,
        estimated,
      });
    } catch (error) {
      return err(databaseError('listCompanies failed', error));
    }
  };

  /** Exact population count (no cap) for the cached hub; same predicates as the list. */
  const countCompanies = async (
    filter: FilterInput,
    scope: CompanyRegistryEnvelope
  ): Promise<Result<number, ApiError>> => {
    const condsRes = buildListConditions(filter, scope);
    if (condsRes.isErr()) return err(condsRes.error);
    const where = composeWhere(condsRes.value.conds);
    try {
      const result = await sql<{ cnt: string }>`
        select count(*)::text as cnt
        from core.organizations o
        ${registryJoin(scope)}
        ${FISCAL_JOIN}
        where ${where}`.execute(db);
      return ok(Number(result.rows[0]?.cnt ?? 0));
    } catch (error) {
      return err(databaseError('countCompanies failed', error));
    }
  };

  // ── resolution / discovery ──────────────────────────────────────────────────
  /**
   * The first `limit` spine-validated candidates with their labels: the pinned edition's qualified
   * name when it has one, else the core organization name, attributed either way.
   * Search-index text is never a label and never presence evidence. A name that is served masked is
   * a candidate only when the search asks for it in full, and no other counts toward the limit.
   */
  const labelHits = async (
    q: string,
    found: readonly { cui: string; coreName: string; score: number | null }[],
    limit: number,
    scope: CompanyRegistryEnvelope
  ): Promise<Result<CompanyNameHit[], ApiError>> => {
    if (found.length === 0) return ok([]);
    // Every candidate, also one outside the edition's namespace: its directory name is served.
    const forms = await naturalPersonForms.naturalPersonCodes(found.map((c) => c.cui));
    if (forms.isErr()) return err(forms.error);
    const candidates = found
      .filter((c) => !forms.value.has(c.cui) || asksForPerson(q, c.cui, c.coreName))
      .slice(0, limit);
    const onrcNames = isPublished(scope)
      ? await readQualifiedNames(
          db,
          scope.editionId,
          candidates.map((c) => c.cui).filter(isOnrcQualifiedCui),
          forms.value
        )
      : new Map<string, QualifiedName>();
    return ok(
      candidates.map((c): CompanyNameHit => {
        const qualified = onrcNames.get(c.cui);
        const onrc = qualified?.name ?? null;
        const person = forms.value.has(c.cui) || qualified?.naturalPersonForm === true;
        const county =
          person || onrc === null ? null : mapCountyDisplayName(qualified?.county ?? null);
        return {
          dim: 'name',
          value: c.cui,
          label: onrc ?? servedCompanyName(c.coreName, person) ?? c.cui,
          cui: c.cui,
          confidence: c.score,
          labelSource: onrc === null ? 'core_organization' : 'onrc_edition',
          ...(county !== null && { registryCounty: county }),
        };
      })
    );
  };

  const resolveByName = async (
    q: string,
    limit: number,
    meili: MeiliClient | null,
    scope: CompanyRegistryEnvelope
  ): Promise<Result<{ hits: readonly CompanyNameHit[]; degraded: boolean }, ApiError>> => {
    const refusal = companyNamesRefusal(scope);
    if (refusal !== null) return err(refusal);
    const capped = Math.min(Math.max(Math.floor(limit), 1), MAX_NAME_HITS);
    // PRIMARY: the palette index, filtered to identities that play the
    // `company` ROLE. `roles` rather than `doc_type`: the palette collapses
    // one document per identity, so a CUI that is also a public entity
    // presents as `organization` — the role filter still finds it, and the
    // kind='company' validation below keeps the §link-not-merge contract.
    // The filter builder always pins privacy_class = "public".
    // A witnessed generation can supply candidates across a scope change.
    // Flag stale matches even though the labels come from the pinned scope.
    let engineNotCurrent = true;
    if (meili !== null) {
      const before = await readGenerationControl(meili, meiliEntitiesIndex);
      const m = await searchEntitiesByName(meili, before, q, meiliEntitiesIndex, {
        policy: 'baseline',
        filter: buildEntitiesFilter({ roles: ['company'] }),
        // More than are shown: a name that is served masked can fall out (`labelHits`).
        limit: MAX_NAME_HITS,
      });
      const witness = m.isOk()
        ? witnessGeneration(before, await readGenerationControl(meili, meiliEntitiesIndex))
        : null;
      if (m.isOk() && witness?.witnessed === true && isPublished(scope)) {
        engineNotCurrent = witness.control.registryScopeKey !== registryScopeKey(scope);
        // Collect candidate CUIs (ordered by Meili score), then VALIDATE them
        // against core.organizations(kind='company').
        // Search-index titles are never kept: labels come from the spine/edition.
        const ordered: { cui: string; score: number | null }[] = [];
        const seen = new Set<string>();
        for (const hit of m.value.hits) {
          if (hit.attrs['privacy_class'] !== 'public') continue;
          // Palette docs key CUI identities by doc_key (= the CUI); `cuis` is
          // the mapper-derived all-numeric identifier subset. No `attrs.cui`
          // exists on palette docs — that was the retired per-source shape.
          const raw = hit.docKey ?? hit.cuis?.[0];
          const cui = typeof raw === 'string' ? parseCuiLiteral(raw) : null;
          if (cui === null || seen.has(cui)) continue;
          seen.add(cui);
          ordered.push({ cui, score: hit.score });
        }
        if (ordered.length > 0) {
          try {
            const valid = await db
              .selectFrom('core.organizations')
              .select(['cui', 'name'])
              .where('kind', '=', 'company')
              .where(organizationRowIsPublic('privacy_class'))
              .where(
                'cui',
                'in',
                ordered.map((o) => o.cui)
              )
              .execute();
            const nameByCui = new Map(
              valid
                .filter((v): v is { cui: string; name: string } => v.cui !== null)
                .map((v) => [v.cui, v.name])
            );
            const candidates = ordered.flatMap((o) => {
              const coreName = nameByCui.get(o.cui);
              return coreName === undefined ? [] : [{ cui: o.cui, coreName, score: o.score }];
            });
            const hits = await labelHits(q, candidates, capped, scope);
            if (hits.isErr()) return err(hits.error);
            if (hits.value.length > 0) return ok({ hits: hits.value, degraded: engineNotCurrent });
          } catch (error) {
            return err(databaseError('resolveByName validation failed', error));
          }
        }
        // A witnessed engine with no company-role hit for this query → pg fallback.
      }
    }
    // pg fallback when no usable candidates remain (the words in the registry's order): capped,
    // kind='company'-scoped, TS diacritic fold. No unaccent,
    // no trigram-index reliance (§15.7). The LIMIT caps the matches returned,
    // not the rows visited: a scan can still cover the whole table, within the
    // pool's 15 s statement timeout.
    // Deterministic (CQA-28): an unordered LIMIT returned whichever matches a
    // parallel or synchronized seq scan reached first, so identical calls drew
    // different candidates (5 sets in 5 calls for 'dacia', 1,361 matches) and
    // a bound directory cursor was refused. The capped set is now the first
    // NAME_FALLBACK_SCAN matches in unique-CUI order. The plan is the planner's
    // choice: an organizations_cui_uq walk that stops at the cap ('dacia', 388 ms)
    // or walks the whole index for a few matches ('qx', 1,296 ms), or a full
    // parallel seq scan with a top-N sort ('construct', 538 ms). Chronos
    // 2026-10-17: 0.1-1,300 ms ordered against 0.7-1,200 ms unordered; a forced
    // full index walk without a match took 647 ms. Measured, re-validate at full
    // scale.
    const folded = foldDiacritics(q);
    if (folded === '') return ok({ hits: [], degraded: engineNotCurrent });
    try {
      const needle = '%' + folded.replace(/[%_\\]/gu, '\\$&') + '%';
      const rows = await db
        .selectFrom('core.organizations')
        .select(['cui', 'name', 'normalized_name', 'county_name'])
        .where('kind', '=', 'company')
        .where(organizationRowIsPublic('privacy_class'))
        .where('cui', 'is not', null)
        // Same containment as the list path, in SQL rather than after the scan:
        // the callers already drop withheld hits from the OUTPUT, but a scan
        // capped at NAME_FALLBACK_SCAN would let natural persons consume the cap
        // and silently starve real company matches for a common surname.
        .where(sql<boolean>`length(cui) <= ${sql.lit(MAX_SERVED_CUI_DIGITS)}`)
        .where(sql<boolean>`coalesce(normalized_name, name) ilike ${needle} escape '\\'`)
        .orderBy('cui')
        .limit(NAME_FALLBACK_SCAN)
        .execute();
      const ranked = rows
        .flatMap((r) => (r.cui === null ? [] : [{ r, cui: r.cui }]))
        .map(({ r, cui }) => {
          const hay = foldDiacritics(r.normalized_name ?? r.name);
          const idx = hay.indexOf(folded);
          // Clamp to ≤1.0: an exact prefix match on a short name would otherwise
          // exceed 1.0 (e.g. 1.125) and break the [0,1] confidence contract (M10).
          const score = idx < 0 ? 0 : Math.min(1, 1 / (1 + idx) + 1 / (1 + hay.length));
          return { cui, coreName: r.name, score };
        })
        // Equal scores keep CUI order, independent of the order rows arrive in.
        .sort((a, b) =>
          b.score !== a.score ? b.score - a.score : a.cui < b.cui ? -1 : a.cui > b.cui ? 1 : 0
        );
      const hits = await labelHits(q, ranked, capped, scope);
      if (hits.isErr()) return err(hits.error);
      return ok({ hits: hits.value, degraded: engineNotCurrent });
    } catch (error) {
      return err(databaseError('resolveByName fallback failed', error));
    }
  };

  /**
   * The edition's identifier lookup: the input normalized exactly as the
   * edition normalizes identifier tokens (`onrcIdentifierKey`), an exact key
   * match in the pinned edition's PUBLIC RESOLVED identifier groups, then the
   * public `company` spine. No old/new number inference, no ambiguous or held
   * group (those are not in the public view), one hit per CUI. Refused while
   * no edition is published (never answered from the legacy identifiers).
   */
  const findByRegistrationNumber = async (
    cod: string,
    scope: CompanyRegistryEnvelope
  ): Promise<Result<readonly CompanyNameHit[], ApiError>> => {
    const key = onrcIdentifierKey(cod);
    if (key === null) return ok([]);
    if (!isPublished(scope)) return err(registryNotPublished(scope, 'registration-number lookup'));
    try {
      const rows = await sql<{
        cui: string;
        core_name: string;
        onrc_name: string | null;
        registry_county: string | null;
        p_legal_form: string | null;
        p_eligibility_reason: string | null;
      }>`
        select i.cui, o.name as core_name, p.name as onrc_name, ${resolutionCounty} as registry_county,
               p.legal_form as p_legal_form, p.eligibility_reason as p_eligibility_reason
        from companies_v2.onrc_published_identifier_profiles i
        join core.organizations o
          on o.cui = i.cui and o.kind = 'company' and ${organizationRowIsPublic('o.privacy_class')}
            and length(o.cui) <= ${sql.lit(MAX_SERVED_CUI_DIGITS)}
        left join companies_v2.onrc_published_profiles p
          on p.edition_id = i.edition_id and p.cui = i.cui
        where i.edition_id = ${editionParam(scope.editionId)} and i.identifier_key = ${key}
        order by i.cui
        limit 50`.execute(db);
      if (rows.rows.length === 0) return ok([]);
      const forms = await naturalPersonForms.naturalPersonCodes(rows.rows.map((r) => r.cui));
      if (forms.isErr()) return err(forms.error);
      const seen = new Set<string>();
      const hits: CompanyNameHit[] = [];
      for (const r of rows.rows) {
        if (seen.has(r.cui)) continue;
        seen.add(r.cui);
        const naturalPerson =
          forms.value.has(r.cui) ||
          isNaturalPersonForm({
            eligibilityReason: r.p_eligibility_reason,
            legalForm: r.p_legal_form,
          });
        const onrc = servedCompanyName(r.onrc_name, naturalPerson);
        const county =
          naturalPerson || onrc === null ? null : mapCountyDisplayName(r.registry_county ?? null);
        hits.push({
          dim: 'regnum',
          value: r.cui,
          label: onrc ?? servedCompanyName(r.core_name, naturalPerson) ?? r.cui,
          cui: r.cui,
          confidence: null,
          labelSource: onrc === null ? 'core_organization' : 'onrc_edition',
          ...(county !== null && { registryCounty: county }),
        });
      }
      return ok(hits);
    } catch (error) {
      return err(databaseError('findByRegistrationNumber failed', error));
    }
  };

  /**
   * Resolve a CAEN query to codes. The dim is "prefix/division resolution", so a
   * numeric/code-like query resolves by CODE (exact, then prefix) — NOT only by
   * label text (audit C4: previously `q:"6201"` did a label ILIKE and returned 0).
   * A free-text query still matches the Romanian label. Exact-code hits rank
   * first, then code-prefix, then label matches.
   */
  const resolveCaen = async (
    label: string,
    limit: number
  ): Promise<Result<readonly CaenCodeHit[], ApiError>> => {
    const capped = Math.min(Math.max(Math.floor(limit), 1), 50);
    const q = label.trim();
    if (q === '') return ok([]);
    const esc = (s: string): string => s.replace(/[\\%_]/gu, (m) => `\\${m}`);
    const codePrefix = esc(q) + '%';
    const labelPattern = '%' + esc(q) + '%';
    try {
      const rows = await db
        .selectFrom('core.classification_codes')
        .select(['code', 'system', 'label'])
        .where(sql<boolean>`system like 'caen\\_%' escape '\\'`)
        .where(
          sql<boolean>`(code = ${q} or code like ${codePrefix} escape '\\' or label ilike ${labelPattern} escape '\\')`
        )
        // exact code first, then code-prefix, then shortest code (broadest division) — label-only matches fall to the end.
        .orderBy(sql`(code = ${q}) desc`)
        .orderBy(sql`(code like ${codePrefix} escape '\\') desc`)
        .orderBy(sql`length(code) asc`)
        .orderBy('code', 'asc')
        .limit(capped)
        .execute();
      return ok(
        rows.map((r) => {
          const rev = r.system.replace(/^caen_/u, '');
          return { code: r.code, rev, key: onrcCaenKey(rev, r.code), label: r.label };
        })
      );
    } catch (error) {
      return err(databaseError('resolveCaen failed', error));
    }
  };

  const resolveCounty = async (q: string): Promise<Result<readonly string[], ApiError>> => {
    const folded = normalizeCountyNeedle(q);
    try {
      // Canonical county names of PUBLIC county territories (the territory hub):
      // a county name is a county, never a coerced multiple/unknown state.
      const result = await sql<{ county_name: string | null }>`
        select distinct t.county_name from core.territories t
        where t.privacy_class = 'public' and t.county_name is not null and ${isCountyTerritory('t')}
          and regexp_replace(lower(translate(t.county_name, ${FOLD_FROM}, ${FOLD_TO})), '^(judetul|municipiul) ', '')
            like ${'%' + folded.replace(/[%_\\]/gu, '\\$&') + '%'} escape '\\'
        order by t.county_name
        limit 50`.execute(db);
      const names = result.rows
        .map((r) => mapCountyDisplayName(r.county_name))
        .filter((c): c is string => c !== null);
      return ok([...new Set(names)]);
    } catch (error) {
      return err(databaseError('resolveCounty failed', error));
    }
  };

  // ── aggregates (count-ranked) ───────────────────────────────────────────────
  interface CountRow {
    key: string;
    basis: string | null;
    label: string | null;
    cnt: string;
    matched: string;
    unmatched: string;
  }
  /**
   * Facets over EXACTLY the list's predicates (same compiler, same pinned
   * edition). County/status: each CUI once, under its consensus value or an
   * explicit basis bucket; denominator = the population. CAEN division:
   * (revision, division) buckets of the public observations on identifiers
   * that satisfy the filter's same-identifier criteria, distinct CUIs per
   * bucket, overlapping; denominator = the population, counted in the same
   * statement. It is served for companies NAMED by the filter: a `cui` eq or
   * a `cui` in list of at most `CAEN_DIVISION_MAX_COMPANIES`, which other
   * predicates may narrow, and no CAEN-code predicate. Anything else is
   * refused and the grouping issues no statement.
   * Every grouping needs a published edition (never an empty facet).
   */
  const countBy = async (
    groupBy: CompanyGroupBy,
    filter: FilterInput,
    scope: CompanyRegistryEnvelope
  ): Promise<Result<CompanyCountByResult, ApiError>> => {
    // groupBy=county still needs a selective predicate; avoid broad county scans.
    if (groupBy === 'county') {
      const gate = requireAggregateDriver(
        filter,
        COMPANY_AGGREGATE_DRIVING_FIELDS,
        'county / status / caenCode / onrcCaen'
      );
      if (gate.isErr()) return err(gate.error);
    }
    if (!isPublished(scope)) return err(registryNotPublished(scope, `the ${groupBy} grouping`));
    // The grouping is read per NAMED company: the filter must carry a cui
    // inclusion within the bound and no CAEN-code predicate. Decided on the
    // filter, before it is compiled (`caenDivisionScopeRefusal` has the why).
    if (groupBy === 'caenDivision') {
      const refusal = caenDivisionScopeRefusal(filter, caenDivisionBound);
      if (refusal !== null) return err(caenDivisionRefused(refusal, caenDivisionBound));
    }
    const editionId = scope.editionId;
    const condsRes = buildListConditions(filter, scope);
    if (condsRes.isErr()) return err(condsRes.error);
    const where = composeWhere(condsRes.value.conds);
    const identifierPredicate = condsRes.value.identifierPredicate ?? sql<boolean>`true`;

    try {
      if (groupBy === 'caenDivision') {
        // Per named CUI: a LATERAL with its own GROUP BY (never flattened
        // into a set join), both views bound to the outer CUI, so the
        // (edition, cui) indexes serve it. A set join gives the planner no
        // CUI to bind: it expects one row from the published CAEN view,
        // which holds every observation of the edition, and then reads
        // core.organizations once per observation row, whatever the size of
        // the scope. The unfiltered request ran for the whole 45 s budget
        // that form had; both are gone.
        //
        // ONE statement under the pool's statement timeout: the scope, its
        // population, and the buckets. The population row comes back with or
        // without a bucket, so the denominator needs no second read.
        //
        // The filter was already held to the bound above (a CUI is one
        // company at most). The statement bounds itself as well: the scope is
        // cut at bound + 1, the per-CUI reads run only within the bound, and
        // a population above it is refused below, never served in part.
        const result = await sql<{
          key: string | null;
          revision: string | null;
          cnt: string | null;
          population: string;
        }>`
          with filtered as materialized (
            select o.cui as cui
            from core.organizations o
            ${registryJoin(scope)}
            ${FISCAL_JOIN}
            where ${where}
            limit ${sql.lit(caenDivisionBound + 1)}
          ),
          population as materialized (select count(*) as n from filtered),
          buckets as (
            select cd.key, cd.revision, count(distinct fil.cui) as cnt
            from filtered fil
            cross join lateral (
              select coalesce(c.caen_revision, 'unknown') || ':' || left(c.caen_code, 2) as key,
                     c.caen_revision as revision
              from companies_v2.onrc_published_identifier_profiles i
              join companies_v2.onrc_published_caen_observations c
                on c.edition_id = i.edition_id and c.identifier_key = i.identifier_key and c.cui = i.cui
              where i.edition_id = ${editionParam(editionId)} and i.cui = fil.cui
                and ${identifierPredicate}
                and c.cui = fil.cui
                and c.caen_code is not null and c.caen_class_state = 'class'
              group by 1, 2
            ) cd
            where (select n from population) <= ${sql.lit(caenDivisionBound)}
            group by 1, 2
            order by count(distinct fil.cui) desc, 1
            limit 500
          )
          select b.key, b.revision, b.cnt::text as cnt, p.n::text as population
          from population p
          left join buckets b on true
          order by b.cnt desc nulls last, b.key
        `.execute(db);
        const population = Number(result.rows[0]?.population ?? 0);
        if (population > caenDivisionBound) {
          return err(caenDivisionRefused('cuiListTooLong', caenDivisionBound));
        }
        const groups: CompanyGroupCount[] = result.rows.flatMap((r) =>
          r.key === null || r.cnt === null
            ? []
            : [
                {
                  key: r.key,
                  label: null,
                  count: Number(r.cnt),
                  basis: r.revision === null ? 'unknown_revision' : null,
                },
              ]
        );
        return ok({
          groups,
          denominator: population,
          coverage: {
            territoryMatched: null,
            territoryUnmatched: null,
            note: COMPANY_TERRITORY_COVERAGE_NOTE,
          },
        });
      }
      const value = groupBy === 'status' ? 'p.status_code' : 'p.county_code';
      const basis = groupBy === 'status' ? 'p.status_basis' : 'p.county_basis';
      // Territory coverage rides as two FILTER columns in the same grouped
      // scan; each CUI lands in exactly one bucket, so the sums are exact.
      // County names are looked up once per bucket, after grouping.
      const result = await sql<CountRow>`
        select g.key, g.basis,
          ${groupBy === 'county' ? sql`case when g.basis is null then ${countyNameOf(sql`g.key`)} end` : sql`null::text`} as label,
          g.cnt, g.matched, g.unmatched
        from (
          select ${facetKey(value, basis)} as key, ${facetBasis(value, basis)} as basis,
            count(*) as n,
            count(*)::text as cnt,
            count(*) filter (where p.uat_siruta_code is not null)::text as matched,
            count(*) filter (where p.uat_siruta_code is null)::text as unmatched
          from core.organizations o
          ${registryJoin(scope)}
          ${FISCAL_JOIN}
          where ${where}
          group by 1, 2
        ) g
        order by g.n desc, g.key limit 500
      `.execute(db);
      const groups: CompanyGroupCount[] = result.rows.map((r) => ({
        key: r.key,
        label:
          groupBy === 'status'
            ? r.basis === null
              ? compatStatus(r.key).label
              : null
            : mapCountyDisplayName(r.label),
        count: Number(r.cnt),
        basis: r.basis,
      }));
      return ok({
        groups,
        // Every CUI is in exactly one bucket (≤ ~90 buckets, under the cap).
        denominator: groups.reduce((s, g) => s + g.count, 0),
        coverage: {
          territoryMatched: result.rows.reduce((s, r) => s + Number(r.matched), 0),
          territoryUnmatched: result.rows.reduce((s, r) => s + Number(r.unmatched), 0),
          note: COMPANY_TERRITORY_COVERAGE_NOTE,
        },
      });
    } catch (error) {
      return err(databaseError('countBy failed', error));
    }
  };

  // ── contributor support ─────────────────────────────────────────────────────
  interface SliceRow extends SpineRow {
    anaf_as_of: string | null;
  }

  /** The public `company` spine rows of these CUIs with their pinned profile and ANAF flags. */
  const readSpineRows = (cuis: readonly string[], scope: CompanyRegistryEnvelope) =>
    sql<SliceRow>`
      select ${spineColumns(scope)}, f.status_date::text as anaf_as_of
      from core.organizations o
      ${registryJoin(scope)}
      ${FISCAL_JOIN}
      where ${inTextList(sql`o.cui`, cuis)} and o.kind = 'company'
        and ${organizationRowIsPublic('o.privacy_class')}
        and length(o.cui) <= ${sql.lit(MAX_SERVED_CUI_DIGITS)}`.execute(db);

  const servedCompanyCuis = async (
    cuis: readonly string[]
  ): Promise<Result<ReadonlySet<string>, ApiError>> => {
    const normalized = [
      ...new Set(cuis.map((c) => normalizeCui(c)).filter((c): c is string => c !== null)),
    ];
    if (normalized.length === 0) return ok(new Set<string>());
    try {
      const rows = await sql<{ cui: string }>`
        select o.cui from core.organizations o
        where ${inTextList(sql`o.cui`, normalized)} and o.kind = 'company'
          and ${organizationRowIsPublic('o.privacy_class')}
          and length(o.cui) <= ${sql.lit(MAX_SERVED_CUI_DIGITS)}`.execute(db);
      return ok(new Set(rows.rows.map((row) => row.cui)));
    } catch (error) {
      return err(databaseError('servedCompanyCuis failed', error));
    }
  };

  /** Pure assembly: the latest financial is fetched separately and passed in. */
  const sliceFromRow = (
    row: SliceRow,
    scope: CompanyRegistryEnvelope,
    latestFin: FinancialRow | null,
    qualificationReadable: boolean,
    inFormsRead: ReadonlySet<string>
  ): CompanyEntitySlice => {
    const person = inFormsRead.has(row.cui);
    const profile = profileFromRow(row, person);
    const { name, nameSource } = displayName(row.core_name, profile, row.cui, person);
    const status = profile?.statusCode.value ?? null;
    return {
      cui: row.cui,
      name,
      nameSource,
      legalForm: profile?.legalForm.value ?? null,
      headlineStatus: status === null ? null : compatStatus(status),
      vatPayer: row.is_vat_payer,
      declaredFiscallyInactive: row.is_inactive,
      registrationDate: profile?.recordedDate.value ?? null,
      registrationDatePresent: (profile?.recordedDate.value ?? null) !== null,
      territory: territoryOf(profile),
      latestFinancial:
        latestFin !== null ? mapFinancialYear(latestFin, qualificationReadable) : null,
      registryCuiState: cuiStateOf(scope, profile !== null),
      registry: scope,
      asOf: { onrc: onrcAsOf(scope), anaf: row.anaf_as_of },
    };
  };

  /**
   * Latest financial year per CUI in ONE query (DISTINCT ON walks
   * financials_pkey), with the same source and qualification as the profile.
   */
  const latestFinancialsByCui = async (
    cuis: readonly string[]
  ): Promise<{ rows: Map<string, FinancialRow>; qualificationReadable: boolean }> => {
    if (cuis.length === 0) return { qualificationReadable: false, rows: new Map() };
    const { rows, qualificationReadable } = await readStatements((capabilities) =>
      financialStatements(capabilities)
        .where('fin.cui', 'in', [...cuis])
        .where('fin.privacy_class', '=', 'public')
        .distinctOn('fin.cui')
        .orderBy('fin.cui')
        .orderBy('fin.year', 'desc')
        .execute()
    );
    const out = new Map<string, FinancialRow>();
    for (const r of rows) out.set(r.cui, r);
    return { qualificationReadable, rows: out };
  };

  const profileSlicesForCuis = async (
    cuis: readonly string[],
    scope: CompanyRegistryEnvelope
  ): Promise<Result<ReadonlyMap<string, CompanyEntitySlice>, ApiError>> => {
    const refusal = companyNamesRefusal(scope);
    if (refusal !== null) return err(refusal);
    const normalized = [
      ...new Set(cuis.map((c) => normalizeCui(c)).filter((c): c is string => c !== null)),
    ];
    if (normalized.length === 0) return ok(new Map());
    try {
      const [rows, latest] = await Promise.all([
        readSpineRows(normalized, scope),
        latestFinancialsByCui(normalized),
      ]);
      // After the rows: only the codes that are served are asked about.
      const forms = await naturalPersonForms.naturalPersonCodes(rows.rows.map((row) => row.cui));
      if (forms.isErr()) return err(forms.error);
      const out = new Map<string, CompanyEntitySlice>();
      for (const row of rows.rows) {
        out.set(
          row.cui,
          sliceFromRow(
            row,
            scope,
            latest.rows.get(row.cui) ?? null,
            latest.qualificationReadable,
            forms.value
          )
        );
      }
      return ok(out);
    } catch (error) {
      return err(databaseError('profileSlicesForCuis failed', error));
    }
  };

  const presenceCounts = async (
    rawCui: string,
    scope: CompanyRegistryEnvelope
  ): Promise<Result<CompanyPresenceCounts | null, ApiError>> => {
    const cui = normalizeCui(rawCui);
    if (cui === null) return err(invalidInput('invalid CUI format', 'cui'));
    const refusal = companyNamesRefusal(scope);
    if (refusal !== null) return err(refusal);
    try {
      const spine = await readSpineRows([cui], scope);
      const row = spine.rows[0];
      if (row === undefined) return ok(null);
      const forms = await naturalPersonForms.naturalPersonCodes([cui]);
      if (forms.isErr()) return err(forms.error);
      const person = forms.value.has(cui);
      const profile = profileFromRow(row, person);
      // The badge counts exactly what the profile lists: the same caen
      // observations and the same ANAF fiscal CAEN code through the same builder.
      const [fin, fiscal, caen] = await Promise.all([
        db
          .selectFrom('companies_v2.financials')
          .select(sql<string>`count(*)`.as('cnt'))
          .where('cui', '=', cui)
          .where('privacy_class', '=', 'public')
          .executeTakeFirst(),
        readFiscal(cui),
        isPublished(scope) && profile !== null
          ? readCaenObservations(db, scope.editionId, cui)
          : Promise.resolve({ rows: [], truncated: false }),
      ]);
      const { name, nameSource } = displayName(row.core_name, profile, cui, person);
      const status = profile?.statusCode.value ?? null;
      return ok({
        cui,
        name,
        nameSource,
        registryCuiState: cuiStateOf(scope, profile !== null),
        headlineStatus: status === null ? null : compatStatus(status).label,
        financials: Number(fin?.cnt ?? 0),
        caenActivities: caenActivitiesOf(caen.rows, fiscal).length,
        representatives: 0,
        onrcAsOf: onrcAsOf(scope),
        anafAsOf: row.anaf_as_of,
      });
    } catch (error) {
      return err(databaseError('presenceCounts failed', error));
    }
  };

  const publishedEditions = async (scope: CompanyRegistryEnvelope) => {
    try {
      return ok(await readPublishedEditions(db, scope));
    } catch (error) {
      return err(databaseError('publishedEditions failed', error));
    }
  };

  return {
    captureRegistryScope: () => captureRegistryScope(db, repoOptions.registryUnavailable),
    confirmRegistryScope: (scope, cuis) => confirmRegistryScope(db, scope, cuis),
    getProfileData,
    getFinancials,
    getLongFormOnlyStatements,
    getIfrsFormSeries,
    getFinancialQualityAssessment,
    getRegistrationDiffData,
    getActivityEvidence,
    getMainActivity,
    readMainActivityWitness: readMainWitness,
    getMainActivityHistory,
    readMainActivityHistoryVisibility: getMainActivityHistoryVisibility,
    listCompanies,
    countCompanies,
    resolveByName,
    findByRegistrationNumber,
    resolveCaen,
    resolveCounty,
    countBy,
    servedCompanyCuis,
    presenceCounts,
    profileSlicesForCuis,
    publishedEditions,
  };
};
