/**
 * PNRR module — repository over the live `pnrr.*` schema (plan §3).
 *
 * The ONLY place that reads `pnrr.*`. Reads through the kernel's typed Kysely
 * instance (`Kysely<ProdDatabase>` augmented by `shell/db/schema.ts`). Money is
 * cast `::text` at the SQL boundary (precision-safe strings, never floats); ids
 * stay strings. Cursor lists use the kernel envelope keyed on the collection's
 * sort tuple; the `fhash` binds the cursor to the active filter set (§14.3).
 *
 * Grain gate (§14.6): these are the authoritative PNRR-native facts (payments,
 * commitments, awards). They are NEVER summed across grains; cross-source flow
 * totals go through the kernel FlowsRepo, not here. PII (§8.2): no method selects
 * `announcement_contacts_private`, `is_personal_recipient`, `attrs`, or `*_raw`.
 */

import { Decimal } from 'decimal.js';
import { sql, type Kysely, type RawBuilder, type SqlBool } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  type ApiError,
  type CollectionFilterSpec,
  type CursorPage,
  type FilterInput,
  type ProdDatabase,
  buildNextCursor,
  databaseError,
  decodeCursor,
  filterHash,
  FOLDED_PATTERN_MAX,
  foldDiacritics,
  foldedPattern,
  fhashFor,
  invalidInput,
  isWithheldOrganizationIdentifier,
  parseCuiLiteral,
  serviceUnavailable,
  toConditionBuilders,
} from '@/modules/shared/index.js';

import {
  boolEq,
  eqValue,
  fieldOf,
  hasField,
  inValues,
  intEq,
  omitFields,
  requireDrivingPredicate,
  validateVirtualFilters,
} from './filter-helpers.js';
import {
  mapAcquisition,
  mapAnnouncement,
  mapCommitment,
  mapComponent,
  mapContractor,
  mapEntity,
  mapFirmContract,
  mapLot,
  mapMeasure,
  mapPayment,
  mapProgramIndicator,
  mapSnapshot,
  num,
  publicOrganizationIdentity,
  type CommitmentRow,
  type FirmContractRow,
  type SnapshotRow,
} from './mappers.js';
import {
  MIPE_INDICATORS_LANE,
  MIPE_PROJECTS_LANE,
  bindScopedMipeRelease,
  hasScopedLane,
  servedReleaseId,
  type ActiveReleaseRow,
  type LedgerLaneRow,
  type ScopedReleaseBinding,
} from './mipe-release-binding.js';
import {
  combinedRows,
  isCurrentProjectRow,
  projectPage,
  repeatingRows,
  withAllRows,
  type CombinedRow,
} from './project-rows.js';
import {
  pnrrAcquisitionsFilterSpec,
  pnrrCommitmentsFilterSpec,
  pnrrContractorsFilterSpec,
  pnrrEntitiesFilterSpec,
  pnrrMeasuresFilterSpec,
  pnrrPaymentsFilterSpec,
  pnrrProjectsFilterSpec,
  normalizePnrrFilter,
  normalizePnrrPaymentFilter,
  normalizePnrrScopedFilter,
} from '../../core/filters.js';
import { projectKeyOf, type BuyerProject } from '../../core/firm-contracts.js';
import {
  PNRR_GRAIN_NOTE,
  PNRR_PAYMENT_COUNTY_NOTE,
  type PnrrAcquisition,
  type PnrrAcquisitionDetail,
  type PnrrCommitment,
  type PnrrCommitmentSnapshot,
  type PnrrComponent,
  type PnrrContractor,
  type PnrrContractorRankBy,
  type PnrrContractorRankRow,
  type PnrrEntity,
  type PnrrEntityProfile,
  type PnrrFirmContractPage,
  type PnrrFundingApplicationListing,
  type PnrrFundingCall,
  type PnrrCatalogResource,
  type PnrrDocumentReference,
  type PnrrMeasure,
  type PnrrAnalysisScope,
  type PnrrAnswerState,
  type PnrrAnswerMeta,
  PNRR_DASHBOARD_OBSERVATION_FIELDS,
  PAYMENT_GROUP_LIMIT,
  PROJECT_HISTORY_LIMIT,
  type PnrrCapability,
  type PnrrDashboardObservation,
  type PnrrDashboardObservationField,
  type PnrrDashboardSnapshotRead,
  type PnrrLaneFreshness,
  type PnrrMoneyFact,
  type PnrrOverview,
  type PnrrCoverage,
  type PnrrPlaceProfile,
  type PnrrPlaceSummary,
  type PnrrExchangeRates,
  type PnrrProject,
  type PnrrProjectFacets,
  type PnrrRelease,
  type PnrrVerificationSummary,
  type PnrrPayment,
  type PnrrPaymentAggRow,
  type PnrrPaymentGroupBy,
  type PnrrProgramIndicator,
  type PnrrProgramRevision,
  type PnrrResolveDim,
  type PnrrResolveHit,
} from '../../core/types.js';

import type { CursorPageRequest, PnrrRepository } from '../../core/ports.js';
import type { PnrrProgressObservationsTable } from '../db/schema.js';

type Db = Kysely<ProdDatabase>;

const PROCUREMENT_VALUE_REASON = 'participant_allocation_unresolved';
const PNRR_CAPABILITY_IDS = [
  'overview',
  'projects',
  'organizations',
  'places',
  'verification',
  'program_revision',
  'procurement_money',
  'documents',
] as const;

const clampFirst = (first: number): number => Math.min(Math.max(Math.floor(first), 1), 100);

const releaseBoundFhash = (base: string, releaseId: string | undefined): string =>
  filterHash(JSON.stringify({ base, releaseId: releaseId ?? null }));

const sourcePageSetup = (
  page: CursorPageRequest,
  lane: string,
  releaseId: string | undefined
): Result<{ limit: number; fhash: string; after: string | null }, ApiError> => {
  const limit = clampFirst(page.first);
  const fhash = releaseBoundFhash(filterHash(lane), releaseId);
  if (page.after === undefined) return ok({ limit, fhash, after: null });
  const decoded = decodeCursor(page.after, { sort: 'source_key', dir: 'asc', fhash });
  if (decoded.isErr()) return err(decoded.error);
  return ok({ limit, fhash, after: decoded.value.keys[0] ?? null });
};

const finishSourcePage = <T>(
  rows: readonly T[],
  limit: number,
  fhash: string,
  keyOf: (row: T) => string
): CursorPage<T> => {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  return {
    items,
    next:
      hasMore && last !== undefined
        ? buildNextCursor({
            sort: 'source_key',
            dir: 'asc',
            fhash,
            lastKeys: [keyOf(last)],
          })
        : null,
  };
};

const stringArray = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

const composeWhere = (conds: readonly RawBuilder<unknown>[]): RawBuilder<SqlBool> =>
  conds.length === 0 ? sql<SqlBool>`true` : sql<SqlBool>`${sql.join(conds, sql` and `)}`;

const projectSource = (relation: string) =>
  sql<PnrrProgressObservationsTable>`${sql.table(relation)}`.as('p');

/** The order of the project list, for a source aliased `p`. */
const PROJECT_LIST_ORDER = sql`p.snapshot_date desc, p.observation_id desc`;

/**
 * One page of the project list, as whole rows. The select over it reads some columns through the
 * JSON of the row, which is dear: over the page it does so for the rows of the page only.
 */
const projectPageSource = (
  relation: string,
  conds: readonly RawBuilder<unknown>[],
  limit: number
) =>
  sql<PnrrProgressObservationsTable>`(
    select p.* from ${sql.table(relation)} p
    where ${composeWhere(conds)}
    order by ${PROJECT_LIST_ORDER}
    limit ${limit}
  )`.as('p');

/** The served beneficiary CUI of an observation aliased `p`: 1–10 digits, else null. */
const servedBeneficiaryCui = sql<
  string | null
>`case when p.beneficiary_cui collate "C" ~ '^[0-9]{1,10}$'
      then p.beneficiary_cui end`;

/**
 * SQL per compact dashboard field over the history view aliased `p`, as text,
 * with the `PnrrProject` select's formats: `::text` where that select casts
 * (money, progress, snapshot date), and the column's own JSON rendering where
 * it reads `to_jsonb(p) ->> column` (title, type, dates, impact), which is
 * the same text. Plain columns are cast to text, as the driver returns them.
 */
const DASHBOARD_OBSERVATION_SQL: Record<PnrrDashboardObservationField, RawBuilder<unknown>> = {
  projectKey: sql`coalesce(p.project_key_v1, p.observation_id)`,
  sourceObservationId: sql`p.observation_id::text`,
  snapshotId: sql`p.snapshot_id::text`,
  snapshotDate: sql`p.snapshot_date::text`,
  commitmentBusinessId: sql`p.commitment_business_id::text`,
  contractTitle: sql`p.contract_title`,
  beneficiaryName: sql`p.beneficiary_name::text`,
  beneficiaryCui: servedBeneficiaryCui,
  countyName: sql`p.county_name::text`,
  localityName: sql`p.locality_name::text`,
  financingSource: sql`p.financing_source::text`,
  euContributionRon: sql`p.eu_value::text`,
  totalValueRon: sql`p.total_value::text`,
  nationalPublicValueRon: sql`p.national_public_value::text`,
  vatRon: sql`p.vat_value::text`,
  ineligibleValueRon: sql`p.ineligible_value::text`,
  contractNumber: sql`p.contract_number::text`,
  commitmentDate: sql`p.commitment_date`,
  startDate: sql`p.start_date`,
  endDate: sql`p.end_date`,
  beneficiaryType: sql`p.beneficiary_type`,
  impact: sql`p.impact_raw`,
  responsibleInstitutionName: sql`p.responsible_institution_name::text`,
  physicalProgressRatio: sql`p.physical_progress::text`,
  financialProgressRatio: sql`p.financial_progress::text`,
  status: sql`p.status_raw::text`,
  componentCode: sql`p.component_code::text`,
  measureCode: sql`p.measure_raw::text`,
  responsibleInstitutionCode: sql`p.responsible_institution_code::text`,
  sourceUrl: sql`p.source_url::text`,
};

const DASHBOARD_FIELD_INDEX = Object.fromEntries(
  PNRR_DASHBOARD_OBSERVATION_FIELDS.map((field, index) => [field, index])
) as Record<PnrrDashboardObservationField, number>;

/**
 * One aggregated cell array in field order, mapped like `mapProject` (CUI
 * mask, numeric progress ratios). Null for any other shape: the read fails
 * closed rather than serving a partial or shifted row.
 */
const decodeDashboardObservation = (item: unknown): PnrrDashboardObservation | null => {
  if (!Array.isArray(item) || item.length !== PNRR_DASHBOARD_OBSERVATION_FIELDS.length) return null;
  const cells: readonly unknown[] = item;
  if (!cells.every((cell) => cell === null || typeof cell === 'string')) return null;
  const text = (field: PnrrDashboardObservationField): string | null =>
    cells[DASHBOARD_FIELD_INDEX[field]] as string | null;
  const projectKey = text('projectKey');
  const sourceObservationId = text('sourceObservationId');
  const snapshotId = text('snapshotId');
  const snapshotDate = text('snapshotDate');
  const sourceUrl = text('sourceUrl');
  if (
    projectKey === null ||
    sourceObservationId === null ||
    snapshotId === null ||
    snapshotDate === null ||
    sourceUrl === null
  ) {
    return null;
  }
  return {
    projectKey,
    sourceObservationId,
    snapshotId,
    snapshotDate,
    commitmentBusinessId: text('commitmentBusinessId'),
    contractTitle: text('contractTitle'),
    contractTitleWithheld: null,
    beneficiaryName: text('beneficiaryName'),
    beneficiaryCui: publicOrganizationIdentity(text('beneficiaryCui'), null).cui,
    countyName: text('countyName'),
    localityName: text('localityName'),
    financingSource: text('financingSource'),
    euContributionRon: text('euContributionRon'),
    totalValueRon: text('totalValueRon'),
    nationalPublicValueRon: text('nationalPublicValueRon'),
    vatRon: text('vatRon'),
    ineligibleValueRon: text('ineligibleValueRon'),
    contractNumber: text('contractNumber'),
    commitmentDate: text('commitmentDate'),
    startDate: text('startDate'),
    endDate: text('endDate'),
    beneficiaryType: text('beneficiaryType'),
    impact: text('impact'),
    responsibleInstitutionName: text('responsibleInstitutionName'),
    physicalProgressRatio: num(text('physicalProgressRatio')),
    financialProgressRatio: num(text('financialProgressRatio')),
    status: text('status'),
    componentCode: text('componentCode'),
    measureCode: text('measureCode'),
    responsibleInstitutionCode: text('responsibleInstitutionCode'),
    sourceUrl,
  };
};

const MIPE_ENGAGEMENT_LOOKUP_PREFIX = 'mipe-engagement:';

const engagementIdFromProjectLookup = (key: string): string | null => {
  if (!key.startsWith(MIPE_ENGAGEMENT_LOOKUP_PREFIX)) return null;
  const engagementId = key.slice(MIPE_ENGAGEMENT_LOOKUP_PREFIX.length).trim();
  return engagementId.length > 0 && engagementId.length <= 128 ? engagementId : null;
};

// ── release binding (PNRR-V4Y1 scoped MIPE releases) ──────────────────────────

/** Legacy readers; carries the ledger rows already read so status needs no second lane read. */
interface LegacyBinding {
  readonly kind: 'legacy';
  readonly activeReleaseId: string | null;
  /** Null when the release ledger does not exist. */
  readonly ledger: {
    readonly active: ActiveReleaseRow | null;
    readonly lanes: readonly LedgerLaneRow[];
  } | null;
}
type MipeBinding = Extract<ScopedReleaseBinding, { kind: 'mipe' }>;
type ServingBinding = LegacyBinding | ScopedReleaseBinding;
/** A binding a fact read is served under (a withheld release serves none). */
type ReadBinding = LegacyBinding | MipeBinding;

const activeIdOf = (binding: ServingBinding): string | null =>
  binding.kind === 'legacy' ? binding.activeReleaseId : binding.releaseId;

/** The pinned scoped release id, or null for legacy readers. */
const scopedIdOf = (binding: ReadBinding): string | null =>
  binding.kind === 'mipe' ? binding.releaseId : null;

/** A release as the answers give it: its id carries their version. */
const servedRelease = (release: PnrrRelease): PnrrRelease => ({
  ...release,
  releaseId: servedReleaseId(release.releaseId),
});

/** The id of the answers where no projection has run. */
const NO_SUCCESSFUL_RELEASE = 'pnrr-no-successful-release';

const servingReleaseUnavailable = (): ApiError =>
  serviceUnavailable('PNRR serving release is unavailable.');

const releaseChangedDuringRead = (): ApiError =>
  serviceUnavailable('PNRR release changed during the read; restart the query.');

const withheldForMipeRelease = (surface: string): ApiError =>
  serviceUnavailable(
    `PNRR ${surface} is withheld for the active MIPE-only release; it is not part of that release.`
  );

/**
 * MIPE project-progress observations aliased `p` for overview and place
 * counts: the legacy current view, or the pinned release's projects lane.
 */
const progressRows = (releaseId: string | null): RawBuilder<unknown> =>
  releaseId === null
    ? sql`pnrr.api_progress_current p where p.record_kind = 'project_progress'`
    : sql`pnrr.api_release_progress_v1 p
        where p.release_id = ${releaseId}
          and p.release_lane = ${MIPE_PROJECTS_LANE}
          and p.record_kind = 'project_progress'`;

/** Scope filters over observation rows aliased `p` (snapshot-date time role). */
const progressScope = (scope: PnrrAnalysisScope, county: string | null): RawBuilder<unknown> =>
  sql`(${scope.componentCode}::text is null or p.component_code = ${scope.componentCode})
    and (${scope.beneficiaryCui}::text is null or p.beneficiary_cui = ${scope.beneficiaryCui})
    and (${county}::text is null or p.county_siruta = ${county})
    and (${scope.from}::date is null or p.snapshot_date >= ${scope.from}::date)
    and (${scope.to}::date is null or p.snapshot_date <= ${scope.to}::date)`;

/** A money fact the active release does not serve: no amount and no coverage claim. */
const withheldMoneyFact = (
  factType: PnrrMoneyFact['factType'],
  currency: 'RON' | 'EUR'
): PnrrMoneyFact => ({
  factType,
  amount: null,
  currency,
  aggregationState: 'unavailable',
  coveredCount: 0,
  totalCount: 0,
});

/** A count the release withholds stays null; a reported zero stays zero. */
const countOrNull = (value: string | null): number | null =>
  value === null ? null : Number(value);

/**
 * The scoped release's publisher-reported national indicator row: its values
 * only when exactly one row exists, never summed, with the row count.
 */
const scopedIndicatorRow = (releaseId: string): RawBuilder<unknown> =>
  sql`select
    case when count(*) = 1 then max(p.snapshot_date) end as snapshot_date,
    case when count(*) = 1 then max(p.project_count)::integer end as nr_projects,
    case when count(*) = 1 then max(p.allocated_eur) end as allocated_eur,
    case when count(*) = 1 then max(p.received_eur) end as received_eur,
    case when count(*) = 1 then max(p.paid_eur) end as paid_eur,
    count(*) as indicator_rows
  from pnrr.api_release_progress_v1 p
  where p.release_id = ${releaseId}
    and p.release_lane = ${MIPE_INDICATORS_LANE}
    and p.record_kind = 'aggregate_indicator'`;

interface IndicatorColumns {
  /** Null for legacy readers, which have no indicator row count. */
  readonly indicator_row_count: string | null;
  readonly indicator_snapshot_date: string | null;
  readonly indicator_project_count: number | null;
  readonly allocation_eur: string | null;
  readonly received_eur: string | null;
  readonly paid_eur: string | null;
}

/** A scoped release needs exactly one indicator row; legacy (no count) has no reason. */
const indicatorReasonsOf = (row: IndicatorColumns): readonly string[] => {
  const rows = countOrNull(row.indicator_row_count);
  if (rows === null || rows === 1) return [];
  return [rows === 0 ? 'mipe_indicator_row_missing' : 'mipe_indicator_rows_ambiguous'];
};

/** `PnrrOverview.program`: the indicator row's own values, unavailable when not exactly one. */
const programOf = (row: IndicatorColumns): PnrrOverview['program'] => {
  const single = indicatorReasonsOf(row).length === 0;
  const fact = (factType: PnrrMoneyFact['factType'], amount: string | null): PnrrMoneyFact =>
    single
      ? {
          factType,
          amount,
          currency: 'EUR',
          aggregationState: 'additive',
          coveredCount: 1,
          totalCount: 1,
        }
      : withheldMoneyFact(factType, 'EUR');
  return {
    snapshotDate: row.indicator_snapshot_date,
    projectCount: num(row.indicator_project_count),
    allocationEur: fact('plan_allocation', row.allocation_eur),
    receivedEur: fact('eu_receipt', row.received_eur),
    paidEur: fact('national_reported_payment', row.paid_eur),
  };
};

/**
 * Keyset cursor predicate for `ORDER BY <dateCol> DESC NULLS LAST, <keyCol> DESC`.
 * The last row's date is encoded as `''` when NULL (the cursor null-section
 * sentinel). NULL-dated rows sort AFTER all dated rows, so:
 *  - non-null cursor (`cVal !== ''`): keep rows strictly after it, INCLUDING the
 *    trailing null-dated rows (`col IS NULL`), so the null section is reachable;
 *  - null cursor (`cVal === ''`): we are already inside the null section — keep
 *    only further null-dated rows by the key tiebreak.
 * `keyCol`/`dateCol` are trusted internal identifiers (not user input).
 */
const descNullsLastCursor = (
  dateCol: string,
  keyCol: string,
  cVal: string,
  cKey: string
): RawBuilder<unknown> => {
  const dc = sql.ref(dateCol);
  const kc = sql.ref(keyCol);
  if (cVal === '') return sql`(${dc} is null and ${kc} < ${cKey})`;
  return sql`(${dc} < ${cVal}::date or ${dc} is null or (${dc} = ${cVal}::date and ${kc} < ${cKey}))`;
};

/**
 * Build the kernel-composed conditions for the spec, after the repo has stripped
 * any virtual fields it handles itself. Returns the SQL fragment (TRUE if none).
 */
const kernelConditions = (
  spec: CollectionFilterSpec,
  input: FilterInput
): Result<RawBuilder<SqlBool>, ApiError> => {
  const built = toConditionBuilders(spec, input);
  if (built.isErr()) return err(built.error);
  return ok(composeWhere(built.value));
};

export const makePnrrRepo = (
  db: Db,
  exchangeRates: (year: number) => Promise<PnrrExchangeRates | null> = () => Promise.resolve(null)
): PnrrRepository => {
  let projectV1Availability: Promise<boolean> | undefined;
  const hasProjectV1 = (): Promise<boolean> => {
    projectV1Availability ??= sql<{ available: boolean }>`
      select to_regclass('pnrr.api_projects_v1') is not null as available
    `
      .execute(db)
      .then((result) => result.rows[0]?.available === true)
      .catch(() => false);
    return projectV1Availability;
  };

  // Only a positive probe is cached: the ledger is never dropped once present.
  let releaseLedgerPresent = false;

  // A project generation of a published release is closed (180100), so a
  // positive check holds for the life of that release id.
  const generationPresent = new Set<string>();

  /**
   * Bind the active release to its readers in one ledger statement (release
   * row joined to its lanes). Any scoped lane makes it a scoped release,
   * served from its own views or withheld; every other state, including no
   * ledger and no active release, keeps the legacy readers.
   */
  const resolveBinding = async (): Promise<Result<ServingBinding, ApiError>> => {
    try {
      if (!releaseLedgerPresent) {
        const probe = await sql<{ available: boolean }>`
          select to_regclass('etl.pnrr_releases') is not null as available
        `.execute(db);
        if (probe.rows[0]?.available !== true) {
          return ok({ kind: 'legacy', activeReleaseId: null, ledger: null });
        }
        releaseLedgerPresent = true;
      }
      const result = await sql<
        ActiveReleaseRow & {
          serving_views_present: boolean;
          lane: string | null;
          capability_state: LedgerLaneRow['capability_state'] | null;
          as_of: string | null;
          suspended: boolean | null;
          lane_warnings: unknown;
          lane_epoch: string | null;
          row_count: string | null;
        }
      >`
        select r.release_id, r.source_run_id, r.release_kind,
          r.source_snapshot_at::text as source_snapshot_at,
          r.activated_at::text as activated_at, r.warnings,
          (to_regclass('pnrr.api_release_progress_v1') is not null
            and to_regclass('pnrr.api_release_project_history_v1') is not null
            and to_regclass('pnrr.api_projects_v1') is not null) as serving_views_present,
          l.lane, l.capability_state, l.as_of::text as as_of, l.suspended,
          l.warnings as lane_warnings, l.lane_epoch, l.row_count::text as row_count
        from etl.pnrr_releases r
        left join etl.pnrr_release_lanes l on l.release_id = r.release_id
        where r.release_state = 'active'
        order by l.lane
      `.execute(db);
      const first = result.rows[0];
      if (first === undefined) {
        return ok({ kind: 'legacy', activeReleaseId: null, ledger: { active: null, lanes: [] } });
      }
      const active: ActiveReleaseRow = {
        release_id: first.release_id,
        source_run_id: first.source_run_id,
        release_kind: first.release_kind,
        source_snapshot_at: first.source_snapshot_at,
        activated_at: first.activated_at,
        warnings: first.warnings,
      };
      const lanes = result.rows.flatMap((row): LedgerLaneRow[] =>
        row.lane === null || row.capability_state === null
          ? []
          : [
              {
                lane: row.lane,
                capability_state: row.capability_state,
                as_of: row.as_of,
                suspended: row.suspended === true,
                warnings: row.lane_warnings,
                lane_epoch: row.lane_epoch,
                row_count: row.row_count,
              },
            ]
      );
      if (!hasScopedLane(lanes)) {
        return ok({
          kind: 'legacy',
          activeReleaseId: active.release_id,
          ledger: { active, lanes },
        });
      }
      if (first.serving_views_present && !generationPresent.has(active.source_run_id)) {
        const generation = await sql<{ present: boolean }>`
          select exists (
            select 1 from pnrr.project_membership_generations_v1 g
            where g.generation_id = ${active.source_run_id}
          ) as present
        `.execute(db);
        if (generation.rows[0]?.present === true) generationPresent.add(active.source_run_id);
      }
      return ok(
        bindScopedMipeRelease(active, lanes, {
          servingViewsPresent: first.serving_views_present,
          projectGenerationPresent: generationPresent.has(active.source_run_id),
        })
      );
    } catch (error) {
      return err(databaseError('PNRR release binding failed', error));
    }
  };

  /** The active release id now: one row of the one-active unique index. */
  const readActiveReleaseId = async (): Promise<string | null> => {
    if (!releaseLedgerPresent) return null;
    const result = await sql<{ release_id: string }>`
      select release_id from etl.pnrr_releases where release_state = 'active'
    `.execute(db);
    return result.rows[0]?.release_id ?? null;
  };

  /**
   * The one release guard of every fact read, legacy or scoped, whatever
   * surface calls it (GraphQL, REST, MCP or the entity contributor) and
   * whether or not it asserted a release. The read runs under the binding
   * observed before it, and the active release must be unchanged after it.
   * A release id is never re-activated, so an unchanged id means every
   * statement in between saw the same release: a legacy answer cannot
   * outlive an activation, and an empty scoped answer cannot stand for a
   * replaced release.
   */
  const readBound = async <T>(
    expectedReleaseId: string | undefined,
    read: (binding: ReadBinding) => Promise<Result<T, ApiError>>
  ): Promise<Result<T, ApiError>> => {
    const resolved = await resolveBinding();
    if (resolved.isErr()) return err(resolved.error);
    const binding = resolved.value;
    if (binding.kind === 'withheld') return err(servingReleaseUnavailable());
    if (binding.kind === 'mipe' && expectedReleaseId !== undefined) {
      if (expectedReleaseId !== servedReleaseId(binding.releaseId)) {
        return err(releaseChangedDuringRead());
      }
    }
    const result = await read(binding);
    if (result.isErr()) return result;
    try {
      if ((await readActiveReleaseId()) !== activeIdOf(binding)) {
        return err(releaseChangedDuringRead());
      }
    } catch (error) {
      return err(databaseError('PNRR release re-check failed', error));
    }
    return result;
  };

  /** A legacy-projection surface: served by legacy readers, withheld for a scoped release. */
  const legacyOnly =
    <A extends unknown[], T>(
      surface: string,
      read: (...args: A) => Promise<Result<T, ApiError>>,
      expectedOf: (...args: A) => string | undefined = () => undefined
    ) =>
    (...args: A): Promise<Result<T, ApiError>> =>
      readBound<T>(expectedOf(...args), (binding) =>
        binding.kind === 'mipe'
          ? Promise.resolve(err(withheldForMipeRelease(surface)))
          : read(...args)
      );

  // ── identity spine ──────────────────────────────────────────────────────────

  /** Resolve `role`/`hub`/`hasNoHub` virtual entity filters into SQL fragments. */
  const entityVirtualConditions = (input: FilterInput): RawBuilder<unknown>[] => {
    const conds: RawBuilder<unknown>[] = [];
    const role = eqValue(fieldOf(input, 'role'));
    if (role !== undefined) {
      const col = {
        beneficiary: sql`e.is_beneficiary`,
        applicant: sql`e.is_applicant`,
        winner: sql`e.is_winner`,
        subcontractor: sql`e.is_subcontractor`,
      }[role];
      if (col !== undefined) conds.push(sql`${col} = true`);
    }
    const hubEq = eqValue(fieldOf(input, 'hub'));
    const hubIn = inValues(fieldOf(input, 'hub'));
    const hubs = hubIn ?? (hubEq !== undefined ? [hubEq] : undefined);
    if (hubs !== undefined && hubs.length > 0) {
      conds.push(
        sql`exists (select 1 from pnrr.entity_registry_links l where l.cui = e.cui and l.registry in (${sql.join(
          hubs.map((h) => sql`${h}`),
          sql`, `
        )}))`
      );
    }
    const hasNoHub = boolEq(fieldOf(input, 'hasNoHub'));
    if (hasNoHub === true) {
      conds.push(sql`not exists (select 1 from pnrr.entity_registry_links l where l.cui = e.cui)`);
    } else if (hasNoHub === false) {
      conds.push(sql`exists (select 1 from pnrr.entity_registry_links l where l.cui = e.cui)`);
    }
    return conds;
  };

  const listEntities = async (
    rawFilter: FilterInput,
    page: CursorPageRequest
  ): Promise<Result<CursorPage<PnrrEntity>, ApiError>> => {
    const normalized = normalizePnrrFilter(rawFilter);
    if (normalized.isErr()) return err(normalized.error);
    const f = normalized.value;
    // The directory is intentionally browsable unfiltered (cursor on the PK
    // `cui`, an index-ordered scan); we do NOT force a driving predicate here.
    // But virtual filters must still validate (a bad role/hub silently no-ops).
    const vv = validateVirtualFilters(f);
    if (vv.isErr()) return err(vv.error);
    const limit = clampFirst(page.first);
    const fhash = releaseBoundFhash(fhashFor(pnrrEntitiesFilterSpec, f), page.releaseId);
    const sortField = 'cui';
    let cursorKey: string | undefined;
    if (page.after !== undefined) {
      const decoded = decodeCursor(page.after, { sort: sortField, dir: 'asc', fhash });
      if (decoded.isErr()) return err(decoded.error);
      cursorKey = decoded.value.keys[0];
    }

    // Virtual fields are intercepted; the rest go through the kernel composer.
    const physical = omitFields(f, ['role', 'hub', 'hasNoHub']);
    const kernel = kernelConditions(pnrrEntitiesFilterSpec, physical);
    if (kernel.isErr()) return err(kernel.error);
    const conds = [kernel.value, ...entityVirtualConditions(f), sql`e.cui ~ '^[0-9]{2,10}$'`];
    if (cursorKey !== undefined && cursorKey !== '') conds.push(sql`e.cui > ${cursorKey}`);

    try {
      const rows = await db
        .selectFrom('pnrr.entities as e')
        .select([
          'e.cui',
          'e.resolved_name',
          'e.name_source',
          'e.caen_code',
          'e.is_active',
          'e.is_vat_payer',
          'e.is_beneficiary',
          'e.is_applicant',
          'e.is_winner',
          'e.is_subcontractor',
          'e.first_seen_source',
          sql<
            string[]
          >`coalesce((select array_agg(distinct l.registry) from pnrr.entity_registry_links l where l.cui = e.cui), '{}')`.as(
            'hubs'
          ),
        ])
        .where(composeWhere(conds))
        .orderBy('e.cui', 'asc')
        .limit(limit + 1)
        .execute();

      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const items = pageRows.map(mapEntity);
      let next: string | null = null;
      if (hasMore) {
        const last = pageRows[pageRows.length - 1];
        if (last !== undefined) {
          next = buildNextCursor({ sort: sortField, dir: 'asc', fhash, lastKeys: [last.cui] });
        }
      }
      return ok({ items, next });
    } catch (error) {
      return err(databaseError('listEntities failed', error));
    }
  };

  const getEntity = async (rawCui: string): Promise<Result<PnrrEntity | null, ApiError>> => {
    const cui = parseCuiLiteral(rawCui);
    if (cui === null) return err(invalidInput('invalid CUI format', 'cui'));
    if (isWithheldOrganizationIdentifier(cui)) {
      return err(invalidInput('organization identifier is not publicly served', 'cui'));
    }
    try {
      const row = await db
        .selectFrom('pnrr.entities as e')
        .select([
          'e.cui',
          'e.resolved_name',
          'e.name_source',
          'e.caen_code',
          'e.is_active',
          'e.is_vat_payer',
          'e.is_beneficiary',
          'e.is_applicant',
          'e.is_winner',
          'e.is_subcontractor',
          'e.first_seen_source',
          sql<
            string[]
          >`coalesce((select array_agg(distinct l.registry) from pnrr.entity_registry_links l where l.cui = e.cui), '{}')`.as(
            'hubs'
          ),
        ])
        .where('e.cui', '=', cui)
        .limit(1)
        .executeTakeFirst();
      return ok(row !== undefined ? mapEntity(row) : null);
    } catch (error) {
      return err(databaseError('getEntity failed', error));
    }
  };

  const getEntityProfile = async (
    rawCui: string
  ): Promise<Result<PnrrEntityProfile | null, ApiError>> => {
    const cui = parseCuiLiteral(rawCui);
    if (cui === null) return err(invalidInput('invalid CUI format', 'cui'));
    if (isWithheldOrganizationIdentifier(cui)) {
      return err(invalidInput('organization identifier is not publicly served', 'cui'));
    }
    try {
      const exists = await db
        .selectFrom('pnrr.entities as e')
        .select('e.cui')
        .where('e.cui', '=', cui)
        .limit(1)
        .executeTakeFirst();
      if (exists === undefined) return ok(null);

      const [pay, byComp, commit, acq, won] = await Promise.all([
        db
          .selectFrom('pnrr.api_payments as p')
          .select([
            sql<string>`count(*)`.as('cnt'),
            sql<string | null>`sum(p.amount_lei)::text`.as('total_lei'),
            sql<string | null>`sum(p.amount_eur)::text`.as('total_eur'),
            sql<
              string | null
            >`sum(p.amount_lei) filter (where p.payment_direction = 'disbursement')::text`.as(
              'gross_lei'
            ),
            sql<
              string | null
            >`(-sum(p.amount_lei) filter (where p.payment_direction = 'reversal'))::text`.as(
              'reversal_lei'
            ),
            sql<string>`count(*) filter (where p.payment_direction = 'zero_adjustment')`.as(
              'zero_cnt'
            ),
            sql<string | null>`min(p.payment_date)::text`.as('first_date'),
            sql<string | null>`max(p.payment_date)::text`.as('last_date'),
            sql<string | null>`max(p.retrieved_at)::text`.as('as_of'),
          ])
          .where('p.beneficiary_cui', '=', cui)
          .executeTakeFirst(),
        db
          .selectFrom('pnrr.api_payments as p')
          .select([
            'p.component_code',
            sql<string>`count(*)`.as('cnt'),
            sql<string | null>`sum(p.amount_lei)::text`.as('total_lei'),
          ])
          .where('p.beneficiary_cui', '=', cui)
          .groupBy('p.component_code')
          .orderBy(sql`sum(p.amount_lei) desc nulls last`)
          .execute(),
        db
          .selectFrom('pnrr.api_commitments as c')
          .select([
            sql<string>`count(*)`.as('cnt'),
            sql<string | null>`sum(c.total_value)::text`.as('total_value'),
            sql<string | null>`sum(c.eu_value)::text`.as('eu_value'),
            // Unresolved envelopes carry NULL money by the envelope law; the
            // count tells the consumer how much of `cnt` the sums do not cover.
            sql<string>`count(*) filter (where c.total_value is null)`.as('unresolved_cnt'),
            sql<string | null>`avg(c.financial_progress)::text`.as('avg_fin'),
            sql<string | null>`avg(c.physical_progress)::text`.as('avg_phy'),
          ])
          .where('c.beneficiary_cui', '=', cui)
          .executeTakeFirst(),
        db
          .selectFrom('pnrr.api_procurement_acquisitions as a')
          .select(sql<string>`count(*)`.as('cnt'))
          .where('a.beneficiary_cui', '=', cui)
          .executeTakeFirst(),
        db
          .selectFrom('pnrr.api_procurement_participants as ct')
          .select([
            sql<string>`count(*)`.as('cnt'),
            sql<string>`count(distinct ct.acquisition_key)`.as('acquisition_count'),
            sql<string>`count(*) filter (where ct.role not in ('winning_bidder', 'foreign_winning_bidder', 'subcontractor', 'association_leader', 'third_party_support'))`.as(
              'unknown_cnt'
            ),
          ])
          .where('ct.contractor_cui', '=', cui)
          .executeTakeFirst(),
      ]);

      return ok({
        cui,
        payments: {
          count: Number(pay?.cnt ?? 0),
          totalLei: pay?.total_lei ?? null,
          totalEur: pay?.total_eur ?? null,
          grossLei: pay?.gross_lei ?? null,
          reversalLei: pay?.reversal_lei ?? null,
          zeroAdjustmentCount: Number(pay?.zero_cnt ?? 0),
          firstDate: pay?.first_date ?? null,
          lastDate: pay?.last_date ?? null,
          byComponent: byComp.map((r) => ({
            componentCode: r.component_code,
            count: Number(r.cnt),
            totalLei: r.total_lei,
          })),
        },
        commitments: {
          count: Number(commit?.cnt ?? 0),
          totalValue: commit?.total_value ?? null,
          euValue: commit?.eu_value ?? null,
          unresolvedCount: Number(commit?.unresolved_cnt ?? 0),
          avgFinancialProgress: num(commit?.avg_fin ?? null),
          avgPhysicalProgress: num(commit?.avg_phy ?? null),
        },
        procurement: {
          acquisitionsAsBeneficiary: Number(acq?.cnt ?? 0),
          acquisitionsValue: null,
          wonAsContractor: Number(won?.cnt ?? 0),
          wonValue: null,
          participantRelationCount: Number(won?.cnt ?? 0),
          distinctAcquisitionCount: Number(won?.acquisition_count ?? 0),
          unknownRelationshipCount: Number(won?.unknown_cnt ?? 0),
          participantValue: null,
          valueAggregationState: 'unavailable',
          valueReason: PROCUREMENT_VALUE_REASON,
        },
        grainNote: PNRR_GRAIN_NOTE,
        dataAsOf: pay?.as_of ?? null,
      });
    } catch (error) {
      return err(databaseError('getEntityProfile failed', error));
    }
  };

  // ── ledger ──────────────────────────────────────────────────────────────────

  /** Compile the `year` virtual field into a payment_date range condition. */
  const yearCondition = (input: FilterInput, col: string): RawBuilder<unknown> | undefined => {
    const year = intEq(fieldOf(input, 'year'));
    if (year === undefined) return undefined;
    const y = String(year);
    return sql`${sql.ref(col)} between ${`${y}-01-01`}::date and ${`${y}-12-31`}::date`;
  };

  const listPayments = async (
    rawFilter: FilterInput,
    page: CursorPageRequest
  ): Promise<Result<CursorPage<PnrrPayment>, ApiError>> => {
    const normalized = normalizePnrrPaymentFilter(rawFilter);
    if (normalized.isErr()) return err(normalized.error);
    const f = normalized.value;
    const vv = validateVirtualFilters(f);
    if (vv.isErr()) return err(vv.error);
    const driving = requireDrivingPredicate(
      f,
      ['beneficiaryCui', 'componentCode', 'measureFenix', 'paymentDate', 'year'],
      'beneficiaryCui / componentCode / measureFenix / paymentDate / year'
    );
    if (driving.isErr()) return err(driving.error);

    const limit = clampFirst(page.first);
    const fhash = releaseBoundFhash(fhashFor(pnrrPaymentsFilterSpec, f), page.releaseId);
    let cursorKeys: readonly string[] | undefined;
    if (page.after !== undefined) {
      const decoded = decodeCursor(page.after, { sort: 'payment_date', dir: 'desc', fhash });
      if (decoded.isErr()) return err(decoded.error);
      cursorKeys = decoded.value.keys;
    }

    const physical = omitFields(f, ['year']);
    const kernel = kernelConditions(pnrrPaymentsFilterSpec, physical);
    if (kernel.isErr()) return err(kernel.error);
    const conds: RawBuilder<unknown>[] = [kernel.value];
    const yc = yearCondition(f, 'p.payment_date');
    if (yc !== undefined) conds.push(yc);
    if (cursorKeys?.length === 2) {
      conds.push(
        descNullsLastCursor(
          'p.payment_date',
          'p.payment_key',
          cursorKeys[0] ?? '',
          cursorKeys[1] ?? ''
        )
      );
    }

    try {
      const rows = await db
        .selectFrom('pnrr.api_payments as p')
        .select([
          'p.payment_key',
          'p.beneficiary_cui',
          'p.beneficiary_name',
          'p.component_code',
          'p.measure_fenix',
          'p.measure_raw',
          sql<string | null>`p.amount_lei::text`.as('amount_lei'),
          sql<string | null>`p.amount_eur::text`.as('amount_eur'),
          'p.payment_direction',
          sql<string | null>`p.payment_date::text`.as('payment_date'),
          'p.county_name',
          'p.county_siruta',
          'p.locality_name',
          'p.caen_division',
          'p.financing_source',
          'p.source_system',
          sql<string | null>`p.retrieved_at::text`.as('retrieved_at'),
        ])
        .where(composeWhere(conds))
        .orderBy(sql`p.payment_date desc nulls last`)
        .orderBy('p.payment_key', 'desc')
        .limit(limit + 1)
        .execute();

      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const items = pageRows.map(mapPayment);
      let next: string | null = null;
      if (hasMore) {
        const last = pageRows[pageRows.length - 1];
        if (last !== undefined) {
          next = buildNextCursor({
            sort: 'payment_date',
            dir: 'desc',
            fhash,
            lastKeys: [last.payment_date ?? '', last.payment_key],
          });
        }
      }
      return ok({ items, next });
    } catch (error) {
      return err(databaseError('listPayments failed', error));
    }
  };

  const aggregatePayments = async (
    rawFilter: FilterInput,
    by: PnrrPaymentGroupBy
  ): Promise<Result<readonly PnrrPaymentAggRow[], ApiError>> => {
    const normalized = normalizePnrrPaymentFilter(rawFilter);
    if (normalized.isErr()) return err(normalized.error);
    const f = normalized.value;
    const vv = validateVirtualFilters(f);
    if (vv.isErr()) return err(vv.error);
    // Bounded: either an indexed driving predicate, or a paymentDate/year window.
    // `hasField` rejects empty `in: []` / `between: {}`, so a no-op filter can no
    // longer masquerade as a bound (review finding).
    const hasWindow = hasField(f, 'paymentDate') || hasField(f, 'year');
    const hasDriving =
      hasField(f, 'beneficiaryCui') || hasField(f, 'componentCode') || hasField(f, 'measureFenix');
    if (!hasWindow && !hasDriving) {
      return err(
        invalidInput(
          'aggregate needs a bounded window (paymentDate/year) or a driving predicate (beneficiaryCui/componentCode/measureFenix)',
          'filter'
        )
      );
    }

    const physical = omitFields(f, ['year']);
    const kernel = kernelConditions(pnrrPaymentsFilterSpec, physical);
    if (kernel.isErr()) return err(kernel.error);
    const conds: RawBuilder<unknown>[] = [kernel.value];
    const yc = yearCondition(f, 'p.payment_date');
    if (yc !== undefined) conds.push(yc);

    const groupExpr: RawBuilder<unknown> =
      by === 'component'
        ? sql`p.component_code`
        : by === 'measure'
          ? sql`p.measure_fenix`
          : by === 'county'
            ? sql`p.county_siruta`
            : sql`extract(year from p.payment_date)::int::text`;

    try {
      const rows = await db
        .selectFrom('pnrr.api_payments as p')
        .select([
          sql<string | null>`${groupExpr}`.as('key'),
          sql<string>`count(*)`.as('cnt'),
          sql<string | null>`sum(p.amount_lei)::text`.as('total_lei'),
          sql<string | null>`sum(p.amount_eur)::text`.as('total_eur'),
          sql<string>`count(p.amount_lei)`.as('lei_cnt'),
          sql<string>`count(p.amount_eur)`.as('eur_cnt'),
          sql<
            string | null
          >`sum(p.amount_lei) filter (where p.payment_direction = 'disbursement')::text`.as(
            'gross_lei'
          ),
          sql<
            string | null
          >`(-sum(p.amount_lei) filter (where p.payment_direction = 'reversal'))::text`.as(
            'reversal_lei'
          ),
          sql<string>`count(*) filter (where p.payment_direction = 'zero_adjustment')`.as(
            'zero_cnt'
          ),
        ])
        .where(composeWhere(conds))
        .groupBy(() => groupExpr)
        .orderBy(sql`sum(p.amount_lei) desc nulls last`)
        .limit(PAYMENT_GROUP_LIMIT)
        .execute();

      // Resolve a friendly label for component/county groups (cheap lookups).
      const labels = await resolveAggLabels(
        db,
        by,
        rows.map((r) => r.key)
      );
      return ok(
        rows.map((r) => ({
          key: r.key ?? '(none)',
          label: r.key !== null ? (labels.get(r.key) ?? null) : null,
          count: Number(r.cnt),
          totalLei: r.total_lei,
          totalEur: r.total_eur,
          leiCount: Number(r.lei_cnt),
          eurCount: Number(r.eur_cnt),
          grossLei: r.gross_lei,
          reversalLei: r.reversal_lei,
          zeroAdjustmentCount: Number(r.zero_cnt),
        }))
      );
    } catch (error) {
      return err(databaseError('aggregatePayments failed', error));
    }
  };

  // ── commitments ───────────────────────────────────────────────────────────────

  const listCommitments = async (
    rawFilter: FilterInput,
    page: CursorPageRequest
  ): Promise<Result<CursorPage<PnrrCommitment>, ApiError>> => {
    const normalized = normalizePnrrFilter(rawFilter);
    if (normalized.isErr()) return err(normalized.error);
    const f = normalized.value;

    const limit = clampFirst(page.first);
    const fhash = releaseBoundFhash(fhashFor(pnrrCommitmentsFilterSpec, f), page.releaseId);
    let cursorKeys: readonly string[] | undefined;
    if (page.after !== undefined) {
      const decoded = decodeCursor(page.after, { sort: 'commitment_date', dir: 'desc', fhash });
      if (decoded.isErr()) return err(decoded.error);
      cursorKeys = decoded.value.keys;
    }

    const kernel = kernelConditions(pnrrCommitmentsFilterSpec, f);
    if (kernel.isErr()) return err(kernel.error);
    const conds: RawBuilder<unknown>[] = [kernel.value];
    if (cursorKeys?.length === 2) {
      conds.push(
        descNullsLastCursor(
          'c.commitment_date',
          'c.commitment_key',
          cursorKeys[0] ?? '',
          cursorKeys[1] ?? ''
        )
      );
    }

    try {
      const rows = await db
        .selectFrom('pnrr.api_commitments as c')
        .select([
          'c.commitment_key',
          'c.beneficiary_cui',
          'c.beneficiary_name',
          'c.id_angajament',
          'c.contract_number',
          'c.contract_title',
          'c.component_code',
          'c.measure_code',
          sql<string | null>`c.total_value::text`.as('total_value'),
          sql<string | null>`c.eu_value::text`.as('eu_value'),
          sql<string | null>`c.national_public_value::text`.as('national_public_value'),
          sql<string | null>`c.vat_value::text`.as('vat_value'),
          sql<string | null>`c.ineligible_value::text`.as('ineligible_value'),
          sql<string | null>`c.financial_progress::text`.as('financial_progress'),
          sql<string | null>`c.physical_progress::text`.as('physical_progress'),
          sql<string | null>`c.commitment_date::text`.as('commitment_date'),
          sql<string | null>`c.start_date::text`.as('start_date'),
          sql<string | null>`c.end_date::text`.as('end_date'),
          'c.status',
          'c.county_name',
          'c.county_siruta',
          'c.locality_name',
          'c.source_system',
          'c.source_url',
          'c.aggregation_state',
          'c.envelope_observation_count',
          'c.quality_issues',
          'c.date_quality',
          sql<string | null>`c.reported_total_value::text`.as('reported_total_value'),
          sql<string | null>`c.reported_eu_value::text`.as('reported_eu_value'),
          sql<string | null>`c.retrieved_at::text`.as('retrieved_at'),
          sql<string>`(select count(*) from pnrr.api_commitment_snapshots s where s.commitment_key = c.commitment_key)`.as(
            'progress_count'
          ),
          sql<SnapshotRow | null>`(
            select jsonb_build_object(
              'snapshot_id', s.snapshot_id,
              'source_record_id', s.source_record_id,
              'snapshot_date', s.snapshot_date::text,
              'beneficiary_cui', s.beneficiary_cui,
              'contract_number', s.contract_number,
              'commitment_key', s.commitment_key,
              'link_confidence', s.link_confidence,
              'financial_progress', s.financial_progress::text,
              'physical_progress', s.physical_progress::text,
              'stage', s.stage,
              'received_eur', s.received_eur::text,
              'paid_eur', s.paid_eur::text,
              'allocated_eur', s.allocated_eur::text
            )
            from pnrr.api_commitment_snapshots s
            where s.commitment_key = c.commitment_key
            order by s.snapshot_date desc, s.snapshot_id desc, s.source_record_id desc
            limit 1
          )`.as('latest_progress'),
        ])
        .where(composeWhere(conds))
        .orderBy(sql`c.commitment_date desc nulls last`)
        .orderBy('c.commitment_key', 'desc')
        .limit(limit + 1)
        .execute();

      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const items = pageRows.map((r) =>
        mapCommitment(r, r.latest_progress === null ? null : mapSnapshot(r.latest_progress))
      );
      let next: string | null = null;
      if (hasMore) {
        const last = pageRows[pageRows.length - 1];
        if (last !== undefined) {
          next = buildNextCursor({
            sort: 'commitment_date',
            dir: 'desc',
            fhash,
            lastKeys: [last.commitment_date ?? '', last.commitment_key],
          });
        }
      }
      return ok({ items, next });
    } catch (error) {
      return err(databaseError('listCommitments failed', error));
    }
  };

  const getCommitment = async (
    commitmentKey: string
  ): Promise<Result<PnrrCommitment | null, ApiError>> => {
    try {
      const result = await sql<CommitmentRow & { latest_progress: SnapshotRow | null }>`
        select
          c.commitment_key, c.beneficiary_cui, c.beneficiary_name,
          c.id_angajament, c.contract_number, c.contract_title,
          c.component_code, c.measure_code,
          c.total_value::text as total_value,
          c.eu_value::text as eu_value,
          c.national_public_value::text as national_public_value,
          c.vat_value::text as vat_value,
          c.ineligible_value::text as ineligible_value,
          c.financial_progress::text as financial_progress,
          c.physical_progress::text as physical_progress,
          c.commitment_date::text as commitment_date,
          c.start_date::text as start_date,
          c.end_date::text as end_date,
          c.status, c.county_name, c.county_siruta, c.locality_name,
          c.source_system, c.source_url, c.aggregation_state,
          c.envelope_observation_count, c.quality_issues, c.date_quality,
          c.reported_total_value::text as reported_total_value,
          c.reported_eu_value::text as reported_eu_value,
          c.retrieved_at::text as retrieved_at,
          (
            select count(*)::text
            from pnrr.api_commitment_snapshots s
            where s.commitment_key = c.commitment_key
          ) as progress_count,
          (
            select jsonb_build_object(
              'snapshot_id', s.snapshot_id,
              'source_record_id', s.source_record_id,
              'snapshot_date', s.snapshot_date::text,
              'beneficiary_cui', s.beneficiary_cui,
              'contract_number', s.contract_number,
              'commitment_key', s.commitment_key,
              'link_confidence', s.link_confidence,
              'financial_progress', s.financial_progress::text,
              'physical_progress', s.physical_progress::text,
              'stage', s.stage,
              'received_eur', s.received_eur::text,
              'paid_eur', s.paid_eur::text,
              'allocated_eur', s.allocated_eur::text
            )
            from pnrr.api_commitment_snapshots s
            where s.commitment_key = c.commitment_key
            order by s.snapshot_date desc, s.snapshot_id desc, s.source_record_id desc
            limit 1
          ) as latest_progress
        from pnrr.api_commitments c
        where c.commitment_key = ${commitmentKey}
        limit 1
      `.execute(db);
      const row = result.rows[0];
      if (row === undefined) return ok(null);
      return ok(
        mapCommitment(row, row.latest_progress === null ? null : mapSnapshot(row.latest_progress))
      );
    } catch (error) {
      return err(databaseError('getCommitment failed', error));
    }
  };

  /** Resolve commitmentKey → bounded snapshots explicitly linked to that commitment. */
  const getCommitmentProgress = async (
    commitmentKey: string
  ): Promise<Result<readonly PnrrCommitmentSnapshot[], ApiError>> => {
    try {
      const commit = await db
        .selectFrom('pnrr.api_commitments as c')
        .select('c.commitment_key')
        .where('c.commitment_key', '=', commitmentKey)
        .limit(1)
        .executeTakeFirst();
      if (commit === undefined) return err(notFoundCommitment(commitmentKey));

      const rows = await db
        .selectFrom('pnrr.api_commitment_snapshots as s')
        .select(snapshotColumns())
        .where('s.commitment_key', '=', commit.commitment_key)
        .orderBy('s.snapshot_date', 'asc')
        .orderBy('s.snapshot_id', 'asc')
        .orderBy('s.source_record_id', 'asc')
        .limit(2000)
        .execute();
      return ok(rows.map(mapSnapshot));
    } catch (error) {
      return err(databaseError('getCommitmentProgress failed', error));
    }
  };

  interface ProjectRow {
    project_key_v1: string | null;
    project_key_version: string | null;
    observation_id: string;
    snapshot_id: string;
    snapshot_date: string;
    endpoint_name: string;
    item_key: string | null;
    commitment_business_id: string | null;
    contract_number: string | null;
    contract_title: string | null;
    beneficiary_cui: string | null;
    beneficiary_name: string | null;
    beneficiary_type: string | null;
    component_code: string | null;
    measure_raw: string | null;
    submeasure_raw: string | null;
    responsible_institution_code: string | null;
    responsible_institution_name: string | null;
    financing_source: string | null;
    commitment_date: string | null;
    start_date: string | null;
    end_date: string | null;
    last_funding_date: string | null;
    total_value: string | null;
    eu_value: string | null;
    national_public_value: string | null;
    vat_value: string | null;
    ineligible_value: string | null;
    received_amount_lei: string | null;
    allocated_eur: string | null;
    paid_eur: string | null;
    received_eur: string | null;
    prefinancing_eur: string | null;
    suspended_eur: string | null;
    revoked_eur: string | null;
    project_count: string | null;
    contract_beneficiary_count: string | null;
    payment_beneficiary_count: string | null;
    national_impact_project_count: string | null;
    payment_count: string | null;
    beneficiary_count: string | null;
    total_eur: string | null;
    total_ron: string | null;
    financial_progress: string | null;
    physical_progress: string | null;
    county_name: string | null;
    county_siruta: string | null;
    locality_name: string | null;
    impact_raw: string | null;
    timeline_month: string | null;
    timeline_label: string | null;
    status_raw: string | null;
    source_system: string;
    source_url: string;
    retrieved_at: string;
    linked_commitment_key: string | null;
    commitment_aggregation_state: string | null;
    /** Only where the project's rows were added up. */
    source_row_count?: string;
  }

  const projectSelect = [
    sql<string | null>`to_jsonb(p) ->> 'project_key_v1'`.as('project_key_v1'),
    sql<string | null>`to_jsonb(p) ->> 'project_key_version'`.as('project_key_version'),
    'p.observation_id',
    'p.snapshot_id',
    sql<string>`p.snapshot_date::text`.as('snapshot_date'),
    'p.endpoint_name',
    'p.item_key',
    'p.commitment_business_id',
    'p.contract_number',
    sql<string | null>`to_jsonb(p) ->> 'contract_title'`.as('contract_title'),
    servedBeneficiaryCui.as('beneficiary_cui'),
    'p.beneficiary_name',
    sql<string | null>`to_jsonb(p) ->> 'beneficiary_type'`.as('beneficiary_type'),
    'p.component_code',
    'p.measure_raw',
    'p.submeasure_raw',
    'p.responsible_institution_code',
    'p.responsible_institution_name',
    'p.financing_source',
    sql<string | null>`to_jsonb(p) ->> 'commitment_date'`.as('commitment_date'),
    sql<string | null>`to_jsonb(p) ->> 'start_date'`.as('start_date'),
    sql<string | null>`to_jsonb(p) ->> 'end_date'`.as('end_date'),
    sql<string | null>`to_jsonb(p) ->> 'last_funding_date'`.as('last_funding_date'),
    sql<string | null>`p.total_value::text`.as('total_value'),
    sql<string | null>`p.eu_value::text`.as('eu_value'),
    sql<string | null>`p.national_public_value::text`.as('national_public_value'),
    sql<string | null>`p.vat_value::text`.as('vat_value'),
    sql<string | null>`p.ineligible_value::text`.as('ineligible_value'),
    sql<string | null>`p.received_amount_lei::text`.as('received_amount_lei'),
    sql<string | null>`p.allocated_eur::text`.as('allocated_eur'),
    sql<string | null>`p.paid_eur::text`.as('paid_eur'),
    sql<string | null>`p.received_eur::text`.as('received_eur'),
    sql<string | null>`p.prefinancing_eur::text`.as('prefinancing_eur'),
    sql<string | null>`p.suspended_eur::text`.as('suspended_eur'),
    sql<string | null>`p.revoked_eur::text`.as('revoked_eur'),
    sql<string | null>`p.project_count::text`.as('project_count'),
    sql<string | null>`to_jsonb(p) ->> 'contract_beneficiary_count'`.as(
      'contract_beneficiary_count'
    ),
    sql<string | null>`to_jsonb(p) ->> 'payment_beneficiary_count'`.as('payment_beneficiary_count'),
    sql<string | null>`to_jsonb(p) ->> 'national_impact_project_count'`.as(
      'national_impact_project_count'
    ),
    sql<string | null>`to_jsonb(p) ->> 'payment_count'`.as('payment_count'),
    sql<string | null>`to_jsonb(p) ->> 'beneficiary_count'`.as('beneficiary_count'),
    sql<string | null>`to_jsonb(p) ->> 'total_eur'`.as('total_eur'),
    sql<string | null>`to_jsonb(p) ->> 'total_ron'`.as('total_ron'),
    sql<string | null>`p.financial_progress::text`.as('financial_progress'),
    sql<string | null>`p.physical_progress::text`.as('physical_progress'),
    'p.county_name',
    'p.county_siruta',
    'p.locality_name',
    sql<string | null>`to_jsonb(p) ->> 'impact_raw'`.as('impact_raw'),
    sql<string | null>`to_jsonb(p) ->> 'timeline_month'`.as('timeline_month'),
    sql<string | null>`to_jsonb(p) ->> 'timeline_label'`.as('timeline_label'),
    'p.status_raw',
    'p.source_system',
    'p.source_url',
    sql<string>`p.retrieved_at::text`.as('retrieved_at'),
    'c.commitment_key as linked_commitment_key',
    'c.aggregation_state as commitment_aggregation_state',
  ] as const;

  const mapProject = (row: ProjectRow): PnrrProject => {
    return {
      projectKey: row.project_key_v1 ?? row.observation_id,
      projectKeyVersion:
        row.project_key_version === 'project_key_v1' ? 'project_key_v1' : 'mipe_observation_v1',
      sourceObservationId: row.observation_id,
      sourceRowCount: Number(row.source_row_count ?? 1),
      snapshotId: row.snapshot_id,
      snapshotDate: row.snapshot_date,
      endpointName: row.endpoint_name,
      itemKey: row.item_key,
      commitmentBusinessId: row.commitment_business_id,
      contractNumber: row.contract_number,
      contractTitle: row.contract_title,
      contractTitleWithheld: null,
      beneficiaryCui: publicOrganizationIdentity(row.beneficiary_cui, null).cui,
      beneficiaryName: row.beneficiary_name,
      beneficiaryType: row.beneficiary_type,
      componentCode: row.component_code,
      measureCode: row.measure_raw,
      submeasureCode: row.submeasure_raw,
      responsibleInstitutionCode: row.responsible_institution_code,
      responsibleInstitutionName: row.responsible_institution_name,
      financingSource: row.financing_source,
      commitmentDate: row.commitment_date,
      startDate: row.start_date,
      endDate: row.end_date,
      lastFundingDate: row.last_funding_date,
      totalValueRon: row.total_value,
      euContributionRon: row.eu_value,
      nationalPublicValueRon: row.national_public_value,
      vatRon: row.vat_value,
      ineligibleValueRon: row.ineligible_value,
      receivedAmountRon: row.received_amount_lei,
      allocatedEur: row.allocated_eur,
      paidEur: row.paid_eur,
      receivedEur: row.received_eur,
      prefinancingEur: row.prefinancing_eur,
      suspendedEur: row.suspended_eur,
      revokedEur: row.revoked_eur,
      projectCount: num(row.project_count),
      contractBeneficiaryCount: num(row.contract_beneficiary_count),
      paymentBeneficiaryCount: num(row.payment_beneficiary_count),
      nationalImpactProjectCount: num(row.national_impact_project_count),
      paymentCount: num(row.payment_count),
      beneficiaryCount: num(row.beneficiary_count),
      totalEur: row.total_eur,
      totalRon: row.total_ron,
      financialProgressRatio: num(row.financial_progress),
      physicalProgressRatio: num(row.physical_progress),
      countyName: row.county_name,
      countySiruta: row.county_siruta,
      localityName: row.locality_name,
      impact: row.impact_raw,
      timelineMonth: row.timeline_month,
      timelineLabel: row.timeline_label,
      status: row.status_raw,
      sourceSystem: row.source_system,
      sourceUrl: row.source_url,
      retrievedAt: row.retrieved_at,
      linkedCommitmentKey: row.linked_commitment_key,
      commitmentRelationship: row.linked_commitment_key === null ? null : 'candidate_project',
      commitmentAggregationState: row.commitment_aggregation_state,
    };
  };

  /**
   * Project rows aliased `p` with the one shared select (money as text, CUI
   * masked). Legacy readers keep the ORDS commitment link. A scoped release
   * pins its id and joins no link (`on false`: no commitment row is read).
   */
  const projectRows = (
    source: ReturnType<typeof projectSource>,
    scopedReleaseId: string | null
  ) => {
    const query = db
      .selectFrom(source)
      .leftJoin('pnrr.api_commitments as c', (join) =>
        scopedReleaseId === null
          ? join.onRef('c.envelope_candidate_key_v1', '=', 'p.commitment_envelope_key_v1')
          : join.on(sql<SqlBool>`false`)
      )
      .select(projectSelect)
      .where('p.record_kind', '=', 'project_progress');
    return scopedReleaseId === null
      ? query
      : query.where(sql<boolean>`p.release_id = ${scopedReleaseId}`);
  };

  /** A page of the older readers' projects, as whole rows first (`projectPageSource`). */
  const legacyProjects = async (
    relation: string,
    conds: readonly RawBuilder<unknown>[],
    limit: number
  ): Promise<readonly PnrrProject[]> => {
    // The limit again: the join can give a row of the page more than once.
    const rows = (await projectRows(projectPageSource(relation, conds, limit), null)
      .orderBy(PROJECT_LIST_ORDER)
      .limit(limit)
      .execute()) as readonly ProjectRow[];
    return rows.map(mapProject);
  };

  /** Projects of a scoped release, each with the values over all its rows (`project-rows.ts`). */
  const scopedProjects = async (
    page: Parameters<typeof projectPage>[0]
  ): Promise<readonly PnrrProject[]> => {
    const rows = await db
      .with(
        (cte) => cte('page').materialized(),
        () => projectPage(page)
      )
      .with('combined', () => combinedRows(page.releaseId))
      .selectFrom(projectSource('pnrr.api_projects_v1'))
      .innerJoin('combined', 'combined.observation_id', 'p.observation_id')
      .leftJoin('pnrr.api_commitments as c', (join) => join.on(sql<SqlBool>`false`))
      .select(projectSelect)
      .selectAll('combined')
      .where(sql<boolean>`p.release_id = ${page.releaseId}`)
      // The page's ids as a list: the view reads those rows by their key.
      .where(sql<boolean>`p.observation_id = any(array(select page.observation_id from page))`)
      .orderBy(page.order)
      .execute();
    return rows.map((row) => mapProject(withAllRows(row as ProjectRow & CombinedRow)));
  };

  /** Current projects: the v1 view for a scoped release, else the legacy relation available. */
  const currentProjectRelation = async (binding: ReadBinding): Promise<string> =>
    binding.kind === 'mipe' || (await hasProjectV1())
      ? 'pnrr.api_projects_v1'
      : 'pnrr.api_progress_current';

  /**
   * Route-key match for a current project. A scoped release matches served
   * keys only: its views never emit an internal key derived from a withheld
   * identifier, and observation ids are not project keys there.
   */
  const projectKeyMatch = (key: string, relation: string, binding: ReadBinding) => {
    const engagementId = engagementIdFromProjectLookup(key);
    if (engagementId !== null) return sql<boolean>`p.commitment_business_id = ${engagementId}`;
    if (binding.kind === 'mipe') return sql<boolean>`p.project_key_v1 = ${key}`;
    return relation === 'pnrr.api_projects_v1'
      ? sql<boolean>`(p.project_key_v1 = ${key} or p.observation_id = ${key})`
      : sql<boolean>`p.observation_id = ${key}`;
  };

  const listProjects = async (
    binding: ReadBinding,
    rawFilter: FilterInput,
    page: CursorPageRequest,
    releaseId?: string
  ): Promise<Result<CursorPage<PnrrProject>, ApiError>> => {
    const normalized = normalizePnrrScopedFilter(rawFilter, pnrrProjectsFilterSpec);
    if (normalized.isErr()) return err(normalized.error);
    const f = normalized.value;
    const limit = clampFirst(page.first);
    const scopedId = scopedIdOf(binding);
    const fhash = releaseBoundFhash(
      fhashFor(pnrrProjectsFilterSpec, f),
      scopedId === null ? (page.releaseId ?? releaseId) : servedReleaseId(scopedId)
    );
    let cursorKeys: readonly string[] | undefined;
    if (page.after !== undefined) {
      const decoded = decodeCursor(page.after, { sort: 'snapshot_date', dir: 'desc', fhash });
      if (decoded.isErr()) return err(decoded.error);
      cursorKeys = decoded.value.keys;
    }
    const kernel = kernelConditions(pnrrProjectsFilterSpec, f);
    if (kernel.isErr()) return err(kernel.error);
    // The beneficiary is part of a project's identity: its rows are chosen before they are grouped.
    const beneficiary = kernelConditions(
      pnrrProjectsFilterSpec,
      f['beneficiaryCui'] === undefined ? {} : { beneficiaryCui: f['beneficiaryCui'] }
    );
    if (beneficiary.isErr()) return err(beneficiary.error);
    const after =
      cursorKeys?.length === 2
        ? descNullsLastCursor(
            'p.snapshot_date',
            'p.observation_id',
            cursorKeys[0] ?? '',
            cursorKeys[1] ?? ''
          )
        : sql`true`;
    try {
      const rows =
        scopedId === null
          ? await legacyProjects(
              await currentProjectRelation(binding),
              [kernel.value, after, sql`p.record_kind = 'project_progress'`],
              limit + 1
            )
          : await scopedProjects({
              releaseId: scopedId,
              rows: beneficiary.value,
              anyRow: kernel.value,
              after,
              order: PROJECT_LIST_ORDER,
              limit: limit + 1,
            });
      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      const last = items[items.length - 1];
      return ok({
        items,
        next:
          hasMore && last !== undefined
            ? buildNextCursor({
                sort: 'snapshot_date',
                dir: 'desc',
                fhash,
                lastKeys: [last.snapshotDate, last.sourceObservationId],
              })
            : null,
      });
    } catch (error) {
      return err(databaseError('listProjects failed', error));
    }
  };

  const getProject = async (
    binding: ReadBinding,
    key: string
  ): Promise<Result<PnrrProject | null, ApiError>> => {
    try {
      const relation = await currentProjectRelation(binding);
      if (binding.kind === 'mipe') {
        const [project] = await scopedProjects({
          releaseId: binding.releaseId,
          anyRow: projectKeyMatch(key, relation, binding),
          order: sql`p.snapshot_date desc, p.observation_id`,
          limit: 1,
        });
        return ok(project ?? null);
      }
      const row = (await projectRows(projectSource(relation), null)
        .where(projectKeyMatch(key, relation, binding))
        .orderBy('p.snapshot_date', 'desc')
        .orderBy('p.observation_id', 'asc')
        .limit(1)
        .executeTakeFirst()) as ProjectRow | undefined;
      return ok(row === undefined ? null : mapProject(row));
    } catch (error) {
      return err(databaseError('getProject failed', error));
    }
  };

  const getProjectFacets = async (
    binding: ReadBinding,
    rawFilter: FilterInput
  ): Promise<Result<PnrrProjectFacets, ApiError>> => {
    const normalized = normalizePnrrScopedFilter(rawFilter, pnrrProjectsFilterSpec);
    if (normalized.isErr()) return err(normalized.error);
    const kernel = kernelConditions(pnrrProjectsFilterSpec, normalized.value);
    if (kernel.isErr()) return err(kernel.error);
    const scopedReleaseId = scopedIdOf(binding);
    // A project counts once under every value that one of its matching rows has.
    const matching =
      scopedReleaseId === null
        ? sql`select p.*, p.observation_id as project
            from ${sql.table(await currentProjectRelation(binding))} p
            where ${kernel.value} and p.record_kind = 'project_progress'`
        : sql`select p.*, p.project_key_v1 as project
            from pnrr.api_release_project_history_v1 p
            where ${kernel.value} and ${isCurrentProjectRow(scopedReleaseId)}`;
    interface FacetRow {
      facet: 'total' | 'component' | 'measure' | 'status' | 'county';
      value: string;
      label: string | null;
      count: string;
    }
    try {
      const { rows } = await sql<FacetRow>`
        with matching as materialized (
          select m.project, m.component_code, m.measure_raw, m.status_raw, m.county_siruta,
            m.county_name
          from (${matching}) m
        ), facets as (
          select 'total' as facet, '' as value, null::text as label,
            count(distinct project) as projects
          from matching
          union all
          select 'component', p.component_code, max(cp.component_name), count(distinct p.project)
          from matching p left join pnrr.components cp on cp.component_code = p.component_code
          where p.component_code is not null group by p.component_code
          union all
          select 'measure', measure_raw, null, count(distinct project)
          from matching where measure_raw is not null group by measure_raw
          union all
          select 'status', status_raw, status_raw, count(distinct project)
          from matching where status_raw is not null group by status_raw
          union all
          select 'county', county_siruta, max(county_name), count(distinct project)
          from matching where county_siruta is not null group by county_siruta
        )
        select facet, value, label, projects::text as count
        from facets order by projects desc, value
      `.execute(db);
      const facet = (name: FacetRow['facet']) =>
        rows
          .filter((row) => row.facet === name)
          .map(({ value, label, count }) => ({ value, label, count: Number(count) }));
      return ok({
        totalCount: facet('total')[0]?.count ?? 0,
        components: facet('component'),
        measures: facet('measure'),
        statuses: facet('status'),
        counties: facet('county'),
      });
    } catch (error) {
      return err(databaseError('getProjectFacets failed', error));
    }
  };

  const getProjectHistory = async (
    binding: ReadBinding,
    key: string
  ): Promise<Result<readonly PnrrProject[], ApiError>> => {
    try {
      if (binding.kind === 'mipe') {
        // Scoped history reads only the privacy-fenced, release-pinned view,
        // by served key; an engagement lookup resolves to that key first.
        let servedKey = key;
        if (engagementIdFromProjectLookup(key) !== null) {
          const current = await getProject(binding, key);
          if (current.isErr()) return err(current.error);
          if (current.value === null) return ok([]);
          servedKey = current.value.projectKey;
        }
        const rows = (await projectRows(
          projectSource('pnrr.api_release_project_history_v1'),
          binding.releaseId
        )
          .where(sql<boolean>`p.project_key_v1 = ${servedKey}`)
          .orderBy('p.snapshot_date', 'asc')
          .orderBy('p.observation_id', 'asc')
          .limit(PROJECT_HISTORY_LIMIT)
          .execute()) as readonly ProjectRow[];
        return ok(rows.map(mapProject));
      }
      const relation = await currentProjectRelation(binding);
      const current = await db
        .selectFrom(projectSource(relation))
        .select([
          'p.endpoint_name',
          'p.item_key',
          'p.observation_id',
          sql<string | null>`to_jsonb(p) ->> 'project_key_v1'`.as('project_key_v1'),
          sql<string | null>`to_jsonb(p) ->> 'project_key_version'`.as('project_key_version'),
        ])
        .where('p.record_kind', '=', 'project_progress')
        .where(projectKeyMatch(key, relation, binding))
        .orderBy('p.snapshot_date', 'desc')
        .orderBy('p.observation_id', 'asc')
        .limit(1)
        .executeTakeFirst();
      if (current === undefined) return ok([]);
      if (current.item_key === null) {
        const project = await getProject(binding, key);
        return project.isErr()
          ? err(project.error)
          : ok(project.value === null ? [] : [project.value]);
      }
      const rows = (await db
        .selectFrom('pnrr.progress_observations as p')
        // Match history before masking the returned CUI. Matching on two
        // masked NULLs would combine different beneficiaries' histories.
        .innerJoin('pnrr.progress_observations as anchor', (join) =>
          join.on('anchor.observation_id', '=', current.observation_id)
        )
        .leftJoin(
          'pnrr.api_commitments as c',
          'c.envelope_candidate_key_v1',
          'p.commitment_envelope_key_v1'
        )
        .select(projectSelect)
        .where('p.privacy_class', '=', 'public')
        // Release-scoped rows (20261114T180000) are staged here before
        // activation and belong only to their release's views. Through the
        // row's JSON the predicate holds before and after that migration.
        .where(sql<boolean>`(to_jsonb(p) ->> 'release_scope') is null`)
        .where('p.record_kind', '=', 'project_progress')
        .where('p.endpoint_name', '=', current.endpoint_name)
        .where('p.item_key', '=', current.item_key)
        .where(sql<boolean>`p.beneficiary_cui is not distinct from anchor.beneficiary_cui`)
        .where(
          sql<boolean>`p.commitment_business_id is not distinct from anchor.commitment_business_id`
        )
        .whereRef('p.snapshot_date', '<=', 'anchor.snapshot_date')
        .orderBy('p.snapshot_date', 'asc')
        .orderBy('p.observation_id', 'asc')
        .limit(PROJECT_HISTORY_LIMIT)
        .execute()) as readonly ProjectRow[];
      return ok(
        rows.map((row) =>
          mapProject({
            ...row,
            project_key_v1: current.project_key_v1,
            project_key_version: current.project_key_version,
          })
        )
      );
    } catch (error) {
      return err(databaseError('getProjectHistory failed', error));
    }
  };

  const listProgramIndicators = async (
    binding: ReadBinding
  ): Promise<Result<readonly PnrrProgramIndicator[], ApiError>> => {
    try {
      if (binding.kind === 'mipe') {
        const scoped = await sql<Parameters<typeof mapProgramIndicator>[0]>`
          select p.snapshot_id, p.snapshot_date::text as snapshot_date,
            p.project_count::integer as nr_projects,
            p.allocated_eur::text as allocated_eur,
            p.received_eur::text as received_eur,
            p.paid_eur::text as paid_eur
          from pnrr.api_release_progress_v1 p
          where p.release_id = ${binding.releaseId}
            and p.release_lane = ${MIPE_INDICATORS_LANE}
            and p.record_kind = 'aggregate_indicator'
          order by p.snapshot_date, p.observation_id
        `.execute(db);
        return ok(scoped.rows.map(mapProgramIndicator));
      }
      const rows = await db
        .selectFrom('pnrr.program_indicators as pi')
        .select([
          'pi.snapshot_id',
          sql<string>`pi.snapshot_date::text`.as('snapshot_date'),
          'pi.nr_projects',
          sql<string | null>`pi.allocated_eur::text`.as('allocated_eur'),
          sql<string | null>`pi.received_eur::text`.as('received_eur'),
          sql<string | null>`pi.paid_eur::text`.as('paid_eur'),
        ])
        .orderBy('pi.snapshot_date', 'asc')
        .execute();
      return ok(rows.map(mapProgramIndicator));
    } catch (error) {
      return err(databaseError('listProgramIndicators failed', error));
    }
  };

  const listFundingCalls = async (
    page: CursorPageRequest,
    releaseId?: string
  ): Promise<Result<CursorPage<PnrrFundingCall>, ApiError>> => {
    const setup = sourcePageSetup(page, 'funding_calls', page.releaseId ?? releaseId);
    if (setup.isErr()) return err(setup.error);
    const { limit, fhash, after } = setup.value;
    try {
      const result = await sql<{
        call_id: string;
        call_title: string;
        budget_ron: string | null;
        total_eligible_value_ron: string | null;
        source_system: string;
        source_url: string;
        retrieved_at: string;
      }>`
        select call_id, call_title,
          budget_lei::text as budget_ron,
          total_eligible_value_lei::text as total_eligible_value_ron,
          source_system, source_url, retrieved_at::text
        from pnrr.api_funding_calls
        where (${after}::text is null or call_id > ${after})
        order by call_id
        limit ${limit + 1}
      `.execute(db);
      return ok(
        finishSourcePage(
          result.rows.map((row) => ({
            callId: row.call_id,
            title: row.call_title,
            budgetRon: row.budget_ron,
            totalEligibleValueRon: row.total_eligible_value_ron,
            sourceSystem: row.source_system,
            sourceUrl: row.source_url,
            retrievedAt: row.retrieved_at,
          })),
          limit,
          fhash,
          (row) => row.callId
        )
      );
    } catch (error) {
      return err(databaseError('listFundingCalls failed', error));
    }
  };

  const listFundingApplicationListings = async (
    page: CursorPageRequest,
    releaseId?: string
  ): Promise<Result<CursorPage<PnrrFundingApplicationListing>, ApiError>> => {
    const setup = sourcePageSetup(
      page,
      'funding_application_listings',
      page.releaseId ?? releaseId
    );
    if (setup.isErr()) return err(setup.error);
    const { limit, fhash, after } = setup.value;
    try {
      const result = await sql<{
        listing_id: string;
        listing_candidate_key_v1: string;
        call_id: string | null;
        source_request_call_id: string | null;
        applicant_cui: string | null;
        applicant_name: string | null;
        sent_at: string | null;
        order_number: string | null;
        completeness_status: string;
        source_system: string;
        source_url: string;
        retrieved_at: string;
      }>`
        select listing_id, listing_candidate_key_v1, call_id,
          source_request_call_id,
          case when applicant_cui ~ '^[0-9]{1,10}$'
            then applicant_cui end as applicant_cui,
          case when applicant_cui is null or applicant_cui ~ '^[0-9]{1,10}$'
            then applicant_name end as applicant_name,
          sent_at::text, order_number, completeness_status,
          source_system, source_url, retrieved_at::text
        from pnrr.api_funding_application_listings
        where (${after}::text is null or listing_id > ${after})
        order by listing_id
        limit ${limit + 1}
      `.execute(db);
      return ok(
        finishSourcePage(
          result.rows.map((row) => ({
            listingId: row.listing_id,
            listingCandidateKey: row.listing_candidate_key_v1,
            callId: row.call_id,
            sourceRequestCallId: row.source_request_call_id,
            applicantCui: row.applicant_cui,
            applicantName: row.applicant_name,
            sentAt: row.sent_at,
            orderNumber: row.order_number,
            completenessStatus: row.completeness_status,
            sourceSystem: row.source_system,
            sourceUrl: row.source_url,
            retrievedAt: row.retrieved_at,
          })),
          limit,
          fhash,
          (row) => row.listingId
        )
      );
    } catch (error) {
      return err(databaseError('listFundingApplicationListings failed', error));
    }
  };

  const listProgramRevisions = async (
    page: CursorPageRequest,
    releaseId?: string
  ): Promise<Result<CursorPage<PnrrProgramRevision>, ApiError>> => {
    const setup = sourcePageSetup(page, 'program_revisions', page.releaseId ?? releaseId);
    if (setup.isErr()) return err(setup.error);
    const { limit, fhash, after } = setup.value;
    try {
      const result = await sql<{
        revision_id: string;
        identifier_scheme: string;
        legal_reference: string;
        celex: string | null;
        legal_status: string;
        is_current_adopted: boolean;
        effective_date: string | null;
        source_authority: string;
        source_url: string;
        document_count: string;
        text_ready_document_count: string;
        ocr_required_document_count: string;
      }>`
        select r.revision_id, r.identifier_scheme, r.legal_reference, r.celex,
          r.legal_status, r.is_current_adopted, r.effective_date::text,
          r.source_authority, r.source_url,
          count(d.document_id)::text as document_count,
          count(*) filter (
            where d.text_extraction_status in ('text_ready', 'ocr_ready')
          )::text as text_ready_document_count,
          count(*) filter (
            where d.text_extraction_status = 'ocr_required'
          )::text as ocr_required_document_count
        from pnrr.program_revisions r
        left join pnrr.program_documents d
          on d.revision_id = r.revision_id and d.privacy_class = 'public'
        where r.privacy_class = 'public'
          and (${after}::text is null or r.revision_id > ${after})
        group by r.revision_id
        order by r.revision_id
        limit ${limit + 1}
      `.execute(db);
      return ok(
        finishSourcePage(
          result.rows.map((row) => ({
            revisionId: row.revision_id,
            identifierScheme: row.identifier_scheme,
            legalReference: row.legal_reference,
            celex: row.celex,
            legalStatus: row.legal_status,
            isCurrentAdopted: row.is_current_adopted,
            effectiveDate: row.effective_date,
            sourceAuthority: row.source_authority,
            sourceUrl: row.source_url,
            documentCount: Number(row.document_count),
            textReadyDocumentCount: Number(row.text_ready_document_count),
            ocrRequiredDocumentCount: Number(row.ocr_required_document_count),
          })),
          limit,
          fhash,
          (row) => row.revisionId
        )
      );
    } catch (error) {
      return err(databaseError('listProgramRevisions failed', error));
    }
  };

  const listCatalogResources = async (
    page: CursorPageRequest,
    releaseId?: string
  ): Promise<Result<CursorPage<PnrrCatalogResource>, ApiError>> => {
    const setup = sourcePageSetup(page, 'catalog_resources', page.releaseId ?? releaseId);
    if (setup.isErr()) return err(setup.error);
    const { limit, fhash, after } = setup.value;
    try {
      const result = await sql<{
        resource_id: string;
        package_id: string | null;
        resource_name: string | null;
        format: string | null;
        mimetype: string | null;
        datastore_active: boolean | null;
        file_url: string | null;
        last_modified: string | null;
        declared_hash: string | null;
        source_system: string;
        source_url: string;
        retrieved_at: string;
      }>`
        select resource_id, package_id, resource_name, format, mimetype,
          datastore_active, file_url, last_modified::text, declared_hash,
          source_system, source_url, retrieved_at::text
        from pnrr.api_catalog_resources
        where (${after}::text is null or resource_id > ${after})
        order by resource_id
        limit ${limit + 1}
      `.execute(db);
      return ok(
        finishSourcePage(
          result.rows.map((row) => ({
            resourceId: row.resource_id,
            packageId: row.package_id,
            resourceName: row.resource_name,
            format: row.format,
            mimeType: row.mimetype,
            datastoreActive: row.datastore_active,
            fileUrl: row.file_url,
            lastModified: row.last_modified,
            declaredHash: row.declared_hash,
            sourceSystem: row.source_system,
            sourceUrl: row.source_url,
            retrievedAt: row.retrieved_at,
          })),
          limit,
          fhash,
          (row) => row.resourceId
        )
      );
    } catch (error) {
      return err(databaseError('listCatalogResources failed', error));
    }
  };

  const listDocumentReferences = async (
    page: CursorPageRequest,
    releaseId?: string
  ): Promise<Result<CursorPage<PnrrDocumentReference>, ApiError>> => {
    const setup = sourcePageSetup(page, 'document_references', page.releaseId ?? releaseId);
    if (setup.isErr()) return err(setup.error);
    const { limit, fhash, after } = setup.value;
    try {
      const result = await sql<{
        document_key: string;
        acquisition_key: string | null;
        lot_key: string | null;
        announcement_key: string | null;
        program_revision_id: string | null;
        language: string | null;
        document_role: string | null;
        file_name: string | null;
        mime_type: string | null;
        document_type: string | null;
        source_url: string;
        retrieved_at: string | null;
        content_sha256: string | null;
        extraction_state: string;
        has_object_custody: boolean;
      }>`
        select document_key, acquisition_key, lot_key, announcement_key,
          program_revision_id, language, document_role, file_name, mime_type,
          document_type, source_url, retrieved_at::text, content_sha256,
          extraction_state, has_object_custody
        from pnrr.api_document_references
        where (${after}::text is null or document_key > ${after})
        order by document_key
        limit ${limit + 1}
      `.execute(db);
      return ok(
        finishSourcePage(
          result.rows.map((row) => ({
            documentKey: row.document_key,
            acquisitionKey: row.acquisition_key,
            lotKey: row.lot_key,
            announcementKey: row.announcement_key,
            programRevisionId: row.program_revision_id,
            language: row.language,
            documentRole: row.document_role,
            fileName: row.file_name,
            mimeType: row.mime_type,
            documentType: row.document_type,
            sourceUrl: row.source_url,
            retrievedAt: row.retrieved_at,
            contentSha256: row.content_sha256,
            extractionState: row.extraction_state,
            hasObjectCustody: row.has_object_custody,
          })),
          limit,
          fhash,
          (row) => row.documentKey
        )
      );
    } catch (error) {
      return err(databaseError('listDocumentReferences failed', error));
    }
  };

  /**
   * The release of a binding, by the ledger's id. A scoped release is recognized by its own
   * lanes and never takes the promoted-projection path, which would refuse
   * it. Legacy status reuses the ledger rows the binding already read.
   */
  const ledgerReleaseOf = async (
    binding: ServingBinding
  ): Promise<Result<PnrrRelease, ApiError>> => {
    if (binding.kind !== 'legacy') return ok(binding.release);
    try {
      if (binding.ledger !== null) {
        const active = binding.ledger.active ?? undefined;
        const latestPromotion = await sql<{
          run_id: string;
          source_snapshot_at: string;
          finished_at: string | null;
        }>`
          select run_id, source_snapshot_at::text, finished_at::text
          from etl.pnrr_projection_v2_runs
          where promoted_at is not null
          order by promoted_at desc, run_id desc
          limit 1
        `.execute(db);
        const promoted = latestPromotion.rows[0];
        if (active === undefined) {
          return ok({
            releaseId: 'pnrr-no-active-release',
            releaseKind: 'operational_snapshot',
            state: 'abstained',
            sourceSnapshotAt: promoted?.source_snapshot_at ?? null,
            completedAt: promoted?.finished_at ?? null,
            lanes: [
              {
                lane: 'release-manifest',
                state: 'abstained',
                asOf: promoted?.source_snapshot_at ?? null,
                suspended: true,
                reasonCodes: ['no_active_release'],
              },
            ],
            limitation:
              'Release manifests exist, but no generation has been explicitly activated for serving.',
          });
        }
        if (promoted === undefined) {
          return ok({
            releaseId: active.release_id,
            releaseKind: active.release_kind,
            state: 'abstained',
            sourceSnapshotAt: active.source_snapshot_at,
            completedAt: active.activated_at,
            lanes: [
              {
                lane: 'release-manifest',
                state: 'abstained',
                asOf: null,
                suspended: true,
                reasonCodes: ['promotion_generation_unverifiable'],
              },
            ],
            limitation:
              'The active manifest cannot be matched to a promoted projection generation.',
          });
        }
        if (promoted.run_id !== active.source_run_id) {
          return ok({
            releaseId: active.release_id,
            releaseKind: active.release_kind,
            state: 'abstained',
            sourceSnapshotAt: active.source_snapshot_at,
            completedAt: active.activated_at,
            lanes: [
              {
                lane: 'release-manifest',
                state: 'abstained',
                asOf: promoted.source_snapshot_at,
                suspended: true,
                reasonCodes: ['active_release_generation_mismatch'],
              },
            ],
            limitation:
              'Served PNRR tables were promoted after the active release; facts are withheld until that generation is validated and activated.',
          });
        }
        const lanes: readonly PnrrLaneFreshness[] = binding.ledger.lanes.map((lane) => ({
          lane: lane.lane,
          state:
            lane.suspended && lane.capability_state === 'served'
              ? 'degraded'
              : lane.capability_state,
          asOf: lane.as_of,
          suspended: lane.suspended,
          reasonCodes: [
            ...stringArray(lane.warnings),
            ...(lane.suspended ? ['refresh_suspended'] : []),
          ],
        }));
        if (lanes.length === 0) {
          return ok({
            releaseId: active.release_id,
            releaseKind: active.release_kind,
            state: 'abstained',
            sourceSnapshotAt: active.source_snapshot_at,
            completedAt: active.activated_at,
            lanes: [
              {
                lane: 'release-manifest',
                state: 'abstained',
                asOf: active.source_snapshot_at,
                suspended: true,
                reasonCodes: ['release_lane_manifest_empty'],
              },
            ],
            limitation: 'The active release has no lane manifest, so its facts cannot be verified.',
          });
        }
        const state: PnrrAnswerState = lanes.some(
          (lane) => lane.state === 'degraded' || lane.state === 'abstained'
        )
          ? 'degraded'
          : 'served';
        const activeWarnings = stringArray(active.warnings).join('; ');
        return ok({
          releaseId: active.release_id,
          releaseKind: active.release_kind,
          state,
          sourceSnapshotAt: active.source_snapshot_at,
          completedAt: active.activated_at,
          lanes,
          limitation:
            activeWarnings !== ''
              ? activeWarnings
              : 'Atomic release manifest with lane-specific counts and digests.',
        });
      }

      const releaseResult = await sql<{
        run_id: string;
        status: string;
        source_snapshot_at: string;
        finished_at: string | null;
      }>`
        select run_id, status, source_snapshot_at::text, finished_at::text
        from etl.pnrr_projection_v2_runs
        where promoted_at is not null
        order by promoted_at desc, run_id desc
        limit 1
      `.execute(db);
      const policyResult = await sql<{
        lane: string;
        suspended: boolean;
        suspend_reason: string | null;
        updated_at: string | null;
      }>`
        select lane, suspended, suspend_reason, updated_at::text
        from etl.sync_policy
        where source_id = 'pnrr'
        order by lane
      `.execute(db);

      const run = releaseResult.rows[0];
      const noRelease = run === undefined;
      const unsafePromotedGeneration = run !== undefined && run.status !== 'succeeded';
      const projectionPolicy = policyResult.rows.find((row) => row.lane === 'projection-v2');
      const lanes: PnrrLaneFreshness[] = [
        {
          lane: 'projection-v2',
          state: noRelease || unsafePromotedGeneration ? 'abstained' : 'degraded',
          asOf: run?.source_snapshot_at ?? null,
          suspended: projectionPolicy?.suspended ?? true,
          reasonCodes: [
            'release_manifest_incomplete',
            ...(unsafePromotedGeneration ? ['latest_promoted_generation_not_successful'] : []),
            ...(run?.status === 'promoted_validation_failed' ? ['promoted_validation_failed'] : []),
            ...(projectionPolicy?.suspended !== false ? ['refresh_suspended'] : []),
          ],
        },
        {
          lane: 'legacy-procurement',
          state: 'legacy_unversioned',
          asOf: null,
          suspended: true,
          reasonCodes: ['legacy_unversioned', 'procurement_money_abstained'],
        },
        {
          lane: 'documents',
          state: 'abstained',
          asOf: null,
          suspended: true,
          reasonCodes: ['document_extraction_not_activated'],
        },
      ];

      return ok({
        releaseId: run?.run_id ?? NO_SUCCESSFUL_RELEASE,
        releaseKind: 'operational_snapshot',
        state: noRelease || unsafePromotedGeneration ? 'abstained' : 'degraded',
        sourceSnapshotAt: run?.source_snapshot_at ?? null,
        completedAt: run?.finished_at ?? null,
        lanes,
        limitation: unsafePromotedGeneration
          ? 'The latest promoted projection did not complete validation; PNRR facts are withheld.'
          : 'Operational loader completion only: per-lane immutable counts and digests are not yet preserved as an atomic release manifest.',
      });
    } catch (error) {
      return err(databaseError('getCurrentRelease failed', error));
    }
  };

  /** The release a binding serves, as the answers give it. */
  const releaseOf = async (binding: ServingBinding): Promise<Result<PnrrRelease, ApiError>> =>
    (await ledgerReleaseOf(binding)).map(servedRelease);

  const getCurrentRelease = async (): Promise<Result<PnrrRelease, ApiError>> => {
    const binding = await resolveBinding();
    return binding.isErr() ? err(binding.error) : releaseOf(binding.value);
  };

  /** Scoped dashboard capabilities follow the declared lane capability they read. */
  const SCOPED_DERIVED_CAPABILITIES: Readonly<Record<string, string>> = {
    overview: 'indicators',
    places: 'projects',
  };

  const getCapabilities = async (): Promise<Result<readonly PnrrCapability[], ApiError>> => {
    const binding = await resolveBinding();
    if (binding.isErr()) return err(binding.error);
    const scoped = binding.value.kind === 'mipe';
    const release = await releaseOf(binding.value);
    if (release.isErr()) return err(release.error);
    if (release.value.state === 'abstained') {
      const reasonCodes = release.value.lanes.flatMap((lane) => lane.reasonCodes);
      return ok(
        PNRR_CAPABILITY_IDS.map((id) => ({
          id,
          releaseId: release.value.releaseId,
          state: 'abstained' as const,
          reasonCodes,
          limitation: release.value.limitation,
        }))
      );
    }
    if (release.value.releaseId.startsWith('pnrr-release-v1:')) {
      try {
        const result = await sql<{
          capability: string;
          capability_state: 'served' | 'degraded' | 'abstained';
          reason_codes: string[];
          limitation: string | null;
        }>`
          select capability, capability_state, reason_codes, limitation
          from etl.pnrr_release_capabilities
          where release_id = ${activeIdOf(binding.value)}
          order by capability
        `.execute(db);
        const byId = new Map(result.rows.map((row) => [row.capability, row]));
        const declared = PNRR_CAPABILITY_IDS.map((id): PnrrCapability => {
          const row = byId.get(id);
          const basis = scoped ? byId.get(SCOPED_DERIVED_CAPABILITIES[id] ?? '') : undefined;
          if (row === undefined && basis !== undefined && basis.capability_state !== 'abstained') {
            return {
              id,
              releaseId: release.value.releaseId,
              state: 'degraded',
              reasonCodes: [`derived_from_${basis.capability}`, 'ords_payment_amounts_withheld'],
              limitation: `Served from the release's ${basis.capability} capability; ORDS payment and commitment facts are withheld.`,
            };
          }
          if (row === undefined) {
            return {
              id,
              releaseId: release.value.releaseId,
              state: 'abstained',
              reasonCodes: ['capability_not_declared_for_release'],
              limitation:
                'This capability is absent from the active release manifest and is withheld.',
            };
          }
          return {
            id: row.capability,
            releaseId: release.value.releaseId,
            state: row.capability_state,
            reasonCodes: row.reason_codes,
            limitation: row.limitation,
          };
        });
        const additional = result.rows
          .filter(
            (row) =>
              !PNRR_CAPABILITY_IDS.includes(row.capability as (typeof PNRR_CAPABILITY_IDS)[number])
          )
          .map((row): PnrrCapability => ({
            id: row.capability,
            releaseId: release.value.releaseId,
            state: row.capability_state,
            reasonCodes: row.reason_codes,
            limitation: row.limitation,
          }));
        return ok(
          [...declared, ...additional].sort((left, right) => left.id.localeCompare(right.id))
        );
      } catch (error) {
        return err(databaseError('getCapabilities manifest read failed', error));
      }
    }
    // Global abstention returned above; this branch describes a legacy,
    // non-manifest release that is queryable only in degraded mode.
    return ok([
      {
        id: 'overview',
        releaseId: release.value.releaseId,
        state: 'degraded',
        reasonCodes: ['release_manifest_incomplete', 'payment_duplicate_review_pending'],
        limitation:
          'Facts are source-separated; payment totals remain degraded pending duplicate review.',
      },
      {
        id: 'projects',
        releaseId: release.value.releaseId,
        state: 'degraded',
        reasonCodes: ['release_scoped_observation_key', 'project_membership_not_persisted'],
        limitation:
          'The route key is the current MIPE observation id until durable project_key_v1 membership is loaded.',
      },
      {
        id: 'organizations',
        releaseId: release.value.releaseId,
        state: 'degraded',
        reasonCodes: ['aliases_incomplete'],
        limitation:
          'CUI identity is authoritative; source aliases are not yet a complete versioned set.',
      },
      {
        id: 'places',
        releaseId: release.value.releaseId,
        state: 'degraded',
        reasonCodes: ['uat_inferred_count_only'],
        limitation: 'County facts are source-role-qualified; inferred UAT is count-only.',
      },
      {
        id: 'verification',
        releaseId: release.value.releaseId,
        state: 'degraded',
        reasonCodes: ['verification_rules_runtime_v1'],
        limitation:
          'Deterministic quality checks are served; review decisions are not written here.',
      },
      {
        id: 'program_revision',
        releaseId: release.value.releaseId,
        state: 'degraded',
        reasonCodes: ['current_adopted_items_incomplete', 'newer_council_amendment_pending'],
        limitation:
          'Revision and document metadata are served. The current adopted annex is not yet available as extracted items, and a newer Council amendment remains pending.',
      },
      {
        id: 'procurement_money',
        releaseId: release.value.releaseId,
        state: 'abstained',
        reasonCodes: ['participant_allocation_unresolved'],
        limitation: 'Counts, roles and evidence are available; additive money is not.',
      },
      {
        id: 'documents',
        releaseId: release.value.releaseId,
        state: 'degraded',
        reasonCodes: ['metadata_only', 'document_extraction_not_activated'],
        limitation:
          'Public document metadata and custody state are available; extracted text and claims remain unavailable.',
      },
    ]);
  };

  /** Answer metadata; a scoped release states its withheld ORDS facts and its own provenance. */
  const answerMeta = (
    scope: PnrrAnalysisScope,
    release: PnrrRelease,
    coverage: PnrrAnswerMeta['coverage'],
    reasonCodes: readonly string[] = [],
    scoped = false
  ): PnrrAnswerMeta => ({
    scope,
    state: release.state,
    reasonCodes: scoped
      ? ['ords_payment_amounts_withheld', 'ords_commitments_not_loaded', ...reasonCodes]
      : release.releaseId === servedReleaseId(NO_SUCCESSFUL_RELEASE)
        ? ['no_successful_projection_release', ...reasonCodes]
        : release.releaseId.startsWith('pnrr-release-v1:')
          ? reasonCodes
          : ['release_manifest_incomplete', ...reasonCodes],
    coverage,
    release,
    caveats: scoped
      ? [
          'Program figures are the publisher-reported MIPE national indicators of this release; the API does not recompute them.',
          'Project observations are rows of the MIPE projects snapshot, a different measure from the publisher-reported project count.',
          'The MIPE source date and the ORDS capture date are independent. ORDS payment amounts, payment counts and commitments are withheld.',
          'RON and EUR values remain source-native and are never converted by the API.',
        ]
      : [
          'Payments, commitments and program indicators are different grains and are never summed.',
          'RON and EUR values remain source-native and are never converted by the API.',
          'The operational release does not yet provide historical release querying.',
        ],
    provenance: scoped
      ? ['pnrr.api_release_progress_v1', 'etl.pnrr_release_lanes']
      : ['pnrr.api_payments', 'pnrr.api_commitments', 'pnrr.api_progress_current'],
  });

  const percent = (covered: number, total: number): number | null =>
    total === 0
      ? null
      : new Decimal(covered)
          .times(100)
          .div(total)
          .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
          .toNumber();

  /**
   * One overview statement for both bindings. A scoped release reads its
   * single publisher-reported indicator row (taken only when exactly one
   * exists, never summed) and its projects lane; its ORDS sections select
   * nulls instead of reading legacy payments or commitments.
   */
  const getOverview = async (
    binding: ReadBinding,
    scope: PnrrAnalysisScope
  ): Promise<Result<PnrrOverview, ApiError>> => {
    const release = await releaseOf(binding);
    if (release.isErr()) return err(release.error);
    const scopedReleaseId = scopedIdOf(binding);
    const indicator =
      scopedReleaseId === null
        ? sql`select snapshot_date, project_count::integer as nr_projects,
            allocated_eur, received_eur, paid_eur, null::bigint as indicator_rows
          from pnrr.api_progress_current
          where record_kind = 'aggregate_indicator'
          order by snapshot_date desc
          limit 1`
        : scopedIndicatorRow(scopedReleaseId);
    try {
      const result = await sql<
        IndicatorColumns & {
          payment_count: string | null;
          payment_net_ron: string | null;
          payment_gross_ron: string | null;
          payment_reversal_ron: string | null;
          payment_first_date: string | null;
          payment_last_date: string | null;
          commitment_count: string | null;
          additive_commitment_count: string | null;
          unresolved_commitment_count: string | null;
          additive_commitment_ron: string | null;
          progress_total_count: string;
          progress_observed_count: string;
          progress_completed_count: string;
          progress_over_hundred_count: string;
          missing_financial_progress_count: string;
          missing_physical_progress_count: string;
        }
      >`
        with latest_indicator as (${indicator}), payment_stats as (
          ${
            scopedReleaseId !== null
              ? sql`select null::bigint as payment_count, null::text as payment_net_ron,
                  null::text as payment_gross_ron, null::text as payment_reversal_ron,
                  null::text as payment_first_date, null::text as payment_last_date`
              : sql`select count(*) as payment_count,
            sum(amount_lei)::text as payment_net_ron,
            sum(amount_lei) filter (where payment_direction = 'disbursement')::text
              as payment_gross_ron,
            (-sum(amount_lei) filter (where payment_direction = 'reversal'))::text
              as payment_reversal_ron,
            min(payment_date)::text as payment_first_date,
            max(payment_date)::text as payment_last_date
          from pnrr.api_payments p
          where (${scope.componentCode}::text is null or p.component_code = ${scope.componentCode})
            and (${scope.beneficiaryCui}::text is null or p.beneficiary_cui = ${scope.beneficiaryCui})
            and (${scope.countySiruta}::text is null or p.county_siruta = ${scope.countySiruta})
            and (${scope.from}::date is null or p.payment_date >= ${scope.from}::date)
            and (${scope.to}::date is null or p.payment_date <= ${scope.to}::date)`
          }
        ), commitment_stats as (
          ${
            scopedReleaseId !== null
              ? sql`select null::bigint as commitment_count,
                  null::bigint as additive_commitment_count,
                  null::bigint as unresolved_commitment_count,
                  null::text as additive_commitment_ron`
              : sql`select count(*) as commitment_count,
            count(*) filter (where total_value is not null) as additive_commitment_count,
            count(*) filter (where total_value is null) as unresolved_commitment_count,
            sum(total_value)::text as additive_commitment_ron
          from pnrr.api_commitments c
          where (${scope.componentCode}::text is null or c.component_code = ${scope.componentCode})
            and (${scope.beneficiaryCui}::text is null or c.beneficiary_cui = ${scope.beneficiaryCui})
            and (${scope.countySiruta}::text is null or c.county_siruta = ${scope.countySiruta})
            and (${scope.from}::date is null or c.commitment_date >= ${scope.from}::date)
            and (${scope.to}::date is null or c.commitment_date <= ${scope.to}::date)`
          }
        ), progress_stats as (
          select count(*) as progress_total_count,
            count(*) filter (
              where p.physical_progress is not null or p.financial_progress is not null
            ) as progress_observed_count,
            count(*) filter (where p.physical_progress >= 1) as progress_completed_count,
            count(*) filter (
              where p.physical_progress > 1 or p.financial_progress > 1
            ) as progress_over_hundred_count,
            count(*) filter (where p.financial_progress is null)
              as missing_financial_progress_count,
            count(*) filter (where p.physical_progress is null)
              as missing_physical_progress_count
          from ${progressRows(scopedReleaseId)} and ${progressScope(scope, scope.countySiruta)}
        )
        select li.indicator_rows::text as indicator_row_count,
          li.snapshot_date::text as indicator_snapshot_date,
          li.nr_projects as indicator_project_count,
          li.allocated_eur::text as allocation_eur,
          li.received_eur::text as received_eur,
          li.paid_eur::text as paid_eur,
          ps.*, cs.*, prs.*
        from payment_stats ps
        cross join commitment_stats cs
        cross join progress_stats prs
        left join latest_indicator li on true
      `.execute(db);
      const row = result.rows[0];
      if (row === undefined) return err(databaseError('getOverview returned no aggregate row'));
      const paymentCount = countOrNull(row.payment_count);
      const commitmentCount = countOrNull(row.commitment_count);
      const additiveCount = countOrNull(row.additive_commitment_count);
      const progressTotal = Number(row.progress_total_count);
      const progressObserved = Number(row.progress_observed_count);
      const coverage = [
        ...(commitmentCount === null || additiveCount === null
          ? []
          : [
              {
                field: 'commitment.additiveValue',
                covered: additiveCount,
                total: commitmentCount,
                percent: percent(additiveCount, commitmentCount),
              },
            ]),
        {
          field: 'progress.physical',
          covered: progressTotal - Number(row.missing_physical_progress_count),
          total: progressTotal,
          percent: percent(
            progressTotal - Number(row.missing_physical_progress_count),
            progressTotal
          ),
        },
      ];
      const money = (
        factType:
          | 'plan_allocation'
          | 'eu_receipt'
          | 'national_reported_payment'
          | 'beneficiary_payment'
          | 'commitment',
        amount: string | null,
        currency: 'RON' | 'EUR',
        coveredCount: number | null,
        totalCount: number | null
      ): PnrrMoneyFact =>
        coveredCount === null || totalCount === null
          ? withheldMoneyFact(factType, currency)
          : {
              factType,
              amount,
              currency,
              aggregationState: 'additive',
              coveredCount,
              totalCount,
            };
      return ok({
        meta: answerMeta(
          scope,
          release.value,
          coverage,
          scopedReleaseId === null
            ? ['payment_duplicate_review_pending']
            : [...indicatorReasonsOf(row)],
          scopedReleaseId !== null
        ),
        program: programOf(row),
        beneficiaryPayments: {
          count: paymentCount,
          netRon: money(
            'beneficiary_payment',
            row.payment_net_ron,
            'RON',
            paymentCount,
            paymentCount
          ),
          grossRon: money(
            'beneficiary_payment',
            row.payment_gross_ron,
            'RON',
            paymentCount,
            paymentCount
          ),
          reversalRon: money(
            'beneficiary_payment',
            row.payment_reversal_ron,
            'RON',
            paymentCount,
            paymentCount
          ),
          firstDate: row.payment_first_date,
          lastDate: row.payment_last_date,
        },
        commitments: {
          count: commitmentCount,
          additiveCount,
          unresolvedCount: countOrNull(row.unresolved_commitment_count),
          additiveRon: money(
            'commitment',
            row.additive_commitment_ron,
            'RON',
            additiveCount,
            commitmentCount
          ),
        },
        delivery: {
          observedCount: progressObserved,
          completedCount: Number(row.progress_completed_count),
          overHundredCount: Number(row.progress_over_hundred_count),
          missingFinancialProgressCount: Number(row.missing_financial_progress_count),
          missingPhysicalProgressCount: Number(row.missing_physical_progress_count),
        },
      });
    } catch (error) {
      return err(databaseError('getOverview failed', error));
    }
  };

  /**
   * The dashboard server's fixed input (PNRR-RESTORE-API-02), for an active
   * scoped MIPE release only. Observations come solely from the privacy-fenced
   * history view as compact dashboard fields (PNRR-RESTORE-API-03), with the
   * project select's CUI mask and formats: every public row of the release's
   * own projects snapshot, canonical or not. Prior-date rows are
   * excluded twice, by the generation's current flag and by the projects
   * lane's source date. Nothing is read when the asserted release is not the
   * bound one.
   */
  const getDashboardSnapshot = async (
    binding: ReadBinding,
    assertReleaseId: string | undefined
  ): Promise<Result<PnrrDashboardSnapshotRead, ApiError>> => {
    if (binding.kind !== 'mipe') {
      return err(
        serviceUnavailable(
          'PNRR dashboard snapshot is served only for an active scoped MIPE release.'
        )
      );
    }
    const release = servedRelease(binding.release);
    if (assertReleaseId !== undefined && assertReleaseId !== release.releaseId) {
      return ok({
        kind: 'release_mismatch',
        expectedReleaseId: assertReleaseId,
        currentReleaseId: release.releaseId,
      });
    }
    const sourceDate =
      binding.release.lanes.find((lane) => lane.lane === MIPE_PROJECTS_LANE)?.asOf ?? null;
    if (sourceDate === null) return err(servingReleaseUnavailable());
    try {
      const indicator = await sql<IndicatorColumns>`
        select li.indicator_rows::text as indicator_row_count,
          li.snapshot_date::text as indicator_snapshot_date,
          li.nr_projects as indicator_project_count,
          li.allocated_eur::text as allocation_eur,
          li.received_eur::text as received_eur,
          li.paid_eur::text as paid_eur
        from (${scopedIndicatorRow(binding.releaseId)}) li
      `.execute(db);
      const program = indicator.rows[0];
      if (program === undefined) {
        return err(databaseError('getDashboardSnapshot returned no indicator row'));
      }
      // One row, one JSON value: PostgreSQL aggregates fixed-order cell
      // arrays instead of sending one wire row per observation.
      const aggregated = await sql<{ observations: unknown }>`
        select coalesce(
          json_agg(
            json_build_array(${sql.join(
              PNRR_DASHBOARD_OBSERVATION_FIELDS.map((field) => DASHBOARD_OBSERVATION_SQL[field])
            )})
            order by p.observation_id
          ),
          '[]'::json
        ) as observations
        from pnrr.api_release_project_history_v1 p
        where p.release_id = ${binding.releaseId}
          and p.record_kind = 'project_progress'
          and p.is_current_observation
          and p.snapshot_date = (${sourceDate}::timestamptz at time zone 'UTC')::date
      `.execute(db);
      const cells = aggregated.rows[0]?.observations;
      if (!Array.isArray(cells)) {
        return err(databaseError('getDashboardSnapshot returned no observation aggregate'));
      }
      const repeating = await repeatingRows(binding.releaseId).execute(db);
      const repeats = new Map(repeating.rows.map((row) => [row.observation_id, row.repeated_id]));
      const observations: PnrrDashboardObservation[] = [];
      for (const item of cells as readonly unknown[]) {
        const observation = decodeDashboardObservation(item);
        if (observation === null) {
          return err(databaseError('getDashboardSnapshot returned a malformed observation'));
        }
        const repeated = repeats.get(observation.sourceObservationId) ?? null;
        observations.push(
          repeated === null ? observation : { ...observation, repeatsObservationId: repeated }
        );
      }
      return ok({
        kind: 'snapshot',
        snapshot: {
          release,
          program: programOf(program),
          exchangeRates: await exchangeRates(Number(sourceDate.slice(0, 4))).catch(() => null),
          observations,
        },
      });
    } catch (error) {
      return err(databaseError('getDashboardSnapshot failed', error));
    }
  };

  const getPlaceProfile = async (
    binding: ReadBinding,
    countySiruta: string,
    scope: PnrrAnalysisScope
  ): Promise<Result<PnrrPlaceProfile | null, ApiError>> => {
    const release = await releaseOf(binding);
    if (release.isErr()) return err(release.error);
    const scopedReleaseId = scopedIdOf(binding);
    // A scoped release selects null for every ORDS fact; legacy reads them.
    const ords = (fact: RawBuilder<unknown>): RawBuilder<unknown> =>
      scopedReleaseId === null ? fact : sql`null`;
    // All payment measurements use the same filtered rows. Never put a legacy
    // payment view in the SQL for a release that withholds these facts.
    const payments =
      scopedReleaseId === null
        ? sql`select count(*) as payment_count,
          count(p.amount_lei) as payment_lei_count,
          count(p.payment_date) as payment_dated_count,
          count(p.amount_lei) filter (where p.payment_date is null) as undated_lei_count,
          sum(p.amount_lei)::text as payment_net_ron
        from pnrr.api_payments p
        where p.county_siruta = ${countySiruta}
          and (${scope.componentCode}::text is null or p.component_code = ${scope.componentCode})
          and (${scope.beneficiaryCui}::text is null or p.beneficiary_cui = ${scope.beneficiaryCui})
          and (${scope.from}::date is null or p.payment_date >= ${scope.from}::date)
          and (${scope.to}::date is null or p.payment_date <= ${scope.to}::date)`
        : sql`select null::bigint as payment_count, null::bigint as payment_lei_count,
          null::bigint as payment_dated_count, null::bigint as undated_lei_count, null::text as payment_net_ron`;
    const countyFallback =
      scopedReleaseId === null
        ? sql`(select max(county_name) from pnrr.api_payments where county_siruta = ${countySiruta}),
            (select max(county_name) from pnrr.api_commitments where county_siruta = ${countySiruta})`
        : sql`(select max(p.county_name) from ${progressRows(scopedReleaseId)}
            and p.county_siruta = ${countySiruta})`;
    try {
      const result = await sql<{
        county_name: string | null;
        payment_count: string | null;
        payment_lei_count: string | null;
        payment_dated_count: string | null;
        undated_lei_count: string | null;
        payment_net_ron: string | null;
        commitment_count: string | null;
        additive_commitment_count: string | null;
        unresolved_commitment_count: string | null;
        additive_commitment_ron: string | null;
        project_observation_count: string;
        source_locality_label_count: string;
      }>`
        with canonical_county as (
          select county_siruta_code, max(county_name) as county_name
          from core.territories
          where county_siruta_code = ${countySiruta}
          group by county_siruta_code
        )
        select
          coalesce(cc.county_name, ${countyFallback}) as county_name,
          payments.*,
          ${ords(sql`(select count(*) from pnrr.api_commitments c
            where c.county_siruta = ${countySiruta}
              and (${scope.componentCode}::text is null or c.component_code = ${scope.componentCode})
              and (${scope.beneficiaryCui}::text is null or c.beneficiary_cui = ${scope.beneficiaryCui})
              and (${scope.from}::date is null or c.commitment_date >= ${scope.from}::date)
              and (${scope.to}::date is null or c.commitment_date <= ${scope.to}::date))`)}
            as commitment_count,
          ${ords(sql`(select count(*) from pnrr.api_commitments c
            where c.county_siruta = ${countySiruta} and c.total_value is not null
              and (${scope.componentCode}::text is null or c.component_code = ${scope.componentCode})
              and (${scope.beneficiaryCui}::text is null or c.beneficiary_cui = ${scope.beneficiaryCui})
              and (${scope.from}::date is null or c.commitment_date >= ${scope.from}::date)
              and (${scope.to}::date is null or c.commitment_date <= ${scope.to}::date))`)}
            as additive_commitment_count,
          ${ords(sql`(select count(*) from pnrr.api_commitments c
            where c.county_siruta = ${countySiruta} and c.total_value is null
              and (${scope.componentCode}::text is null or c.component_code = ${scope.componentCode})
              and (${scope.beneficiaryCui}::text is null or c.beneficiary_cui = ${scope.beneficiaryCui})
              and (${scope.from}::date is null or c.commitment_date >= ${scope.from}::date)
              and (${scope.to}::date is null or c.commitment_date <= ${scope.to}::date))`)}
            as unresolved_commitment_count,
          ${ords(sql`(select sum(total_value)::text from pnrr.api_commitments c
            where c.county_siruta = ${countySiruta}
              and (${scope.componentCode}::text is null or c.component_code = ${scope.componentCode})
              and (${scope.beneficiaryCui}::text is null or c.beneficiary_cui = ${scope.beneficiaryCui})
              and (${scope.from}::date is null or c.commitment_date >= ${scope.from}::date)
              and (${scope.to}::date is null or c.commitment_date <= ${scope.to}::date))`)}
            as additive_commitment_ron,
          (select count(*) from ${progressRows(scopedReleaseId)}
            and p.county_siruta = ${countySiruta} and ${progressScope(scope, null)})
            as project_observation_count,
          (select count(*) from ${progressRows(scopedReleaseId)}
            and p.county_siruta = ${countySiruta} and p.locality_name is not null
            and ${progressScope(scope, null)})
            as source_locality_label_count
        from canonical_county cc cross join (${payments}) payments
      `.execute(db);
      const row = result.rows[0];
      if (row === undefined) return ok(null);
      const commitmentCount = countOrNull(row.commitment_count);
      const additiveCount = countOrNull(row.additive_commitment_count);
      const paymentCount = countOrNull(row.payment_count);
      const coverage: PnrrCoverage[] = [];
      const cover = (field: string, covered: number | null, total: number | null) => {
        if (
          covered !== null &&
          total !== null &&
          Number.isSafeInteger(covered) &&
          Number.isSafeInteger(total) &&
          covered >= 0 &&
          covered <= total
        )
          coverage.push({ field, covered, total, percent: percent(covered, total) });
      };
      cover('commitment.additiveValue', additiveCount, commitmentCount);
      cover('payment.amountLei', countOrNull(row.payment_lei_count), paymentCount);
      // A date filter already discarded rows without a date.
      if (scope.from == null && scope.to == null) {
        const dated = countOrNull(row.payment_dated_count);
        cover('payment.paymentDate', dated, paymentCount);
        // Equal date and amount counts say nothing about which rows overlap.
        if (paymentCount !== null && dated !== null && dated < paymentCount)
          cover(
            'payment.undatedAmountLei',
            countOrNull(row.undated_lei_count),
            paymentCount - dated
          );
      }
      const meta = answerMeta(
        { ...scope, countySiruta },
        release.value,
        coverage,
        ['uat_inferred_count_only'],
        scopedReleaseId !== null
      );
      return ok({
        meta:
          paymentCount === null
            ? meta
            : { ...meta, caveats: [...meta.caveats, PNRR_PAYMENT_COUNTY_NOTE] },
        countySiruta,
        countyName: row.county_name,
        paymentCount,
        paymentNetRon: row.payment_net_ron,
        commitmentCount,
        additiveCommitmentCount: additiveCount,
        unresolvedCommitmentCount: countOrNull(row.unresolved_commitment_count),
        additiveCommitmentRon: row.additive_commitment_ron,
        projectObservationCount: Number(row.project_observation_count),
        sourceLocalityLabelCount: Number(row.source_locality_label_count),
        sourceLocalityLabelValue: null,
      });
    } catch (error) {
      return err(databaseError('getPlaceProfile failed', error));
    }
  };

  /** Map inputs: canonical counties; a scoped release keeps ORDS facts null, never zero. */
  const listPlaces = async (
    binding: ReadBinding,
    scope: PnrrAnalysisScope
  ): Promise<Result<readonly PnrrPlaceSummary[], ApiError>> => {
    const scopedReleaseId = scopedIdOf(binding);
    const ordsZero = scopedReleaseId === null ? sql`0` : sql`null::bigint`;
    try {
      const result = await sql<{
        county_siruta: string;
        county_name: string;
        payment_count: string | null;
        payment_net_ron: string | null;
        commitment_count: string | null;
        additive_commitment_count: string | null;
        unresolved_commitment_count: string | null;
        additive_commitment_ron: string | null;
        project_observation_count: string;
        source_locality_label_count: string;
      }>`
        with counties as (
          select county_siruta_code as county_siruta,
            max(county_name) as county_name
          from core.territories
          where county_siruta_code is not null
            and county_name is not null
          group by county_siruta_code
        ), payment_stats as (${
          scopedReleaseId !== null
            ? sql`select co.county_siruta, null::bigint as payment_count,
                null::text as payment_net_ron from counties co where false`
            : sql`select p.county_siruta, count(*) as payment_count,
            sum(p.amount_lei)::text as payment_net_ron
          from pnrr.api_payments p
          where p.county_siruta is not null
            and (${scope.componentCode}::text is null or p.component_code = ${scope.componentCode})
            and (${scope.beneficiaryCui}::text is null or p.beneficiary_cui = ${scope.beneficiaryCui})
            and (${scope.from}::date is null or p.payment_date >= ${scope.from}::date)
            and (${scope.to}::date is null or p.payment_date <= ${scope.to}::date)
          group by p.county_siruta`
        }), commitment_stats as (${
          scopedReleaseId !== null
            ? sql`select co.county_siruta, null::bigint as commitment_count,
                null::bigint as additive_commitment_count,
                null::bigint as unresolved_commitment_count,
                null::text as additive_commitment_ron from counties co where false`
            : sql`select c.county_siruta, count(*) as commitment_count,
            count(*) filter (where c.total_value is not null)
              as additive_commitment_count,
            count(*) filter (where c.total_value is null)
              as unresolved_commitment_count,
            sum(c.total_value)::text as additive_commitment_ron
          from pnrr.api_commitments c
          where c.county_siruta is not null
            and (${scope.componentCode}::text is null or c.component_code = ${scope.componentCode})
            and (${scope.beneficiaryCui}::text is null or c.beneficiary_cui = ${scope.beneficiaryCui})
            and (${scope.from}::date is null or c.commitment_date >= ${scope.from}::date)
            and (${scope.to}::date is null or c.commitment_date <= ${scope.to}::date)
          group by c.county_siruta`
        }), progress_stats as (
          select p.county_siruta, count(*) as project_observation_count,
            count(*) filter (where p.locality_name is not null)
              as source_locality_label_count
          from ${progressRows(scopedReleaseId)}
            and p.county_siruta is not null
            and ${progressScope(scope, null)}
          group by p.county_siruta
        )
        select co.county_siruta, co.county_name,
          coalesce(ps.payment_count, ${ordsZero}) as payment_count,
          ps.payment_net_ron,
          coalesce(cs.commitment_count, ${ordsZero}) as commitment_count,
          coalesce(cs.additive_commitment_count, ${ordsZero}) as additive_commitment_count,
          coalesce(cs.unresolved_commitment_count, ${ordsZero}) as unresolved_commitment_count,
          cs.additive_commitment_ron,
          coalesce(prs.project_observation_count, 0) as project_observation_count,
          coalesce(prs.source_locality_label_count, 0)
            as source_locality_label_count
        from counties co
        left join payment_stats ps using (county_siruta)
        left join commitment_stats cs using (county_siruta)
        left join progress_stats prs using (county_siruta)
        where ${scope.countySiruta}::text is null or co.county_siruta = ${scope.countySiruta}
        order by co.county_name, co.county_siruta
      `.execute(db);
      return ok(
        result.rows.map((row) => ({
          countySiruta: row.county_siruta,
          countyName: row.county_name,
          paymentCount: countOrNull(row.payment_count),
          paymentNetRon: row.payment_net_ron,
          commitmentCount: countOrNull(row.commitment_count),
          additiveCommitmentCount: countOrNull(row.additive_commitment_count),
          unresolvedCommitmentCount: countOrNull(row.unresolved_commitment_count),
          additiveCommitmentRon: row.additive_commitment_ron,
          projectObservationCount: Number(row.project_observation_count),
          sourceLocalityLabelCount: Number(row.source_locality_label_count),
          sourceLocalityLabelValue: null,
        }))
      );
    } catch (error) {
      return err(databaseError('listPlaces failed', error));
    }
  };

  const getVerification = async (
    binding: LegacyBinding,
    scope: PnrrAnalysisScope
  ): Promise<Result<PnrrVerificationSummary, ApiError>> => {
    const release = await releaseOf(binding);
    if (release.isErr()) return err(release.error);
    try {
      const result = await sql<{
        unresolved_commitment_count: string;
        duplicate_payment_group_count: string;
        missing_commitment_source_url_count: string;
        end_before_start_count: string;
        over_hundred_progress_count: string;
        missing_progress_link_count: string;
      }>`
        select
          (select count(*) from pnrr.api_commitments where total_value is null)
            as unresolved_commitment_count,
          (select count(*) from pnrr.payment_duplicate_groups
            where classification <> 'single_observation')
            as duplicate_payment_group_count,
          (select count(*) from pnrr.api_commitments
            where source_url is null or source_url = '')
            as missing_commitment_source_url_count,
          (select count(*) from pnrr.api_commitments where date_quality = 'end_before_start')
            as end_before_start_count,
          (select count(*) from pnrr.api_progress_current
            where record_kind = 'project_progress'
              and (physical_progress > 1 or financial_progress > 1))
            as over_hundred_progress_count,
          (select count(*) from pnrr.progress_observations po
            where po.privacy_class = 'public'
              and po.commitment_business_id is not null
              and po.commitment_envelope_key_v1 is null
              -- Staged release-scoped rows are never legacy facts.
              and (to_jsonb(po) ->> 'release_scope') is null)
            as missing_progress_link_count
      `.execute(db);
      const row = result.rows[0];
      if (row === undefined) return err(databaseError('getVerification returned no aggregate row'));
      return ok({
        meta: answerMeta(scope, release.value, [], ['verification_rules_runtime_v1']),
        ruleSetVersion: 'pnrr-verification-v1',
        unresolvedCommitmentCount: Number(row.unresolved_commitment_count),
        duplicatePaymentGroupCount: Number(row.duplicate_payment_group_count),
        missingCommitmentSourceUrlCount: Number(row.missing_commitment_source_url_count),
        endBeforeStartCount: Number(row.end_before_start_count),
        overHundredProgressCount: Number(row.over_hundred_progress_count),
        missingProgressLinkCount: Number(row.missing_progress_link_count),
      });
    } catch (error) {
      return err(databaseError('getVerification failed', error));
    }
  };

  // ── procurement graph ───────────────────────────────────────────────────────

  const listAcquisitions = async (
    rawFilter: FilterInput,
    page: CursorPageRequest
  ): Promise<Result<CursorPage<PnrrAcquisition>, ApiError>> => {
    const normalized = normalizePnrrFilter(rawFilter);
    if (normalized.isErr()) return err(normalized.error);
    const f = normalized.value;
    const driving = requireDrivingPredicate(
      f,
      ['beneficiaryCui', 'signedAt', 'announcementKey', 'componentCode'],
      'beneficiaryCui / signedAt / announcementKey / componentCode'
    );
    if (driving.isErr()) return err(driving.error);

    const limit = clampFirst(page.first);
    const fhash = releaseBoundFhash(fhashFor(pnrrAcquisitionsFilterSpec, f), page.releaseId);
    let cursorKeys: readonly string[] | undefined;
    if (page.after !== undefined) {
      const decoded = decodeCursor(page.after, { sort: 'signed_at', dir: 'desc', fhash });
      if (decoded.isErr()) return err(decoded.error);
      cursorKeys = decoded.value.keys;
    }

    // componentCode lives on the joined announcement; the rest on `a`.
    const needsJoin = hasField(f, 'componentCode');
    const kernel = kernelConditions(pnrrAcquisitionsFilterSpec, f);
    if (kernel.isErr()) return err(kernel.error);
    const conds: RawBuilder<unknown>[] = [kernel.value];
    if (cursorKeys?.length === 2) {
      conds.push(
        descNullsLastCursor(
          'a.signed_at',
          'a.acquisition_key',
          cursorKeys[0] ?? '',
          cursorKeys[1] ?? ''
        )
      );
    }

    try {
      let query = db.selectFrom('pnrr.api_procurement_acquisitions as a');
      if (needsJoin) {
        query = query.innerJoin(
          'pnrr.api_procurement_announcements as an',
          'an.announcement_key',
          'a.announcement_key'
        );
      }
      const rows = await query
        .select([
          'a.acquisition_key',
          'a.announcement_key',
          'a.beneficiary_cui',
          'a.beneficiary_name',
          'a.procedure_type',
          sql<string | null>`a.signed_at::text`.as('signed_at'),
          sql<string | null>`a.reported_full_contract_value::text`.as('full_contract_value'),
          'a.currency',
          'a.award_criterion',
          'a.framework_agreement',
          'a.has_association_leader',
          'a.has_third_party_support',
          'a.has_subcontractor',
          sql<string | null>`a.retrieved_at::text`.as('retrieved_at'),
          sql<string>`(select count(*) from pnrr.api_procurement_participants ct where ct.acquisition_key = a.acquisition_key)`.as(
            'contractor_count'
          ),
        ])
        .where(composeWhere(conds))
        .orderBy(sql`a.signed_at desc nulls last`)
        .orderBy('a.acquisition_key', 'desc')
        .limit(limit + 1)
        .execute();

      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const items = pageRows.map((row) => mapAcquisition(row));
      let next: string | null = null;
      if (hasMore) {
        const last = pageRows[pageRows.length - 1];
        if (last !== undefined) {
          next = buildNextCursor({
            sort: 'signed_at',
            dir: 'desc',
            fhash,
            lastKeys: [last.signed_at ?? '', last.acquisition_key],
          });
        }
      }
      return ok({ items, next });
    } catch (error) {
      return err(databaseError('listAcquisitions failed', error));
    }
  };

  const getAcquisition = async (
    key: string
  ): Promise<Result<PnrrAcquisitionDetail | null, ApiError>> => {
    try {
      const acqRow = await db
        .selectFrom('pnrr.api_procurement_acquisitions as a')
        .select([
          'a.acquisition_key',
          'a.announcement_key',
          'a.beneficiary_cui',
          'a.beneficiary_name',
          'a.procedure_type',
          sql<string | null>`a.signed_at::text`.as('signed_at'),
          sql<string | null>`a.reported_full_contract_value::text`.as('full_contract_value'),
          'a.currency',
          'a.award_criterion',
          'a.framework_agreement',
          'a.has_association_leader',
          'a.has_third_party_support',
          'a.has_subcontractor',
          sql<string | null>`a.retrieved_at::text`.as('retrieved_at'),
          sql<string>`(select count(*) from pnrr.api_procurement_participants ct where ct.acquisition_key = a.acquisition_key)`.as(
            'contractor_count'
          ),
        ])
        .where('a.acquisition_key', '=', key)
        .limit(1)
        .executeTakeFirst();
      if (acqRow === undefined) return ok(null);
      const acquisition = mapAcquisition(acqRow, true);

      const [annRow, lotRows, contractorRows] = await Promise.all([
        acqRow.announcement_key !== null
          ? db
              .selectFrom('pnrr.api_procurement_announcements as an')
              .select(announcementColumns())
              .where('an.announcement_key', '=', acqRow.announcement_key)
              .limit(1)
              .executeTakeFirst()
          : Promise.resolve(undefined),
        acqRow.announcement_key !== null
          ? db
              .selectFrom('pnrr.api_procurement_lots as lo')
              .select(['lo.lot_key', 'lo.announcement_key', 'lo.lot_number', 'lo.description'])
              .where('lo.announcement_key', '=', acqRow.announcement_key)
              .orderBy('lo.lot_number', 'asc')
              .execute()
          : Promise.resolve([]),
        db
          .selectFrom('pnrr.api_procurement_participants as ct')
          .select(contractorColumns())
          .where('ct.acquisition_key', '=', key)
          .execute(),
      ]);

      return ok({
        acquisition,
        announcement: annRow !== undefined ? mapAnnouncement(annRow) : null,
        lots: lotRows.map(mapLot),
        contractors: contractorRows.map((row) => mapContractor(row)),
      });
    } catch (error) {
      return err(databaseError('getAcquisition failed', error));
    }
  };

  const listContractors = async (
    rawFilter: FilterInput,
    page: CursorPageRequest
  ): Promise<Result<CursorPage<PnrrContractor>, ApiError>> => {
    const normalized = normalizePnrrFilter(rawFilter);
    if (normalized.isErr()) return err(normalized.error);
    const f = normalized.value;
    const driving = requireDrivingPredicate(
      f,
      ['contractorCui', 'acquisitionKey', 'role'],
      'contractorCui / acquisitionKey / role'
    );
    if (driving.isErr()) return err(driving.error);

    const limit = clampFirst(page.first);
    const fhash = releaseBoundFhash(fhashFor(pnrrContractorsFilterSpec, f), page.releaseId);
    let cursorKeys: readonly string[] | undefined;
    if (page.after !== undefined) {
      const decoded = decodeCursor(page.after, { sort: 'contractor_key', dir: 'desc', fhash });
      if (decoded.isErr()) return err(decoded.error);
      cursorKeys = decoded.value.keys;
    }

    const kernel = kernelConditions(pnrrContractorsFilterSpec, f);
    if (kernel.isErr()) return err(kernel.error);
    const conds: RawBuilder<unknown>[] = [kernel.value];
    if (cursorKeys?.length === 1) {
      const cKey = cursorKeys[0] ?? '';
      if (cKey !== '') conds.push(sql`ct.contractor_key < ${cKey}`);
    }

    try {
      const rows = await db
        .selectFrom('pnrr.api_procurement_participants as ct')
        .select(contractorColumns())
        .where(composeWhere(conds))
        .orderBy('ct.contractor_key', 'desc')
        .limit(limit + 1)
        .execute();

      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const items = pageRows.map((row) => mapContractor(row));
      let next: string | null = null;
      if (hasMore) {
        const last = pageRows[pageRows.length - 1];
        if (last !== undefined) {
          next = buildNextCursor({
            sort: 'contractor_key',
            dir: 'desc',
            fhash,
            lastKeys: [last.contractor_key],
          });
        }
      }
      return ok({ items, next });
    } catch (error) {
      return err(databaseError('listContractors failed', error));
    }
  };

  /**
   * The purchases that name one firm, newest first. A purchase whose buyer is the firm itself is
   * left out, as it always was in the rankings. The other firms of a purchase are counted, never
   * named. The value is the whole contract's, as entered: it is listed and never added up.
   */
  const listFirmContracts = async (
    binding: ReadBinding,
    rawCui: string,
    page: CursorPageRequest
  ): Promise<Result<PnrrFirmContractPage, ApiError>> => {
    const cui = parseCuiLiteral(rawCui);
    if (cui === null || isWithheldOrganizationIdentifier(cui)) {
      return err(invalidInput('cui must be a fiscal code of at most 10 digits', 'cui'));
    }
    const limit = clampFirst(page.first);
    const scopedId = scopedIdOf(binding);
    // The project keys are of one release: a cursor does not outlive it.
    const fhash = releaseBoundFhash(
      filterHash(`firm:${cui}`),
      scopedId === null ? undefined : servedReleaseId(scopedId)
    );
    const cursor = { sort: 'signed_at', dir: 'desc' as const, fhash };
    let after: RawBuilder<unknown> = sql`true`;
    if (page.after !== undefined) {
      const decoded = decodeCursor(page.after, cursor);
      if (decoded.isErr()) return err(decoded.error);
      const [signedAt = '', key = ''] = decoded.value.keys;
      after = descNullsLastCursor('a.signed_at', 'ct.contractor_key', signedAt, key);
    }
    const ofFirm = sql`
      from pnrr.api_procurement_participants ct
      join pnrr.api_procurement_acquisitions a on a.acquisition_key = ct.acquisition_key
      where ct.contractor_cui = ${cui} and a.beneficiary_cui is distinct from ct.contractor_cui`;
    try {
      const [total, read] = await Promise.all([
        sql<{ total: string; acquisition_count: string; captured_at: string | null }>`
          select count(*)::text as total, count(distinct ct.acquisition_key)::text as acquisition_count,
            max(a.retrieved_at)::date::text as captured_at ${ofFirm}
        `.execute(db),
        sql<FirmContractRow>`
          select ct.contractor_key, ct.role, a.acquisition_key, a.signed_at::text as signed_at,
            a.procedure_type, a.beneficiary_cui, a.beneficiary_name,
            a.reported_full_contract_value::text as full_contract_value, a.currency,
            (select count(*) from pnrr.api_procurement_participants p
              where p.acquisition_key = a.acquisition_key
                and p.role in ('winning_bidder', 'foreign_winning_bidder', 'association_leader')
            )::text as winner_count,
            (select count(*) from pnrr.api_procurement_participants p
              where p.acquisition_key = a.acquisition_key
                and p.role in ('subcontractor', 'third_party_support')
            )::text as helper_count,
            (select an.project_name from pnrr.api_procurement_announcements an
              where an.announcement_key = a.announcement_key) as project_name
          ${ofFirm} and ${after}
          order by a.signed_at desc nulls last, ct.contractor_key desc
          limit ${limit + 1}
        `.execute(db),
      ]);
      const hasMore = read.rows.length > limit;
      const rows = hasMore ? read.rows.slice(0, limit) : read.rows;
      const projects = await projectsOfBuyers(
        scopedId,
        rows.map((row) => row.beneficiary_cui)
      );
      const last = rows[rows.length - 1];
      return ok({
        items: rows.map((row) =>
          mapFirmContract(row, projectKeyOf(row.beneficiary_cui, row.project_name, projects))
        ),
        next:
          hasMore && last !== undefined
            ? buildNextCursor({ ...cursor, lastKeys: [last.signed_at ?? '', last.contractor_key] })
            : null,
        totalCount: Number(total.rows[0]?.total ?? 0),
        distinctAcquisitionCount: Number(total.rows[0]?.acquisition_count ?? 0),
        capturedAt: total.rows[0]?.captured_at ?? null,
      });
    } catch (error) {
      return err(databaseError('listFirmContracts failed', error));
    }
  };

  /** The projects of some buyers in a scoped release; none for a legacy release, whose keys differ. */
  const projectsOfBuyers = async (
    scopedReleaseId: string | null,
    buyers: readonly (string | null)[]
  ): Promise<readonly BuyerProject[]> => {
    const codes = [...new Set(buyers.filter((code): code is string => code !== null))];
    if (scopedReleaseId === null || codes.length === 0) return [];
    const result = await sql<BuyerProject>`
      select p.beneficiary_cui as "beneficiaryCui", p.project_key_v1 as "projectKey",
        p.contract_title as "contractTitle"
      from pnrr.api_projects_v1 p
      where p.release_id = ${scopedReleaseId} and p.record_kind = 'project_progress'
        and p.project_key_v1 is not null and p.beneficiary_cui in (${sql.join(codes)})
    `.execute(db);
    return result.rows;
  };

  const rankContractors = async (
    rawFilter: FilterInput,
    by: PnrrContractorRankBy,
    limit: number
  ): Promise<Result<readonly PnrrContractorRankRow[], ApiError>> => {
    const normalized = normalizePnrrScopedFilter(rawFilter, pnrrContractorsFilterSpec);
    if (normalized.isErr()) return err(normalized.error);
    const f = normalized.value;
    const capped = Math.min(Math.max(Math.floor(limit), 1), 100);
    const kernel = kernelConditions(pnrrContractorsFilterSpec, f);
    if (kernel.isErr()) return err(kernel.error);
    // Keep the existing eligible rows. A missing buyer does not prove a self-relation.
    const conds = [
      kernel.value,
      sql`ct.contractor_cui is not null`,
      sql`ct.contractor_cui ~ '^[0-9]{1,10}$'`,
      sql`not exists (select 1 from pnrr.api_procurement_acquisitions a where a.acquisition_key = ct.acquisition_key and a.beneficiary_cui = ct.contractor_cui)`,
    ];
    const metric = by === 'acquisitions' ? 'acquisition_count' : 'relationship_count';

    try {
      // The per-firm counts, ties and deduplicated selection share one filtered snapshot.
      const rows = await db
        .with('firms', (qb) =>
          qb
            .selectFrom('pnrr.api_procurement_participants as ct')
            .select([
              'ct.contractor_cui',
              sql<string | null>`max(ct.contractor_name)`.as('contractor_name'),
              sql<string>`count(*)`.as('relationship_count'),
              sql<string>`count(distinct ct.acquisition_key)`.as('acquisition_count'),
              sql<string>`count(*) filter (where ct.role not in ('winning_bidder', 'foreign_winning_bidder', 'subcontractor', 'association_leader', 'third_party_support'))`.as(
                'unknown_count'
              ),
              sql<string[]>`array_agg(distinct ct.role)`.as('roles'),
            ])
            .where(composeWhere(conds))
            // ROLLUP produces one extra row for the union. Every eligible firm has a CUI.
            .groupBy(sql`rollup(ct.contractor_cui)`)
        )
        .selectFrom('firms')
        .where('contractor_cui', 'is not', null)
        .selectAll()
        .select([
          sql<string>`count(*) over ()`.as('contractor_count'),
          sql<string>`count(*) over (partition by ${sql.ref(metric)})`.as('tied_count'),
          sql<string>`(select acquisition_count from firms where contractor_cui is null)`.as(
            'selected_count'
          ),
        ])
        .orderBy(metric, 'desc')
        .orderBy('contractor_cui', 'asc')
        .limit(capped)
        .execute();

      return ok(
        rows.map((r) => ({
          contractorCui: r.contractor_cui,
          contractorName: r.contractor_name,
          awardCount: Number(r.relationship_count),
          distinctAcquisitionCount: Number(r.acquisition_count),
          tiedContractorCount: Number(r.tied_count),
          selection: {
            contractorCount: Number(r.contractor_count),
            distinctAcquisitionCount: Number(r.selected_count),
          },
          participantRelationCount: Number(r.relationship_count),
          unknownRelationshipCount: Number(r.unknown_count),
          totalValue: null,
          valueAggregationState: 'unavailable',
          valueReason: PROCUREMENT_VALUE_REASON,
          roles: normalizeRoles(r.roles),
        }))
      );
    } catch (error) {
      return err(databaseError('rankContractors failed', error));
    }
  };

  const contractorsForAcquisitions = async (
    keys: readonly string[]
  ): Promise<Result<ReadonlyMap<string, readonly PnrrContractor[]>, ApiError>> => {
    if (keys.length === 0) return ok(new Map());
    try {
      const rows = await db
        .selectFrom('pnrr.api_procurement_participants as ct')
        .select(contractorColumns())
        .where('ct.acquisition_key', 'in', [...new Set(keys)])
        .execute();
      const map = new Map<string, PnrrContractor[]>();
      for (const r of rows) {
        const k = r.acquisition_key;
        if (k === null) continue;
        const list = map.get(k) ?? [];
        list.push(mapContractor(r));
        map.set(k, list);
      }
      return ok(map);
    } catch (error) {
      return err(databaseError('contractorsForAcquisitions failed', error));
    }
  };

  // ── taxonomy / dimensions ─────────────────────────────────────────────────────

  const listComponents = async (): Promise<Result<readonly PnrrComponent[], ApiError>> => {
    try {
      const rows = await db
        .selectFrom('pnrr.components as cp')
        .select(['cp.component_code', 'cp.component_name', 'cp.pillar'])
        .orderBy(sql`length(cp.component_code)`)
        .orderBy('cp.component_code', 'asc')
        .execute();
      return ok(rows.map(mapComponent));
    } catch (error) {
      return err(databaseError('listComponents failed', error));
    }
  };

  const listMeasures = async (
    f: FilterInput
  ): Promise<Result<readonly PnrrMeasure[], ApiError>> => {
    const kernel = kernelConditions(pnrrMeasuresFilterSpec, f);
    if (kernel.isErr()) return err(kernel.error);
    try {
      const rows = await db
        .selectFrom('pnrr.measures as m')
        .select([
          'm.fenix_reference',
          'm.component_code',
          'm.measure_type',
          'm.measure_number',
          'm.measure_name',
        ])
        .where(kernel.value)
        .orderBy('m.fenix_reference', 'asc')
        .execute();
      return ok(rows.map(mapMeasure));
    } catch (error) {
      return err(databaseError('listMeasures failed', error));
    }
  };

  /** Taxonomy dimensions are shared; a scoped release resolves counties from its own rows and withholds organizations. */
  const resolveDimension = async (
    binding: ReadBinding,
    dim: PnrrResolveDim,
    q: string,
    limit: number
  ): Promise<Result<readonly PnrrResolveHit[], ApiError>> => {
    const capped = Math.min(Math.max(Math.floor(limit), 1), 50);
    const pattern = `%${q.replace(/[\\%_]/gu, (m) => `\\${m}`)}%`;
    const scopedReleaseId = scopedIdOf(binding);
    if (scopedReleaseId !== null && (dim === 'entity' || dim === 'contractor')) {
      return err(withheldForMipeRelease(`${dim} resolution`));
    }
    try {
      if (dim === 'county') {
        // C-locale ILIKE cannot pair ș and Ș. Retain the literal search for blank or
        // overlong input instead of broadening it to an empty or truncated pattern.
        const term = foldDiacritics(q);
        const folded =
          term.length > 0 && term.length <= FOLDED_PATTERN_MAX ? foldedPattern(term) : null;
        const matches =
          folded === null
            ? sql`p.county_name ilike ${pattern} escape '\\'`
            : sql`p.county_name ~ ${folded}`;
        const source =
          scopedReleaseId === null
            ? sql`pnrr.api_payments p where true`
            : progressRows(scopedReleaseId);
        // Keep legitimate substrings, but put Mureș before Maramureș even at limit 1.
        const exactFirst =
          folded === null ? sql`` : sql`bool_or(p.county_name ~ ${'^' + folded + '$'}) desc,`;
        const scoped = await sql<{ value: string; label: string | null }>`
          with county_labels as materialized (
            select distinct p.county_siruta, p.county_name
            from ${source}
              and p.county_siruta is not null
          )
          select p.county_siruta as value, max(p.county_name) as label
          from county_labels p
          where ${matches}
          group by p.county_siruta
          order by ${exactFirst} p.county_siruta
          limit ${capped}
        `.execute(db);
        return ok(
          scoped.rows.map((r) => ({ dim, value: r.value, label: r.label ?? r.value, score: null }))
        );
      }
      switch (dim) {
        case 'entity':
        case 'contractor': {
          const rows =
            dim === 'entity'
              ? await db
                  .selectFrom('pnrr.entities as e')
                  .select(['e.cui as value', 'e.resolved_name as label'])
                  .where(sql<boolean>`e.cui ~ '^[0-9]{1,10}$'`)
                  .where(sql<boolean>`e.resolved_name ilike ${pattern} escape '\\'`)
                  .limit(capped)
                  .execute()
              : await db
                  .selectFrom('pnrr.api_procurement_participants as ct')
                  .select([
                    'ct.contractor_cui as value',
                    sql<string | null>`max(ct.contractor_name)`.as('label'),
                  ])
                  .where('ct.contractor_cui', 'is not', null)
                  .where(sql<boolean>`ct.contractor_cui ~ '^[0-9]{1,10}$'`)
                  .where(sql<boolean>`ct.contractor_name ilike ${pattern} escape '\\'`)
                  .groupBy('ct.contractor_cui')
                  .limit(capped)
                  .execute();
          return ok(
            rows
              .filter((r): r is { value: string; label: string | null } => r.value !== null)
              .map((r) => ({ dim, value: r.value, label: r.label ?? r.value, score: null }))
          );
        }
        case 'component': {
          const rows = await db
            .selectFrom('pnrr.components as cp')
            .select(['cp.component_code as value', 'cp.component_name as label'])
            .where(
              sql<boolean>`cp.component_code ilike ${pattern} escape '\\' or cp.component_name ilike ${pattern} escape '\\'`
            )
            .limit(capped)
            .execute();
          return ok(
            rows.map((r) => ({ dim, value: r.value, label: r.label ?? r.value, score: null }))
          );
        }
        case 'measure': {
          const rows = await db
            .selectFrom('pnrr.measures as m')
            .select(['m.fenix_reference as value', 'm.measure_name as label'])
            .where(
              sql<boolean>`m.fenix_reference ilike ${pattern} escape '\\' or m.measure_name ilike ${pattern} escape '\\'`
            )
            .limit(capped)
            .execute();
          return ok(
            rows.map((r) => ({ dim, value: r.value, label: r.label ?? r.value, score: null }))
          );
        }
        default:
          return err(invalidInput(`unknown resolve dimension '${String(dim)}'`, 'dim'));
      }
    } catch (error) {
      return err(databaseError('resolveDimension failed', error));
    }
  };

  // Every fact read goes through `readBound`. Surfaces a MIPE-only release
  // does not contain are legacy-only: explicitly withheld for it, not mixed in.
  const pageRelease = (_f: FilterInput, page: CursorPageRequest): string | undefined =>
    page.releaseId;
  const sourceRelease = (page: CursorPageRequest, releaseId?: string): string | undefined =>
    page.releaseId ?? releaseId;

  return {
    listEntities: legacyOnly('organization data', listEntities, pageRelease),
    getEntity: legacyOnly('organization data', getEntity),
    getEntityProfile: legacyOnly('organization data', getEntityProfile),
    listPayments: legacyOnly('ORDS payment data', listPayments, pageRelease),
    aggregatePayments: legacyOnly('ORDS payment data', aggregatePayments),
    listCommitments: legacyOnly('ORDS commitment data', listCommitments, pageRelease),
    getCommitment: legacyOnly('ORDS commitment data', getCommitment),
    getCommitmentProgress: legacyOnly('ORDS commitment data', getCommitmentProgress),
    listProjects: (f, page, releaseId) =>
      readBound(page.releaseId ?? releaseId, (b) => listProjects(b, f, page, releaseId)),
    getProject: (key) => readBound(undefined, (b) => getProject(b, key)),
    getProjectHistory: (key) => readBound(undefined, (b) => getProjectHistory(b, key)),
    getProjectFacets: (f) => readBound(undefined, (b) => getProjectFacets(b, f)),
    listProgramIndicators: () => readBound(undefined, listProgramIndicators),
    listFundingCalls: legacyOnly('source records', listFundingCalls, sourceRelease),
    listFundingApplicationListings: legacyOnly(
      'source records',
      listFundingApplicationListings,
      sourceRelease
    ),
    listProgramRevisions: legacyOnly('source records', listProgramRevisions, sourceRelease),
    listCatalogResources: legacyOnly('source records', listCatalogResources, sourceRelease),
    listDocumentReferences: legacyOnly('source records', listDocumentReferences, sourceRelease),
    getCurrentRelease,
    getCapabilities,
    getOverview: (scope) => readBound(undefined, (b) => getOverview(b, scope)),
    // The assertion is checked inside, so a mismatch is reported, not read.
    getDashboardSnapshot: (assertReleaseId) =>
      readBound(undefined, (b) => getDashboardSnapshot(b, assertReleaseId)),
    getPlaceProfile: (countySiruta, scope) =>
      readBound(undefined, (b) => getPlaceProfile(b, countySiruta, scope)),
    listPlaces: (scope) => readBound(undefined, (b) => listPlaces(b, scope)),
    getVerification: (scope) =>
      readBound<PnrrVerificationSummary>(undefined, (b) =>
        b.kind === 'mipe'
          ? Promise.resolve(err(withheldForMipeRelease('verification signal set')))
          : getVerification(b, scope)
      ),
    listAcquisitions: legacyOnly('procurement data', listAcquisitions, pageRelease),
    getAcquisition: legacyOnly('procurement data', getAcquisition),
    listContractors: legacyOnly('procurement data', listContractors, pageRelease),
    rankContractors: legacyOnly('procurement data', rankContractors),
    // Listed for a MIPE release too: the purchases are a capture of their own, with their date.
    listFirmContracts: (cui, page) => readBound(undefined, (b) => listFirmContracts(b, cui, page)),
    contractorsForAcquisitions: legacyOnly('procurement data', contractorsForAcquisitions),
    listComponents,
    listMeasures,
    resolveDimension: (dim, q, limit) =>
      readBound(undefined, (b) => resolveDimension(b, dim, q, limit)),
  };
};

// ── shared select column lists + small helpers ────────────────────────────────

const snapshotColumns = () =>
  [
    's.snapshot_id',
    's.source_record_id',
    sql<string>`s.snapshot_date::text`.as('snapshot_date'),
    's.beneficiary_cui',
    's.contract_number',
    's.commitment_key',
    's.link_confidence',
    sql<string | null>`s.financial_progress::text`.as('financial_progress'),
    sql<string | null>`s.physical_progress::text`.as('physical_progress'),
    's.stage',
    sql<string | null>`s.received_eur::text`.as('received_eur'),
    sql<string | null>`s.paid_eur::text`.as('paid_eur'),
    sql<string | null>`s.allocated_eur::text`.as('allocated_eur'),
  ] as const;

const announcementColumns = () =>
  [
    'an.announcement_key',
    'an.platform_project_id',
    'an.applicant_cui',
    'an.applicant_name',
    'an.project_name',
    'an.call_name',
    'an.component_code',
    sql<string | null>`an.budget_value::text`.as('budget_value'),
    'an.status',
    'an.county_siruta',
  ] as const;

const contractorColumns = () =>
  [
    'ct.contractor_key',
    'ct.acquisition_key',
    'ct.role',
    'ct.contractor_cui',
    'ct.contractor_name',
    'ct.contractor_country',
    sql<string | null>`null::text`.as('contract_value'),
    sql<string | null>`null::text`.as('currency'),
    'ct.confidence',
    'ct.validation_status',
  ] as const;

const notFoundCommitment = (key: string): ApiError =>
  invalidInput(`commitment '${key}' not found`, 'commitmentKey');

/** Keep only the known contractor-role values (defensive against future roles). */
const normalizeRoles = (
  roles: readonly string[]
): readonly import('../../core/types.js').PnrrContractorRole[] => {
  const known = new Set([
    'winning_bidder',
    'foreign_winning_bidder',
    'subcontractor',
    'association_leader',
    'third_party_support',
    'unknown',
  ]);
  return [
    ...new Set(
      roles.map((role) =>
        known.has(role)
          ? (role as import('../../core/types.js').PnrrContractorRole)
          : ('unknown' as const)
      )
    ),
  ];
};

/** Resolve component/county group keys to friendly labels (small, cached per call). */
const resolveAggLabels = async (
  db: Db,
  by: PnrrPaymentGroupBy,
  keys: readonly (string | null)[]
): Promise<ReadonlyMap<string, string>> => {
  const present = [...new Set(keys.filter((k): k is string => k !== null))];
  if (present.length === 0 || by === 'year' || by === 'measure') return new Map();
  if (by === 'component') {
    const rows = await db
      .selectFrom('pnrr.components as cp')
      .select(['cp.component_code', 'cp.component_name'])
      .where('cp.component_code', 'in', present)
      .execute();
    return new Map(
      rows
        .filter(
          (r): r is { component_code: string; component_name: string } => r.component_name !== null
        )
        .map((r) => [r.component_code, r.component_name])
    );
  }
  // county: siruta → county_name (from payments, deduped)
  const rows = await db
    .selectFrom('pnrr.api_payments as p')
    .select(['p.county_siruta', sql<string | null>`max(p.county_name)`.as('county_name')])
    .where('p.county_siruta', 'in', present)
    .groupBy('p.county_siruta')
    .execute();
  return new Map(
    rows
      .filter(
        (r): r is { county_siruta: string; county_name: string } =>
          r.county_siruta !== null && r.county_name !== null
      )
      .map((r) => [r.county_siruta, r.county_name])
  );
};
