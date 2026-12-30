/** Native grouped fact aggregation. Money, coverage, ordering and paging stay in SQL. */
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  andConditions,
  databaseError,
  serviceUnavailable,
  timeoutError,
  organizationIdentifierIsServable,
  organizationRowIsPublic,
  type ApiError,
  type ProdDatabase,
} from '@/modules/shared/index.js';

import { makeFundingSourceMap, type FundingSourceMapLoader } from './funding-source-map.js';
import { legacyAggregateConditions, legacyJoinNeeds } from './legacy-analytics-repo.js';
import { budgetEntityNameSql } from './legacy-entity-predicates.js';
import { servableQueries } from './servable-entities.js';
import { EXECUTION_AMOUNT_COLUMN } from '../../core/constants.js';
import { legacyDecimal } from '../../core/legacy-analytics/decimal.js';

import type {
  GroupedAnalyticsRepo,
  GroupedQuery,
  GroupedPage,
  GroupedEntity,
  GroupedClassification,
} from '../../core/legacy-analytics/grouped-types.js';

type Db = Kysely<ProdDatabase>;
type Grouping = 'entity' | 'classification';

/** A resolved population basis must produce at most one row per territory/year.
 * Compatibility broadcasts its snapshot; native composition supplies admitted annual cells.
 */
export type TerritoryPopulationRelation = (years: readonly number[]) => RawBuilder<unknown>;
export const snapshotTerritoryPopulationSql: TerritoryPopulationRelation = (years) => sql`
  select t.id as territory_id, y.year, t.population
  from core.territories t
  cross join (values ${sql.join(years.map((year) => sql`(${year}::int)`))}) y(year)
`;

interface DbRow {
  entity_cui: string | null;
  entity_name: string | null;
  entity_type: string | null;
  uat_id: string | null;
  county_code: string | null;
  county_name: string | null;
  population: number | null;
  executive: boolean | null;
  total_amount: string | null;
  per_capita_amount: string | null;
  amount: string | null;
  functional_code: string | null;
  functional_name: string | null;
  economic_code: string | null;
  economic_name: string | null;
  count: string | null;
  total_count: string;
  missing_coverage: boolean;
}

/** A row the SQL contract promised complete came back with a NULL: a mapping defect, not a DB failure (review B/F19). */
class IncompleteGroupedRow extends Error {
  constructor(column: string) {
    super(`${column} is null`);
    this.name = 'IncompleteGroupedRow';
  }
}

const requiredText = (value: string | null, column: string): string => {
  if (value === null) throw new IncompleteGroupedRow(column);
  return value;
};

const SORT_COLUMNS = {
  AMOUNT: 'amount',
  TOTAL_AMOUNT: 'total_amount',
  PER_CAPITA_AMOUNT: 'per_capita_amount',
  ENTITY_NAME: 'entity_name',
  ENTITY_TYPE: 'entity_type',
  POPULATION: 'population',
  COUNTY_NAME: 'county_name',
  COUNTY_CODE: 'county_code',
} as const;

/** Exported for real-PostgreSQL EXPLAIN and independent numeric parity tests. */
interface PopulationAnchorRow {
  readonly territory_id: string;
}
interface NativePopulationQuery {
  readonly referenceYear: number;
  readonly discovery?: 'all';
  readonly pageEntityCuis?: readonly string[];
}
const emptyPopulationSql: TerritoryPopulationRelation = () => sql`
  select null::bigint as territory_id, null::int as year, null::numeric as population where false
`;

const buildGroupedAnalyticsSql = <T>(
  grouping: Grouping,
  query: GroupedQuery,
  toStoredFundingId: (id: number) => number | undefined,
  populationRelation: TerritoryPopulationRelation = snapshotTerritoryPopulationSql,
  native?: NativePopulationQuery
): RawBuilder<T> => {
  const q = query.filter;
  // Native population bounds select the latest-year metadata, never static fact anchors.
  const withoutPopulationBounds = { ...q };
  delete withoutPopulationBounds.minPopulation;
  delete withoutPopulationBounds.maxPopulation;
  const entity = grouping === 'entity';
  const conditions = legacyAggregateConditions(
    native === undefined ? q : withoutPopulationBounds,
    toStoredFundingId
  );
  if (native?.pageEntityCuis !== undefined)
    conditions.push(sql`eli.entity_cui = any(${native.pageEntityCuis}::text[])`);
  if (entity)
    conditions.push(
      organizationIdentifierIsServable('eli.entity_cui'),
      sql`(o.org_id is null or ${organizationRowIsPublic('o.privacy_class')})`
    );
  const joins = legacyJoinNeeds(q);
  // Geographic denominators are admitted independently of institution metadata.
  // Entity grouping always needs its own registry/anchor coverage.
  const requireRegistry = entity || query.requireRegistryCoverage !== false;
  const joinEntity = entity || joins.entity || (query.requirePopulation && requireRegistry);
  const joinTerritory = entity || joins.territory;
  const joinOrganization = entity || q.search !== undefined;
  // Discovery only needs eligible anchors; avoid computing every entity's amounts/names twice.
  // Measured against the grouped query on all 3,228 anchors (2026-09-08), exact set parity.
  if (entity && native?.discovery === 'all')
    return sql<T>`
    select distinct t.id as territory_id
    from budget.execution_line_items eli
    left join core.public_entities e on e.cui = eli.entity_cui
    left join core.organizations o on o.cui = eli.entity_cui
    left join core.territories t on t.id = e.territory_id
    where ${andConditions(conditions)}
      and e.is_territorial_executive = true and t.id is not null
  `;
  const years = [...query.moneyMultipliers.keys()];
  const factorValues = [...query.moneyMultipliers].map(
    ([year, multiplier]) => sql`(
    ${year}::int, ${multiplier.toFixed()}::numeric,
    ${query.scopePopulations?.get(year)?.toString() ?? null}::numeric
  )`
  );
  const functional = entity ? sql`null::text` : sql`eli.functional_code`;
  const economic = entity ? sql`null::text` : sql`eli.economic_code`;
  const bounds: RawBuilder<unknown>[] = [];
  if (q.aggregateMinAmount !== undefined)
    bounds.push(sql`amount >= ${q.aggregateMinAmount}::numeric`);
  if (q.aggregateMaxAmount !== undefined)
    bounds.push(sql`amount <= ${q.aggregateMaxAmount}::numeric`);
  if (entity && query.mode === 'per_capita') bounds.push(sql`executive = true`);
  if (native !== undefined) {
    if (q.minPopulation !== undefined) bounds.push(sql`population >= ${q.minPopulation}`);
    if (q.maxPopulation !== undefined) bounds.push(sql`population <= ${q.maxPopulation}`);
  }
  const primary = query.mode === 'per_capita' ? sql`per_capita_amount` : sql`total_amount`;
  const sortColumn = entity ? SORT_COLUMNS[query.sort.by] : 'amount';
  const direction = entity && query.sort.order === 'ASC' ? sql`asc` : sql`desc`;
  const order = (alias: string) => sql`${sql.ref(`${alias}.${sortColumn}`)} ${direction} nulls last,
    ${entity ? sql`${sql.ref(`${alias}.entity_cui`)} asc` : sql`${sql.ref(`${alias}.functional_code`)} asc, ${sql.ref(`${alias}.economic_code`)} asc nulls last`}`;
  const entityFields = sql`
    entity_cui, max(entity_name) as entity_name, max(entity_type) as entity_type,
    max(uat_id)::text as uat_id, max(county_code) as county_code, max(county_name) as county_name,
    ${
      native === undefined
        ? sql`case when bool_and(population > 0) and count(population) = count(*)
          and min(population) = max(population) then max(population) else null end`
        : sql`max(reference_population)::int`
    } as population,
    bool_or(executive) as executive,
    null::text as functional_code, null::text as functional_name,
    null::text as economic_code, null::text as economic_name`;
  const classificationFields = sql`
    null::text as entity_cui, null::text as entity_name, null::text as entity_type,
    null::text as uat_id, null::text as county_code, null::text as county_name,
    null::int as population, null::boolean as executive,
    functional_code, max(functional_name) as functional_name,
    economic_code, max(economic_name) as economic_name`;
  const divisor = entity ? sql`population` : sql`scope_population`;
  return sql<T>`
    with factors(year, multiplier, scope_population) as (values ${sql.join(factorValues)}),
    populations as (${populationRelation(years)}),
    ${
      native === undefined
        ? sql``
        : sql`
    population_status as (
      select territory_id,
        count(*) filter (where population > 0) = ${query.mode === 'percent_gdp' ? 1 : years.length} as complete,
        max(population) filter (where year = ${native.referenceYear}) as reference_population
      from populations group by territory_id
    ),`
    }
    year_groups as materialized (
      select ${entity ? sql`eli.entity_cui` : sql`null::text`} as entity_cui, eli.reporting_year, ${functional} as functional_code,
        ${economic} as economic_code,
        max(eli.functional_name) as functional_name, max(eli.economic_name) as economic_name,
        ${
          entity
            ? sql`
          max(${budgetEntityNameSql(sql`eli.entity_cui`)}) as entity_name,
          max(e.entity_type) as entity_type, max(t.id) as uat_id,
          max(t.county_code) as county_code, max(t.county_name) as county_name,
          case when bool_or(e.is_territorial_executive) then max(p.population) else null end as population,
        `
            : sql`null::text as entity_name, null::text as entity_type, null::int as uat_id,
          null::text as county_code, null::text as county_name, null::int as population,`
        }
        ${
          native === undefined
            ? sql``
            : sql`
          max(ps.reference_population) filter (where e.is_territorial_executive) as reference_population,
          bool_and(coalesce(ps.complete, false)) as population_complete,`
        }
        ${joinEntity ? sql`bool_and(e.cui is not null and e.is_territorial_executive is not null)` : sql`true`} as registry_known,
        ${joinEntity ? sql`bool_or(e.is_territorial_executive)` : sql`false`} as executive,
        sum(${sql.ref(`eli.${EXECUTION_AMOUNT_COLUMN[q.frequency]}`)}) as nominal_amount,
        count(*) as count
      from budget.execution_line_items eli
      ${joinEntity ? sql`left join core.public_entities e on e.cui = eli.entity_cui` : sql``}
      ${joinOrganization ? sql`left join core.organizations o on o.cui = eli.entity_cui` : sql``}
      ${joinTerritory ? sql`left join core.territories t on t.id = e.territory_id` : sql``}
      ${entity ? sql`left join populations p on p.territory_id = e.territory_id and p.year = eli.reporting_year` : sql``}
      ${native === undefined ? sql`` : sql`left join population_status ps on ps.territory_id = e.territory_id`}
      where ${andConditions(conditions)}
      group by eli.reporting_year${entity ? sql`, eli.entity_cui` : sql`, eli.functional_code, eli.economic_code`}
    ), valued as (
      select g.*, f.multiplier, f.scope_population
      from year_groups g left join factors f on f.year = g.reporting_year
    ), coverage as (
      select coalesce(bool_or(multiplier is null), false)
        or (${query.requirePopulation} and coalesce(bool_or(
          (${requireRegistry} and (not registry_known or executive is null))
          ${entity ? sql`or (executive and (population is null or population <= 0 ${native === undefined ? sql`` : sql`or not population_complete`}))` : sql`or scope_population is null or scope_population <= 0`}
        ), false)) as missing_coverage
      from valued
    ), grouped as (
      select ${entity ? entityFields : classificationFields},
        sum(nominal_amount * multiplier) as total_amount,
        case when ${query.mode !== 'percent_gdp'} and count(${divisor}) = count(*) and min(${divisor}) > 0
          ${native === undefined ? sql`` : sql`and bool_and(population_complete)`}
          then sum(nominal_amount * multiplier / nullif(${divisor}, 0)) else null end as per_capita_amount,
        sum(count) as count
      from valued
      group by ${entity ? sql`entity_cui` : sql`functional_code, economic_code`}
    ), selected as (
      select *, ${primary} as amount from grouped
    ), final as (
      select * from selected where ${andConditions(bounds)}
    ), totals as (
      select count(*)::text as total_count from final
    ), page as (
      select * from final f order by ${order('f')} limit ${query.limit} offset ${query.offset}
    )
    select p.*, totals.total_count, coverage.missing_coverage
    from totals cross join coverage left join page p on true
    order by ${order('p')}
  `;
};

/** The public SQL seam retains its compatibility defaults for existing callers/tests. */
export const groupedAnalyticsSql = (
  grouping: Grouping,
  query: GroupedQuery,
  funding: (id: number) => number | undefined,
  populationRelation?: TerritoryPopulationRelation
): RawBuilder<DbRow> =>
  buildGroupedAnalyticsSql<DbRow>(grouping, query, funding, populationRelation);

export const makeGroupedAnalyticsRepo = (
  db: Db,
  options: {
    readonly fundingSourceMap?: FundingSourceMapLoader;
    readonly populationRelation?: TerritoryPopulationRelation;
    /** Native entity-only adapter, called once inside the owning read snapshot. */
    readonly annualPopulationRelation?: (selection: {
      readonly territoryIds: readonly number[];
      readonly years: readonly number[];
    }) => Promise<Result<RawBuilder<unknown>, ApiError>>;
  } = {}
): GroupedAnalyticsRepo => {
  const fundingMap = options.fundingSourceMap ?? makeFundingSourceMap(db);
  const run = async <T>(
    grouping: Grouping,
    asked: GroupedQuery,
    map: (row: DbRow) => T
  ): Promise<Result<GroupedPage<T>, ApiError>> => {
    if (asked.moneyMultipliers.size === 0)
      return ok({
        nodes: [],
        pageInfo: { totalCount: 0, hasNextPage: false, hasPreviousPage: asked.offset > 0 },
      });
    try {
      const needsMap =
        asked.filter.fundingSourceIds !== undefined ||
        asked.filter.exclude?.fundingSourceIds !== undefined;
      const funding = needsMap
        ? (await fundingMap.load()).toStoredId
        : (): number | undefined => undefined;
      const read = async (trx: Db): Promise<Result<readonly DbRow[], ApiError>> => {
        await sql`set local statement_timeout = 30000`.execute(trx);
        const [filter = asked.filter] = await servableQueries(trx, [asked.filter]);
        const query = { ...asked, filter };
        let relation = options.populationRelation;
        let native: NativePopulationQuery | undefined;
        if (grouping === 'entity' && options.annualPopulationRelation !== undefined) {
          const years = [...query.moneyMultipliers.keys()].sort((a, b) => a - b);
          const referenceYear = years.at(-1);
          if (referenceYear === undefined) return ok([]);
          native = { referenceYear };
          const all =
            query.requirePopulation ||
            query.sort.by === 'POPULATION' ||
            query.filter.minPopulation !== undefined ||
            query.filter.maxPopulation !== undefined;
          if (!all) {
            // Keep the global page/count/coverage. Population is display-only here,
            // so the second financial read needs only these CUIs, not the full scope.
            const page = await buildGroupedAnalyticsSql<DbRow>(
              grouping,
              query,
              funding,
              emptyPopulationSql,
              native
            ).execute(trx);
            const territoryIds = [
              ...new Set(
                page.rows
                  .filter((row) => row.executive === true && row.uat_id !== null)
                  .map((row) => Number(row.uat_id))
              ),
            ];
            if (page.rows[0]?.missing_coverage === true || territoryIds.length === 0)
              return ok(page.rows);
            const population = await options.annualPopulationRelation({
              territoryIds,
              years: query.mode === 'percent_gdp' ? [referenceYear] : years,
            });
            if (population.isErr()) return err(population.error);
            const pageEntityCuis = page.rows.map((row) =>
              requiredText(row.entity_cui, 'entity_cui')
            );
            const enriched = await buildGroupedAnalyticsSql<DbRow>(
              grouping,
              { ...query, offset: 0, limit: pageEntityCuis.length },
              funding,
              () => population.value,
              { ...native, pageEntityCuis }
            ).execute(trx);
            const byCui = new Map(enriched.rows.map((row) => [row.entity_cui, row]));
            return ok(
              page.rows.map((row) => {
                const detail = byCui.get(row.entity_cui);
                if (detail === undefined)
                  throw new IncompleteGroupedRow('population enrichment row');
                return {
                  ...row,
                  population: detail.population,
                  per_capita_amount: detail.per_capita_amount,
                };
              })
            );
          }
          const anchors = await buildGroupedAnalyticsSql<PopulationAnchorRow>(
            grouping,
            query,
            funding,
            emptyPopulationSql,
            { ...native, discovery: 'all' }
          ).execute(trx);
          relation = emptyPopulationSql;
          if (anchors.rows.length > 0) {
            const result = await options.annualPopulationRelation({
              territoryIds: anchors.rows.map((row) => Number(row.territory_id)),
              years: query.mode === 'percent_gdp' ? [referenceYear] : years,
            });
            if (result.isErr()) return err(result.error);
            relation = () => result.value;
          }
        }
        return ok(
          (
            await buildGroupedAnalyticsSql<DbRow>(
              grouping,
              query,
              funding,
              relation,
              native
            ).execute(trx)
          ).rows
        );
      };
      const result = db.isTransaction
        ? await read(db)
        : await db.transaction().setAccessMode('read only').execute(read);
      if (result.isErr()) return err(result.error);
      const rows = result.value;
      if (rows[0]?.missing_coverage === true)
        return err(
          serviceUnavailable(
            'Per-capita or normalization coverage is unavailable for the selected scope. For entity rankings, select known territorial executives.'
          )
        );
      const totalCount = Number(rows[0]?.total_count ?? 0);
      const nodes = rows
        .filter((row) =>
          grouping === 'entity' ? row.entity_cui !== null : row.functional_code !== null
        )
        .map(map);
      return ok({
        nodes,
        pageInfo: {
          totalCount,
          hasNextPage: asked.offset + nodes.length < totalCount,
          hasPreviousPage: asked.offset > 0,
        },
      });
    } catch (error) {
      if (error instanceof IncompleteGroupedRow)
        return err(serviceUnavailable(`Grouped analytics row is incomplete: ${error.message}`));
      if ((error as { code?: unknown } | null)?.code === '57014')
        return err(timeoutError('Grouped analytics query timed out'));
      return err(databaseError('Grouped analytics query failed', error));
    }
  };
  return {
    entities: (query) =>
      run<GroupedEntity>('entity', query, (row) => ({
        entity_cui: requiredText(row.entity_cui, 'entity_cui'),
        entity_name: requiredText(row.entity_name, 'entity_name'),
        entity_type: row.entity_type,
        uat_id: row.uat_id,
        county_code: row.county_code,
        county_name: row.county_name,
        population: row.population,
        total_amount: legacyDecimal(requiredText(row.total_amount, 'total_amount')),
        amount: legacyDecimal(requiredText(row.amount, 'amount')),
        per_capita_amount:
          row.per_capita_amount === null ? null : legacyDecimal(row.per_capita_amount),
      })),
    classifications: (query) =>
      run<GroupedClassification>('classification', query, (row) => ({
        functional_code: requiredText(row.functional_code, 'functional_code'),
        functional_name:
          row.functional_name ?? requiredText(row.functional_code, 'functional_code'),
        economic_code: row.economic_code,
        economic_name: row.economic_name,
        amount: legacyDecimal(requiredText(row.amount, 'amount')),
        count: Number(row.count),
      })),
  };
};
