/**
 * Budget module — repository ports (plan §3). Two repos:
 *  - `BudgetRepo`        — facts (fact path), summaries/rankings/timeseries (MV
 *                          path), aggregates, reports, dimensions, official,
 *                          contributor support, freshness.
 *  - `BudgetDiscoveryRepo` — name→value resolution (plan §7.4/§7.5).
 *
 * Every method returns `Result<T, ApiError>` (neverthrow). Repos receive the typed
 * Kysely `ProdDatabase` instance and touch ONLY `budget.*` + the kernel `core.*`
 * (read). No writes. Each fact method enforces the §0.3 pruning gate; each MV
 * method follows §0.4 (no `account_category` predicate on MV reads).
 */

import type { ExpenseBenchmarkReader } from './benchmark.js';
import type { AccountCategory, ExecutionReportType } from './constants.js';
import type {
  AggregatedBudgetRow,
  AggregateTimeseriesQuery,
  BudgetAsOf,
  BudgetClassification,
  BudgetCommitmentFactQuery,
  BudgetEntitySummary,
  BudgetFactQuery,
  BudgetFundingSource,
  BudgetProfileSlice,
  BudgetReport,
  BudgetResolveDim,
  BudgetSector,
  BudgetSeriesPoint,
  BudgetVsExecutionRow,
  ClassificationAggregateQuery,
  ComparisonAxis,
  ComparisonGroup,
  CommitmentEntitySummary,
  CommitmentLineItem,
  CommitmentRankingQuery,
  CommitmentSummaryQuery,
  CommitmentTimeseriesQuery,
  CountyHeatmapPoint,
  EntityRankingQuery,
  EntityRankingPageQuery,
  ExecutionLineItem,
  GatedOffsetPage,
  HeatmapQuery,
  RankedCommitmentEntity,
  RankedEntity,
  RankedEntityPage,
  ResolveMatch,
  SummaryQuery,
  TimeseriesQuery,
  UatHeatmapPoint,
} from './types.js';
import type { ApiError, CursorPage, FilterInput, SourcePresence } from '@/modules/shared/index.js';
import type { Result } from 'neverthrow';

export interface BudgetRepo extends ExpenseBenchmarkReader {
  // ── line-item facts (fact path; §0.3 pruning triple MANDATORY) ──
  listExecutionLineItems(
    q: BudgetFactQuery
  ): Promise<Result<CursorPage<ExecutionLineItem>, ApiError>>;
  getExecutionLineItem(q: {
    year: number;
    reportType: ExecutionReportType;
    accountCategory: AccountCategory;
    id: string;
  }): Promise<Result<ExecutionLineItem | null, ApiError>>;
  listCommitmentLineItems(
    q: BudgetCommitmentFactQuery
  ): Promise<Result<CursorPage<CommitmentLineItem>, ApiError>>;

  // ── entity/period summaries (MV path; index-only, §0.4) ──
  getEntitySummary(
    cui: string,
    q: SummaryQuery
  ): Promise<Result<readonly BudgetEntitySummary[], ApiError>>;
  getCommitmentSummary(
    cui: string,
    q: CommitmentSummaryQuery
  ): Promise<Result<readonly CommitmentEntitySummary[], ApiError>>;
  executionTimeseries(q: TimeseriesQuery): Promise<Result<readonly BudgetSeriesPoint[], ApiError>>;
  aggregateTimeseries(
    q: AggregateTimeseriesQuery
  ): Promise<Result<readonly BudgetSeriesPoint[], ApiError>>;
  commitmentTimeseries(
    q: CommitmentTimeseriesQuery
  ): Promise<Result<readonly BudgetSeriesPoint[], ApiError>>;

  // ── rankings (MV path + normalization factors, §3.4; bounded top-N) ──
  rankEntities(q: EntityRankingQuery): Promise<Result<readonly RankedEntity[], ApiError>>;
  rankEntitiesPage(q: EntityRankingPageQuery): Promise<Result<RankedEntityPage, ApiError>>;
  rankCommitmentEntities(
    q: CommitmentRankingQuery
  ): Promise<Result<readonly RankedCommitmentEntity[], ApiError>>;

  // ── classification aggregate (fact path; ONE pruned leaf) ──
  aggregateByClassification(
    q: ClassificationAggregateQuery
  ): Promise<Result<readonly AggregatedBudgetRow[], ApiError>>;

  /** Full, bounded classifications from the same read-only snapshot. */
  readClassificationPair(
    from: FilterInput,
    to: FilterInput,
    axis: ComparisonAxis
  ): Promise<
    Result<{ from: readonly ComparisonGroup[]; to: readonly ComparisonGroup[] }, ApiError>
  >;

  // ── geo heatmaps (MV → UAT/county rollup, §3.4) ──
  uatHeatmap(q: HeatmapQuery): Promise<Result<readonly UatHeatmapPoint[], ApiError>>;
  countyHeatmap(q: HeatmapQuery): Promise<Result<readonly CountyHeatmapPoint[], ApiError>>;

  // ── reports (metadata; bounded by entity/year/report_type indexes) ──
  listReports(q: {
    filter: FilterInput;
    page: number;
    pageSize: number;
  }): Promise<Result<GatedOffsetPage<BudgetReport>, ApiError>>;
  getReport(reportId: string): Promise<Result<BudgetReport | null, ApiError>>;

  // ── dimensions (small reference tables; functional/economic are capability-gated:
  //    the classification catalogs are empty in prod — names live on the facts) ──
  listFunctionalClassifications(q: {
    search?: string;
    codes?: readonly string[];
    limit: number;
  }): Promise<Result<GatedOffsetPage<BudgetClassification>, ApiError>>;
  listEconomicClassifications(q: {
    search?: string;
    codes?: readonly string[];
    limit: number;
  }): Promise<Result<GatedOffsetPage<BudgetClassification>, ApiError>>;
  listBudgetSectors(q: {
    search?: string;
    ids?: readonly number[];
  }): Promise<Result<readonly BudgetSector[], ApiError>>;
  listFundingSources(q: {
    search?: string;
    ids?: readonly number[];
  }): Promise<Result<readonly BudgetFundingSource[], ApiError>>;

  // ── budget-official (un-partitioned; capability-gated on row presence) ──
  budgetVsExecution(q: {
    budgetYear?: number;
    page: number;
    pageSize: number;
  }): Promise<Result<GatedOffsetPage<BudgetVsExecutionRow>, ApiError>>;

  // ── contributor support (§4.1) ──
  presenceFor(cui: string): Promise<Result<SourcePresence | null, ApiError>>;
  profileSlice(cui: string): Promise<Result<BudgetProfileSlice | null, ApiError>>;

  // ── freshness ──
  asOf(): Promise<Result<BudgetAsOf, ApiError>>;
}

/**
 * Resolve institution names or CUIs, territory names and classification labels
 * or prefixes. Classification matches come from the catalogs, without a fact scan.
 */
export interface BudgetDiscoveryRepo {
  resolve(
    dim: BudgetResolveDim,
    q: string,
    limit: number
  ): Promise<Result<readonly ResolveMatch[], ApiError>>;
}
