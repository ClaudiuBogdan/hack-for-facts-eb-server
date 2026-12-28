/**
 * Companies analytics — the ClickHouse engine over one immutable release.
 *
 * Tables: `companies_analytics.company_r<N>` (one row per eligible company,
 * ORDER BY cui) and `company_year_r<N>` (one selected statement per company
 * and fiscal year, ORDER BY (fiscal_year, cui), company keys copied).
 *
 * Query rules (contract §3):
 *  - the population is counted on `company_r`; a selected-year constraint
 *    (filing, financial range, size band) is a `cui IN (statements)`
 *    semi-join and NOT_FILED is `cui NOT IN (the year's statements)`, so no
 *    company is ever multiplied across years;
 *  - filers are `company_year_r` rows of the fiscal year;
 *  - contributors are `countIf(<m>_status = 'reported')`; sums accumulate in
 *    Decimal128 (money) / Int128 (employees) and are NULL without a
 *    contributor; every number leaves ClickHouse through `toString`;
 *  - identifiers come only from the whitelists below and the validated release
 *    number; every request value is a bound parameter;
 *  - no output alias reuses a column name: ClickHouse substitutes aliases
 *    into WHERE/GROUP BY, so `toString(x) AS x` would silently change a filter.
 *
 * Schema `companies-analytics-ch-v2` (one pinned ONRC edition):
 *  - county / UAT / observed status are CONSENSUS buckets: the value column,
 *    or its basis column when the value is NULL; each CUI is in exactly one;
 *  - ONRC observation filters read the nested `onrc_identifiers` value with
 *    ONE `arrayExists` per positive question, so every criterion holds on the
 *    same identifier; nothing is ever expanded with `arrayJoin`, so no money
 *    row is multiplied;
 *  - exclusions need complete evidence (coverage `complete`/`complete_empty`,
 *    or a single/consistent consensus value): unknown is never read as absent.
 *
 * Schema `companies-analytics-ch-v3` adds the derived activity selection, one
 * value per company copied into both grains (`activity_basis`, `activity_rev`,
 * `activity_code`, `onrc_class_key_count`, `onrc_unqualified_row_count`,
 * `anaf_caen_form`, `anaf_onrc_agreement`, `anaf_status_date`). ACTIVITY
 * groups by a source-normalised key (`onrc` for both ONRC bases, `anaf`, or
 * the unclassified basis) plus revision and code, so ONRC and ANAF codes of
 * the same digits never share a group and revisions never mix; money stays
 * one row per company-year (no `arrayJoin`). The usecases call the activity
 * columns only for a release that lists ACTIVITY.
 */

import { Type } from '@sinclair/typebox';
import { err, ok } from 'neverthrow';

import { databaseError, serviceUnavailable } from '@/modules/shared/index.js';

import { makeQueryParams, type ClickhouseReader, type QueryParams } from './clickhouse-reader.js';
import { companyTableName, companyYearTableName } from '../../core/analytics-release.js';
import {
  ACTIVITY_BASIS_VALUE,
  CAEN_BASIS_VALUE,
  COMPANY_ANALYSIS_STATUSES,
  ONRC_ACTIVITY_BASES,
  METRIC_COLUMN,
  ONRC_BASIS_VALUE,
  ONRC_COMPLETE_COVERAGES,
  ONRC_COVERAGE_VALUE,
  ONRC_KNOWN_VALUE_BASES,
  SIZE_BAND_VALUE,
  STATUS_VALUE,
  metricUnit,
  requiresStatement,
  type CompanyAnalysisDimension,
  type CompanyAnalysisFlagValue,
  type CompanyAnalysisKeyFilter,
  type CompanyAnalysisMetric,
  type CompanyAnalysisOnrcFilter,
  type CompanyAnalysisScope,
  type CompanyAnalysisStatus,
} from '../../core/analytics-types.js';

import type {
  ActivityQualityRow,
  BreakdownRows,
  CompanyAnalysisEngine,
  FilerAggregateRow,
  MetricAggregateRow,
  RecordActivityRow,
  RecordRow,
  RecordValueRow,
  SeriesRows,
} from '../../core/analytics-ports.js';

/** Grouped answers never legitimately approach this (UAT ≈ 3.2k, CAEN ≈ 1k). */
export const MAX_BREAKDOWN_GROUPS = 20_000;
const TABLES_TTL_MS = 60_000;

const NullableString = Type.Union([Type.String(), Type.Null()]);
const CountString = Type.String({ pattern: '^[0-9]+$' });

interface Tables {
  readonly company: string;
  readonly companyYear: string;
}

const col = (alias: string, name: string): string => (alias === '' ? name : `${alias}.${name}`);

// ── company-key conditions (identical on both grains: keys are copied) ──────

/** Code constants (never request values): inlined as SQL string literals. */
const literalList = (values: readonly string[]): string =>
  values.map((value) => `'${value}'`).join(', ');
const KNOWN_VALUE_BASES = literalList(ONRC_KNOWN_VALUE_BASES.map((b) => ONRC_BASIS_VALUE[b]));
const COMPLETE_COVERAGES = literalList(ONRC_COMPLETE_COVERAGES.map((c) => ONRC_COVERAGE_VALUE[c]));
const INCOMPLETE_COVERAGES = literalList([
  ONRC_COVERAGE_VALUE.PARTIAL,
  ONRC_COVERAGE_VALUE.UNRESOLVED,
]);
/** Both ONRC bases select one class key: one bucket per (revision, code). */
const ONRC_ACTIVITY = literalList(ONRC_ACTIVITY_BASES.map((b) => ACTIVITY_BASIS_VALUE[b]));
const ANAF_ACTIVITY = `'${ACTIVITY_BASIS_VALUE.ANAF_FISCAL_CODE}'`;

/**
 * Exact activity selectors: an ONRC selector matches an ONRC-selected company
 * with that revision and code; an ANAF one only an `anaf_fiscal_code`
 * company with that code. Neither ever matches the other source.
 */
const activityConditions = (
  scope: CompanyAnalysisScope,
  p: QueryParams,
  c: (name: string) => string
): string[] => {
  const conds: string[] = [];
  if (scope.activity !== undefined) {
    const selectors = scope.activity.map((selector) =>
      selector.source === 'ONRC'
        ? `(${c('activity_basis')} IN (${ONRC_ACTIVITY}) AND ${c('activity_rev')} = ${p.bind('String', selector.revision ?? '')} AND ${c('activity_code')} = ${p.bind('String', selector.code)})`
        : `(${c('activity_basis')} = ${ANAF_ACTIVITY} AND ${c('activity_code')} = ${p.bind('String', selector.code)})`
    );
    conds.push(`(${selectors.join(' OR ')})`);
  }
  if (scope.activityBasis !== undefined)
    conds.push(
      `has(${p.bind(
        'Array(String)',
        scope.activityBasis.map((basis) => ACTIVITY_BASIS_VALUE[basis])
      )}, ${c('activity_basis')})`
    );
  return conds;
};

/**
 * A consensus bucket selector: a value key matches the CUI's consensus value;
 * a basis key matches a CUI WITHOUT a value on that basis; includeUnknown
 * matches every CUI without a value. Exactly the breakdown's buckets.
 */
const keyCondition = (
  p: QueryParams,
  column: string,
  basisColumn: string,
  filter: CompanyAnalysisKeyFilter
): string => {
  const parts: string[] = [];
  if (filter.values.length > 0)
    parts.push(
      `(${column} IS NOT NULL AND has(${p.bind('Array(String)', filter.values)}, assumeNotNull(${column})))`
    );
  if (filter.bases.length > 0)
    parts.push(
      `(${column} IS NULL AND has(${p.bind(
        'Array(String)',
        filter.bases.map((basis) => ONRC_BASIS_VALUE[basis])
      )}, ${basisColumn}))`
    );
  if (filter.includeUnknown) parts.push(`${column} IS NULL`);
  return `(${parts.join(' OR ')})`;
};

/**
 * ONRC observation conditions over `onrc_identifiers`. Positive fields form
 * ONE conjunction inside ONE `arrayExists`: a status from one identifier and
 * a county from another never combine. Exclusions need complete evidence.
 */
export const onrcConditions = (
  filter: CompanyAnalysisOnrcFilter,
  p: QueryParams,
  c: (name: string) => string
): string[] => {
  const conds: string[] = [];
  const positive: string[] = [];
  const anyOf = (field: string, values: readonly string[] | undefined): void => {
    if (values !== undefined)
      positive.push(`hasAny(i.${field}, ${p.bind('Array(String)', values)})`);
  };
  anyOf('status_codes', filter.status);
  anyOf('county_codes', filter.county);
  anyOf('caen_codes', filter.caenCode);
  anyOf('caen_keys', filter.onrcCaen);
  if (positive.length > 0)
    conds.push(`arrayExists(i -> ${positive.join(' AND ')}, ${c('onrc_identifiers')})`);

  const exclude = filter.exclude;
  if (exclude?.status !== undefined)
    conds.push(
      `(${c('onrc_status_coverage')} IN (${COMPLETE_COVERAGES}) AND NOT arrayExists(i -> hasAny(i.status_codes, ${p.bind('Array(String)', exclude.status)}), ${c('onrc_identifiers')}))`
    );
  if (exclude?.caenCode !== undefined)
    conds.push(
      `(${c('onrc_caen_coverage')} IN (${COMPLETE_COVERAGES}) AND NOT arrayExists(i -> hasAny(i.caen_codes, ${p.bind('Array(String)', exclude.caenCode)}), ${c('onrc_identifiers')}))`
    );
  if (exclude?.county !== undefined)
    conds.push(
      `(${c('county_basis')} IN (${KNOWN_VALUE_BASES}) AND ${c('county_code')} IS NOT NULL AND NOT has(${p.bind('Array(String)', exclude.county)}, assumeNotNull(${c('county_code')})))`
    );
  if (exclude?.legalForm !== undefined)
    conds.push(
      `(${c('legal_form_basis')} IN (${KNOWN_VALUE_BASES}) AND NOT has(${p.bind('Array(String)', exclude.legalForm)}, ${c('legal_form')}))`
    );
  return conds;
};

/** An ANAF observation: NULL is UNKNOWN and never satisfies YES or NO. */
const flagSql = (value: CompanyAnalysisFlagValue, column: string): string => {
  switch (value) {
    case 'YES':
      return `(${column} IS NOT NULL AND ${column} = true)`;
    case 'NO':
      return `(${column} IS NOT NULL AND ${column} = false)`;
    default:
      return `${column} IS NULL`;
  }
};

const flagCondition = (column: string, values: readonly CompanyAnalysisFlagValue[]): string =>
  `(${values.map((value) => flagSql(value, column)).join(' OR ')})`;

/** Conditions on the company keys; valid on `company_r` and `company_year_r` alike. */
export const companyConditions = (
  scope: CompanyAnalysisScope,
  p: QueryParams,
  alias = ''
): string[] => {
  const c = (name: string): string => col(alias, name);
  const conds: string[] = [];
  if (scope.cuis !== undefined)
    conds.push(`has(${p.bind('Array(String)', scope.cuis)}, ${c('cui')})`);
  if (scope.county !== undefined)
    conds.push(keyCondition(p, c('county_code'), c('county_basis'), scope.county));
  if (scope.uat !== undefined)
    conds.push(keyCondition(p, c('uat_siruta'), c('uat_basis'), scope.uat));
  if (scope.legalForms !== undefined)
    conds.push(`has(${p.bind('Array(String)', scope.legalForms)}, ${c('legal_form')})`);
  if (scope.observedStatus !== undefined)
    conds.push(
      keyCondition(p, c('onrc_status_code'), c('onrc_status_basis'), scope.observedStatus)
    );
  if (scope.onrc !== undefined) conds.push(...onrcConditions(scope.onrc, p, c));
  if (scope.vatPayer !== undefined) conds.push(flagCondition(c('anaf_vat_payer'), scope.vatPayer));
  if (scope.fiscallyInactive !== undefined)
    conds.push(flagCondition(c('anaf_inactive'), scope.fiscallyInactive));
  if (scope.mainCaen !== undefined) {
    const selectors = scope.mainCaen.map((selector) =>
      selector.revision === null
        ? // An unknown revision matches only rows whose revision is unknown.
          `(${c('anaf_main_caen_basis')} = '${CAEN_BASIS_VALUE.REVISION_UNKNOWN}' AND ${c('anaf_main_caen_code')} = ${p.bind('String', selector.code)})`
        : `(${c('anaf_main_caen_basis')} = '${CAEN_BASIS_VALUE.REVISION_KNOWN}' AND ${c('anaf_main_caen_rev')} = ${p.bind('String', selector.revision)} AND ${c('anaf_main_caen_code')} = ${p.bind('String', selector.code)})`
    );
    conds.push(`(${selectors.join(' OR ')})`);
  }
  if (scope.mainCaenBasis !== undefined)
    conds.push(
      `has(${p.bind(
        'Array(String)',
        scope.mainCaenBasis.map((basis) => CAEN_BASIS_VALUE[basis])
      )}, ${c('anaf_main_caen_basis')})`
    );
  conds.push(...activityConditions(scope, p, c));
  return conds;
};

const statusColumn = (metric: CompanyAnalysisMetric, alias = ''): string =>
  col(alias, `${METRIC_COLUMN[metric]}_status`);
const valueColumn = (metric: CompanyAnalysisMetric, alias = ''): string =>
  col(alias, METRIC_COLUMN[metric]);
const REPORTED = `'${STATUS_VALUE.REPORTED}'`;
const paramTypeOf = (metric: CompanyAnalysisMetric): 'Int64' | 'Decimal(18,2)' =>
  metricUnit(metric) === 'HEADCOUNT' ? 'Int64' : 'Decimal(18,2)';

/** Selected-year statement conditions: financial ranges act on REPORTED values only. */
export const statementConditions = (
  scope: CompanyAnalysisScope,
  p: QueryParams,
  alias = ''
): string[] => {
  const conds: string[] = [];
  for (const range of scope.financialRanges ?? []) {
    conds.push(`${statusColumn(range.metric, alias)} = ${REPORTED}`);
    if (range.min !== null)
      conds.push(
        `${valueColumn(range.metric, alias)} >= ${p.bind(paramTypeOf(range.metric), range.min)}`
      );
    if (range.max !== null)
      conds.push(
        `${valueColumn(range.metric, alias)} <= ${p.bind(paramTypeOf(range.metric), range.max)}`
      );
  }
  if (scope.employeeSizeBands !== undefined)
    conds.push(
      `has(${p.bind(
        'Array(String)',
        scope.employeeSizeBands.map((band) => SIZE_BAND_VALUE[band])
      )}, ${col(alias, 'employee_size_band')})`
    );
  return conds;
};

const where = (conds: readonly string[]): string =>
  conds.length === 0 ? '1' : conds.join(' AND ');

/** The `company_r` population predicate for the scope's fiscal year. */
export const populationConditions = (
  scope: CompanyAnalysisScope,
  p: QueryParams,
  t: Tables,
  alias = ''
): string[] => {
  const conds = companyConditions(scope, p, alias);
  if (requiresStatement(scope)) {
    const inner = [
      `fiscal_year = ${p.bind('UInt16', String(scope.fiscalYear))}`,
      ...companyConditions(scope, p),
      ...statementConditions(scope, p),
    ];
    conds.push(`${col(alias, 'cui')} IN (SELECT cui FROM ${t.companyYear} WHERE ${where(inner)})`);
  } else if (scope.filing === 'NOT_FILED') {
    conds.push(
      `${col(alias, 'cui')} NOT IN (SELECT cui FROM ${t.companyYear} WHERE fiscal_year = ${p.bind('UInt16', String(scope.fiscalYear))})`
    );
  }
  return conds;
};

/** The selected-year statement predicate on `company_year_r` (filers). */
const filerConditions = (scope: CompanyAnalysisScope, p: QueryParams, alias = ''): string[] => [
  `${col(alias, 'fiscal_year')} = ${p.bind('UInt16', String(scope.fiscalYear))}`,
  ...companyConditions(scope, p, alias),
  ...statementConditions(scope, p, alias),
];

// ── metric aggregates ────────────────────────────────────────────────────────

const STATUS_ALIAS: Readonly<Record<CompanyAnalysisStatus, string>> = {
  REPORTED: 'reported',
  MISSING: 'missing',
  NOT_ADMITTED: 'not_admitted',
  HELD_PROFILE: 'held_profile',
  HELD_OBSERVATION: 'held_observation',
  HELD_QUALITY: 'held_quality',
  HELD_COMPONENT: 'held_component',
};

/** Money sums accumulate in Decimal128; headcounts in Int128 (`sum(Int64)` wraps). */
const accumulator = (metric: CompanyAnalysisMetric): string =>
  metricUnit(metric) === 'HEADCOUNT'
    ? `toInt128(${valueColumn(metric)})`
    : `toDecimal128(${valueColumn(metric)}, 2)`;

const metricSelect = (metric: CompanyAnalysisMetric, index: number): string[] => {
  const status = statusColumn(metric);
  return [
    `if(countIf(${status} = ${REPORTED}) = 0, NULL, toString(sumIf(${accumulator(metric)}, ${status} = ${REPORTED}))) AS m${String(index)}_sum`,
    ...COMPANY_ANALYSIS_STATUSES.map(
      (s) =>
        `toString(countIf(${status} = '${STATUS_VALUE[s]}')) AS m${String(index)}_${STATUS_ALIAS[s]}`
    ),
  ];
};

const metricSchemaFields = (index: number) => ({
  [`m${String(index)}_sum`]: NullableString,
  ...Object.fromEntries(
    COMPANY_ANALYSIS_STATUSES.map((s) => [`m${String(index)}_${STATUS_ALIAS[s]}`, CountString])
  ),
});

const readAggregate = (
  row: Readonly<Record<string, unknown>>,
  index: number
): MetricAggregateRow => ({
  sum: row[`m${String(index)}_sum`] as string | null,
  statuses: Object.fromEntries(
    COMPANY_ANALYSIS_STATUSES.map((s) => [s, row[`m${String(index)}_${STATUS_ALIAS[s]}`] as string])
  ) as Record<CompanyAnalysisStatus, string>,
});

// ── breakdown dimensions (whitelisted expressions) ──────────────────────────

const flagExpression = (column: string): string =>
  `multiIf(${column} IS NULL, NULL, ${column}, 'YES', 'NO')`;

/**
 * MAIN_ACTIVITY (v4) is STAGED: no served release carries its columns (the
 * reader refuses v4 releases and `requireCapabilities` refuses the dimension
 * and the main filters first). Reached anyway, the engine fails closed: a
 * main filter is never ignored and the dimension never guessed.
 */
export const MAIN_ACTIVITY_STAGED_MESSAGE =
  'MAIN_ACTIVITY is staged in this reader: no validated v4 export contract (columns) exists yet';

const usesMainActivity = (scope: CompanyAnalysisScope): boolean =>
  scope.mainActivity !== undefined || scope.mainActivityStatus !== undefined;

const mainActivityStaged = () => err(serviceUnavailable(MAIN_ACTIVITY_STAGED_MESSAGE));

const DIMENSION_PARTS: Readonly<
  Record<Exclude<CompanyAnalysisDimension, 'MAIN_ACTIVITY'>, readonly string[]>
> = {
  // Consensus value and its basis (the bucket of a CUI without a value).
  COUNTY: ['county_code', 'county_basis'],
  UAT: ['uat_siruta', 'uat_basis'],
  MAIN_CAEN: ['anaf_main_caen_basis', 'anaf_main_caen_rev', 'anaf_main_caen_code'],
  LEGAL_FORM: ['legal_form'],
  OBSERVED_STATUS: ['onrc_status_code', 'onrc_status_basis'],
  VAT_PAYER: [flagExpression('anaf_vat_payer')],
  FISCALLY_INACTIVE: [flagExpression('anaf_inactive')],
  EMPLOYEE_SIZE: ['employee_size_band'],
  // Source-normalised key, revision, code: both ONRC bases share one bucket
  // per key; an unclassified basis is ONE bucket (its codes are not grouped).
  ACTIVITY: [
    `multiIf(activity_basis IN (${ONRC_ACTIVITY}), 'onrc', activity_basis = ${ANAF_ACTIVITY}, 'anaf', toString(activity_basis))`,
    'activity_rev',
    `if(activity_basis IN (${ONRC_ACTIVITY}, ${ANAF_ACTIVITY}), activity_code, NULL)`,
  ],
};

/** ACTIVITY per-group evidence quality, counted on `company_r` (companies, not statements). */
const ACTIVITY_QUALITY_SELECT = [
  `toString(countIf(activity_basis = '${ACTIVITY_BASIS_VALUE.ONRC_SINGLE_CLASS}')) AS q_single`,
  `toString(countIf(activity_basis = '${ACTIVITY_BASIS_VALUE.ONRC_CLASS_ANAF_NUMERIC_MATCH}')) AS q_match`,
  `toString(countIf(onrc_caen_coverage IN (${INCOMPLETE_COVERAGES}))) AS q_incomplete`,
  'toString(countIf(onrc_unqualified_row_count > 0)) AS q_unqualified',
  'toString(min(anaf_status_date)) AS q_anaf_from',
  'toString(max(anaf_status_date)) AS q_anaf_to',
];
const ACTIVITY_QUALITY_SCHEMA = {
  q_single: CountString,
  q_match: CountString,
  q_incomplete: CountString,
  q_unqualified: CountString,
  q_anaf_from: NullableString,
  q_anaf_to: NullableString,
};
const readQuality = (row: Readonly<Record<string, unknown>>): ActivityQualityRow => ({
  singleClass: row['q_single'] as string,
  numericMatch: row['q_match'] as string,
  incompleteCoverage: row['q_incomplete'] as string,
  withUnqualifiedRows: row['q_unqualified'] as string,
  anafFrom: row['q_anaf_from'] as string | null,
  anafTo: row['q_anaf_to'] as string | null,
});

const partsSchema = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${String(i)}`, NullableString]));

const readParts = (row: Readonly<Record<string, unknown>>, count: number): (string | null)[] =>
  Array.from({ length: count }, (_, i) => row[`k${String(i)}`] as string | null);

/** v3 record columns (company grain); `o_` aliases never reuse a column name. */
const RECORD_ACTIVITY_SELECT = [
  'toString(c.activity_basis) AS o_activity_basis',
  'c.activity_rev AS o_activity_rev',
  'c.activity_code AS o_activity_code',
  'toString(c.onrc_class_key_count) AS o_class_key_count',
  'toString(c.onrc_unqualified_row_count) AS o_unqualified_row_count',
  'toString(c.anaf_caen_form) AS o_anaf_caen_form',
  'toString(c.anaf_onrc_agreement) AS o_anaf_onrc_agreement',
  'toString(c.anaf_status_date) AS o_anaf_status_date',
];
const RECORD_ACTIVITY_SCHEMA = {
  o_activity_basis: Type.String(),
  o_activity_rev: NullableString,
  o_activity_code: NullableString,
  o_class_key_count: CountString,
  o_unqualified_row_count: CountString,
  o_anaf_caen_form: Type.String(),
  o_anaf_onrc_agreement: Type.String(),
  o_anaf_status_date: NullableString,
};
const readRecordActivity = (row: Readonly<Record<string, unknown>>): RecordActivityRow => ({
  basis: row['o_activity_basis'] as string,
  revision: row['o_activity_rev'] as string | null,
  code: row['o_activity_code'] as string | null,
  classKeyCount: row['o_class_key_count'] as string,
  unqualifiedRowCount: row['o_unqualified_row_count'] as string,
  anafCaenForm: row['o_anaf_caen_form'] as string,
  anafOnrcAgreement: row['o_anaf_onrc_agreement'] as string,
  anafStatusDate: row['o_anaf_status_date'] as string | null,
});

// ── the engine ───────────────────────────────────────────────────────────────

export const makeClickhouseAnalyticsEngine = (
  reader: ClickhouseReader,
  database: string,
  now: () => number = Date.now
): CompanyAnalysisEngine => {
  const tablesOf = (releaseNumber: number): Tables => ({
    company: `${database}.${companyTableName(releaseNumber)}`,
    companyYear: `${database}.${companyYearTableName(releaseNumber)}`,
  });
  const available = new Map<number, number>();

  const tablesAvailable: CompanyAnalysisEngine['tablesAvailable'] = async (releaseNumber) => {
    const expires = available.get(releaseNumber);
    if (expires !== undefined && expires > now()) return ok(true);
    const p = makeQueryParams();
    const names = [companyTableName(releaseNumber), companyYearTableName(releaseNumber)];
    const rows = await reader.query(
      `SELECT name FROM system.tables WHERE database = ${p.bind('String', database)} AND has(${p.bind('Array(String)', names)}, name)`,
      p,
      Type.Object({ name: Type.String() }),
      { cache: false }
    );
    if (rows.isErr()) return err(rows.error);
    const present = new Set(rows.value.map((row) => row.name));
    const both = names.every((name) => present.has(name));
    // Only a positive answer is cached: a dropped table is noticed within the TTL.
    if (both) available.set(releaseNumber, now() + TABLES_TTL_MS);
    else available.delete(releaseNumber);
    return ok(both);
  };

  const countPopulation: CompanyAnalysisEngine['countPopulation'] = async (
    releaseNumber,
    scope
  ) => {
    if (usesMainActivity(scope)) return mainActivityStaged();
    const t = tablesOf(releaseNumber);
    const p = makeQueryParams();
    const rows = await reader.query(
      `SELECT toString(count()) AS companies FROM ${t.company} WHERE ${where(populationConditions(scope, p, t))}`,
      p,
      Type.Object({ companies: CountString })
    );
    if (rows.isErr()) return err(rows.error);
    const row = rows.value[0];
    return row === undefined
      ? err(databaseError('population count returned no row'))
      : ok(row.companies);
  };

  const aggregateFilers: CompanyAnalysisEngine['aggregateFilers'] = async (
    releaseNumber,
    scope,
    metrics
  ) => {
    if (usesMainActivity(scope)) return mainActivityStaged();
    if (scope.filing === 'NOT_FILED') return ok({ filers: '0', metrics: new Map() });
    const t = tablesOf(releaseNumber);
    const p = makeQueryParams();
    const select = ['toString(count()) AS filers', ...metrics.flatMap(metricSelect)];
    const rows = await reader.query(
      `SELECT ${select.join(', ')} FROM ${t.companyYear} WHERE ${where(filerConditions(scope, p))}`,
      p,
      Type.Object({
        filers: CountString,
        ...Object.assign({}, ...metrics.map((_, i) => metricSchemaFields(i))),
      })
    );
    if (rows.isErr()) return err(rows.error);
    const row = rows.value[0] as Readonly<Record<string, unknown>> | undefined;
    if (row === undefined) return err(databaseError('filer aggregate returned no row'));
    const result: FilerAggregateRow = {
      filers: row['filers'] as string,
      metrics: new Map(metrics.map((metric, i) => [metric, readAggregate(row, i)])),
    };
    return ok(result);
  };

  const breakdown: CompanyAnalysisEngine['breakdown'] = async (
    releaseNumber,
    scope,
    dimension,
    metric
  ) => {
    if (dimension === 'MAIN_ACTIVITY' || usesMainActivity(scope)) return mainActivityStaged();
    const t = tablesOf(releaseNumber);
    const parts = DIMENSION_PARTS[dimension];
    const keys = parts.map((_, i) => `k${String(i)}`);
    const keySelect = parts.map((expr, i) => `${expr} AS k${String(i)}`);

    // Population per group, counted on company_r. The size band is a
    // statement attribute: it comes from the year's statement (none → '').
    const pp = makeQueryParams();
    const activity = dimension === 'ACTIVITY';
    const populationSelect = [
      ...keySelect,
      'toString(count()) AS companies',
      ...(activity ? ACTIVITY_QUALITY_SELECT : []),
    ];
    const populationSql =
      dimension === 'EMPLOYEE_SIZE'
        ? `SELECT nullIf(toString(f.employee_size_band), '') AS k0, toString(count()) AS companies FROM ${t.company} AS c ANY LEFT JOIN (SELECT cui, employee_size_band FROM ${t.companyYear} WHERE fiscal_year = ${pp.bind('UInt16', String(scope.fiscalYear))}) AS f ON f.cui = c.cui WHERE ${where(populationConditions(scope, pp, t, 'c'))} GROUP BY k0 LIMIT ${String(MAX_BREAKDOWN_GROUPS + 1)}`
        : `SELECT ${populationSelect.join(', ')} FROM ${t.company} WHERE ${where(populationConditions(scope, pp, t))} GROUP BY ${keys.join(', ')} LIMIT ${String(MAX_BREAKDOWN_GROUPS + 1)}`;

    const population = reader.query(
      populationSql,
      pp,
      Type.Object({
        ...partsSchema(parts.length),
        companies: CountString,
        ...(activity ? ACTIVITY_QUALITY_SCHEMA : {}),
      })
    );

    const filers =
      scope.filing === 'NOT_FILED'
        ? Promise.resolve(ok([] as readonly Readonly<Record<string, unknown>>[]))
        : (() => {
            const fp = makeQueryParams();
            const select = [
              ...keySelect,
              'toString(count()) AS filers',
              ...(metric === null ? [] : metricSelect(metric, 0)),
            ];
            return reader.query(
              `SELECT ${select.join(', ')} FROM ${t.companyYear} WHERE ${where(filerConditions(scope, fp))} GROUP BY ${keys.join(', ')} LIMIT ${String(MAX_BREAKDOWN_GROUPS + 1)}`,
              fp,
              Type.Object({
                ...partsSchema(parts.length),
                filers: CountString,
                ...(metric === null ? {} : metricSchemaFields(0)),
              })
            );
          })();

    const [populationRows, filerRows] = await Promise.all([population, filers]);
    if (populationRows.isErr()) return err(populationRows.error);
    if (filerRows.isErr()) return err(filerRows.error);
    if (
      populationRows.value.length > MAX_BREAKDOWN_GROUPS ||
      filerRows.value.length > MAX_BREAKDOWN_GROUPS
    )
      return err(databaseError('breakdown dimension has too many groups'));
    const result: BreakdownRows = {
      population: populationRows.value.map((raw) => {
        const row = raw as Readonly<Record<string, unknown>>;
        return {
          parts: readParts(row, parts.length),
          companies: row['companies'] as string,
          ...(activity && { quality: readQuality(row) }),
        };
      }),
      filers: filerRows.value.map((row) => {
        const record = row as Readonly<Record<string, unknown>>;
        return {
          parts: readParts(record, parts.length),
          filers: record['filers'] as string,
          metric: metric === null ? null : readAggregate(record, 0),
        };
      }),
    };
    return ok(result);
  };

  const readSeries = async (
    grouped: boolean,
    ...[releaseNumber, scope, metric, fromYear, toYear, mode]: Parameters<
      CompanyAnalysisEngine['series']
    >
  ): ReturnType<CompanyAnalysisEngine['seriesByCounty']> => {
    if (usesMainActivity(scope)) return mainActivityStaged();
    const t = tablesOf(releaseNumber);
    // Each county is the firm's consensus value in this release, also copied onto historical statements.
    const keys = grouped ? [...(scope.county?.values ?? [])] : [''];
    if (keys.length === 0 || keys.length > 5)
      return err(databaseError('missing or oversized county selection'));
    const bucket = grouped ? 'assumeNotNull(county_code) AS county_bucket, ' : '';
    const countyFields = grouped ? { county_bucket: Type.String() } : {};
    const by = grouped ? 'county_code, fiscal_year' : 'fiscal_year';
    const yearsSchema = Type.Object({
      ...countyFields,
      year_text: Type.String({ pattern: '^[0-9]{4}$' }),
      statements: CountString,
      ...metricSchemaFields(0),
    });
    const select = [
      'toString(fiscal_year) AS year_text',
      'toString(count()) AS statements',
      ...metricSelect(metric, 0),
    ];

    const bp = makeQueryParams();
    const yp = makeQueryParams();
    const between = `fiscal_year BETWEEN ${yp.bind('UInt16', String(fromYear))} AND ${yp.bind('UInt16', String(toYear))}`;
    let baseSql: string | null;
    let yearsWhere: string[];
    if (mode === 'REFERENCE_YEAR') {
      // The cohort: companies that filed in the reference year and satisfied
      // every filter there (contract §3 "Cohort of reference year R").
      baseSql = `SELECT ${bucket}toString(count()) AS companies FROM ${t.companyYear} WHERE ${where(filerConditions(scope, bp))}`;
      yearsWhere = [
        between,
        `cui IN (SELECT cui FROM ${t.companyYear} WHERE ${where(filerConditions(scope, yp))})`,
      ];
    } else {
      baseSql = requiresStatement(scope)
        ? null
        : `SELECT ${bucket}toString(count()) AS companies FROM ${t.company} WHERE ${where(companyConditions(scope, bp))}`;
      // "Matching reporters each year": the selected-year filters re-applied per year.
      yearsWhere = [between, ...companyConditions(scope, yp), ...statementConditions(scope, yp)];
    }

    const [base, years] = await Promise.all([
      baseSql === null
        ? Promise.resolve(ok([] as readonly { companies: string }[]))
        : reader.query(
            baseSql + (grouped ? ' GROUP BY county_code' : ''),
            bp,
            Type.Object({ ...countyFields, companies: CountString })
          ),
      reader.query(
        `SELECT ${bucket}${select.join(', ')} FROM ${t.companyYear} WHERE ${where(yearsWhere)} GROUP BY ${by} ORDER BY ${by}`,
        yp,
        yearsSchema
      ),
    ]);
    if (base.isErr()) return err(base.error);
    if (years.isErr()) return err(years.error);
    const key = (row: object) =>
      grouped && 'county_bucket' in row && typeof row.county_bucket === 'string'
        ? row.county_bucket
        : '';
    const selected = new Set(keys);
    if ([...base.value, ...years.value].some((row) => !selected.has(key(row))))
      return err(databaseError('unrequested county in series'));
    const result = new Map<string, SeriesRows>();
    for (const county of keys) {
      const counts = base.value.filter((row) => key(row) === county);
      const points = years.value.filter((row) => key(row) === county);
      if (counts.length > 1 || new Set(points.map((row) => row.year_text)).size !== points.length)
        return err(databaseError('duplicate grouping in company series'));
      result.set(county, {
        base: baseSql === null ? null : (counts[0]?.companies ?? (grouped ? '0' : null)),
        years: points.map((row) => ({
          fiscalYear: Number(row.year_text),
          statements: row.statements,
          metric: readAggregate(row, 0),
        })),
      });
    }
    return ok(result);
  };

  const series: CompanyAnalysisEngine['series'] = async (...args) => {
    const rows = await readSeries(false, ...args);
    if (rows.isErr()) return err(rows.error);
    const single = rows.value.get('');
    return single === undefined ? err(databaseError('missing pooled series')) : ok(single);
  };
  const seriesByCounty: CompanyAnalysisEngine['seriesByCounty'] = (...args) =>
    readSeries(true, ...args);

  const records: CompanyAnalysisEngine['records'] = async (releaseNumber, scope, request) => {
    if (usesMainActivity(scope)) return mainActivityStaged();
    const t = tablesOf(releaseNumber);
    const p = makeQueryParams();
    const sortMetric = request.sort === 'METRIC' ? request.sortMetric : null;
    const sortIndex = sortMetric === null ? -1 : request.metrics.indexOf(sortMetric);
    if (request.sort === 'METRIC' && sortIndex < 0)
      return err(databaseError('records sort metric is not selected'));

    // The year's statements: the whole selected-year predicate when the scope
    // needs a statement (INNER join), else the copied company keys only (LEFT
    // join keeps non-filers). Either way the joined side stays small.
    const statementWhere = requiresStatement(scope)
      ? filerConditions(scope, p)
      : [
          `fiscal_year = ${p.bind('UInt16', String(scope.fiscalYear))}`,
          ...companyConditions(scope, p),
        ];
    const statementSelect = [
      'cui',
      '1 AS filed',
      'employee_size_band',
      ...request.metrics.flatMap((metric, i) => [
        `${valueColumn(metric)} AS v${String(i)}`,
        `${statusColumn(metric)} AS s${String(i)}`,
      ]),
    ];
    const join = requiresStatement(scope) ? 'ANY INNER JOIN' : 'ANY LEFT JOIN';

    // `filed` is 1 on joined statements; a missing match reads 0 (or NULL under
    // join_use_nulls=1, hence ifNull) — never trusted to be either.
    const filed = 'ifNull(f.filed, 0)';
    const conds = companyConditions(scope, p, 'c');
    if (scope.filing === 'NOT_FILED') conds.push(`${filed} = 0`);
    const sortValue = `f.v${String(sortIndex)}`;
    const after = request.after;
    if (after !== null) {
      const cui = p.bind('String', after.cui);
      if (sortMetric === null) {
        conds.push(request.direction === 'ASC' ? `c.cui > ${cui}` : `c.cui < ${cui}`);
      } else if (after.value === null) {
        // Already in the NULLS LAST tail: only further NULLs, by cui.
        conds.push(`(${sortValue} IS NULL AND c.cui > ${cui})`);
      } else {
        const value = p.bind(paramTypeOf(sortMetric), after.value);
        const beyond = request.direction === 'DESC' ? '<' : '>';
        conds.push(
          `(${sortValue} ${beyond} ${value} OR (${sortValue} = ${value} AND c.cui > ${cui}) OR ${sortValue} IS NULL)`
        );
      }
    }
    const orderBy =
      sortMetric === null
        ? `c.cui ${request.direction}`
        : `${sortValue} ${request.direction} NULLS LAST, c.cui ASC`;

    // `o_` aliases never collide with a column name (see the header note).
    const select = [
      'c.cui AS o_cui',
      'toString(c.legal_form) AS o_legal_form',
      'toString(c.legal_form_basis) AS o_legal_form_basis',
      'c.onrc_status_code AS o_status_code',
      'toString(c.onrc_status_basis) AS o_status_basis',
      'toString(c.onrc_status_coverage) AS o_status_coverage',
      'toString(c.onrc_caen_coverage) AS o_caen_coverage',
      'c.county_code AS o_county_code',
      'toString(c.county_basis) AS o_county_basis',
      'c.uat_siruta AS o_uat_siruta',
      'toString(c.uat_basis) AS o_uat_basis',
      'toString(c.onrc_recorded_year) AS o_recorded_year',
      'c.onrc_recorded_date AS o_recorded_date',
      'toString(c.onrc_recorded_date_basis) AS o_recorded_date_basis',
      `${flagExpression('c.anaf_vat_payer')} AS o_vat_payer`,
      `${flagExpression('c.anaf_inactive')} AS o_fiscally_inactive`,
      'toString(c.anaf_main_caen_basis) AS o_caen_basis',
      'c.anaf_main_caen_rev AS o_caen_revision',
      'c.anaf_main_caen_code AS o_caen_code',
      `toString(${filed}) AS o_filed`,
      `if(${filed} = 1, toString(f.employee_size_band), NULL) AS o_size_band`,
      ...request.metrics.flatMap((_, i) => [
        `if(${filed} = 1, toString(f.v${String(i)}), NULL) AS o_v${String(i)}`,
        `if(${filed} = 1, toString(f.s${String(i)}), NULL) AS o_s${String(i)}`,
      ]),
      ...(request.activity ? RECORD_ACTIVITY_SELECT : []),
    ];
    const rowSchema = Type.Object({
      o_cui: Type.String({ pattern: '^[0-9]{1,10}$' }),
      o_legal_form: Type.String(),
      o_legal_form_basis: Type.String(),
      o_status_code: NullableString,
      o_status_basis: Type.String(),
      o_status_coverage: Type.String(),
      o_caen_coverage: Type.String(),
      o_county_code: NullableString,
      o_county_basis: Type.String(),
      o_uat_siruta: NullableString,
      o_uat_basis: Type.String(),
      o_recorded_year: NullableString,
      o_recorded_date: NullableString,
      o_recorded_date_basis: Type.String(),
      o_vat_payer: NullableString,
      o_fiscally_inactive: NullableString,
      o_caen_basis: Type.String(),
      o_caen_revision: NullableString,
      o_caen_code: NullableString,
      o_filed: Type.Union([Type.Literal('0'), Type.Literal('1')]),
      o_size_band: NullableString,
      ...Object.fromEntries(
        request.metrics.flatMap((_, i) => [
          [`o_v${String(i)}`, NullableString],
          [`o_s${String(i)}`, NullableString],
        ])
      ),
      ...(request.activity ? RECORD_ACTIVITY_SCHEMA : {}),
    });
    const rows = await reader.query(
      `SELECT ${select.join(', ')} FROM ${t.company} AS c ${join} (SELECT ${statementSelect.join(', ')} FROM ${t.companyYear} WHERE ${where(statementWhere)}) AS f ON f.cui = c.cui WHERE ${where(conds)} ORDER BY ${orderBy} LIMIT ${String(request.limit)}`,
      p,
      rowSchema
    );
    if (rows.isErr()) return err(rows.error);
    return ok(
      rows.value.map((raw): RecordRow => {
        const row = raw as Readonly<Record<string, unknown>>;
        const values = new Map<CompanyAnalysisMetric, RecordValueRow>(
          request.metrics.map((metric, i) => [
            metric,
            {
              value: row[`o_v${String(i)}`] as string | null,
              status: row[`o_s${String(i)}`] as string | null,
            },
          ])
        );
        return {
          cui: raw.o_cui,
          legalForm: raw.o_legal_form,
          legalFormBasis: raw.o_legal_form_basis,
          statusCode: raw.o_status_code,
          statusBasis: raw.o_status_basis,
          statusCoverage: raw.o_status_coverage,
          caenCoverage: raw.o_caen_coverage,
          countyCode: raw.o_county_code,
          countyBasis: raw.o_county_basis,
          uatSiruta: raw.o_uat_siruta,
          uatBasis: raw.o_uat_basis,
          recordedYear: raw.o_recorded_year,
          recordedDate: raw.o_recorded_date,
          recordedDateBasis: raw.o_recorded_date_basis,
          vatPayer: raw.o_vat_payer,
          fiscallyInactive: raw.o_fiscally_inactive,
          caenBasis: raw.o_caen_basis,
          caenRevision: raw.o_caen_revision,
          caenCode: raw.o_caen_code,
          filed: raw.o_filed === '1',
          sizeBand: raw.o_size_band,
          values,
          activity: request.activity ? readRecordActivity(row) : null,
        };
      })
    );
  };

  return {
    tablesAvailable,
    countPopulation,
    aggregateFilers,
    breakdown,
    series,
    seriesByCounty,
    records,
  };
};
