/**
 * Totals v2 reader (docs/server-redesign/10-public-contracts-totals-v2.md,
 * schema: scrapper PROCUREMENT_MONEY_FACTS.md draft 2).
 *
 * - The active money build comes from Postgres `procurement_v3.money_generations`
 *   (status 'active'), a pointer separate from the legacy analysis one. An
 *   absent table or no active row means "not published": fail closed.
 * - Facts, suppliers and labels are read from that build's own ClickHouse
 *   tables (`money_*_b<build_id>`), through the process-wide reader, so the
 *   per-pod cap covers these reads too.
 * - Money is integer bani (`amount_bani` Int64), summed exactly in ClickHouse
 *   and carried as decimal strings; `native_amount` (Decimal(20,2)) is summed
 *   in minor units for currency subtotals.
 * - Labels are read with every batch (a small table): a build whose label
 *   table is gone answers ServiceUnavailable, never totals with stale labels.
 * - The contract-award floor is the build's own (`money_generations.ca_award_day_from`,
 *   PROC-ACX6), read by build id. The column is named in SQL only once the catalog says it
 *   exists and this login may read it; absent, ungranted or null reads as none (the core then
 *   serves `CA_FLOOR_DAY`), never as a refusal.
 */

import { Type, type Static } from '@sinclair/typebox';
import { sql, type Kysely } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  databaseError,
  serviceUnavailable,
  type ApiError,
  type ProdDatabase,
} from '@/modules/shared/index.js';

import { DA_RELEASE_SCHEMA } from './da-v3-sql.js';
import {
  CA_MONEY_COUNTED_STATUSES,
  compileCaMoneyScope,
  type CaMoneyCoverage,
  type CaMoneyKeyClass,
  type CaMoneyKeyRow,
  type CaMoneyPort,
  type CaMoneyQuery,
  type CaMoneyRecordFact,
  type CaMoneyRecordPageRequest,
  type CaMoneyRow,
} from '../../core/ca-money-analysis.js';
import {
  VALUE_KINDS,
  type ContractKind,
  type AggregateFilters,
  type FactAggregate,
  type FactStatus,
  type MoneyTotalsPort,
  type ValueKind,
  type VatBasis,
} from '../../core/money-totals.js';

import type { ClickhouseReader } from './clickhouse-reader.js';

const BUILD_ID = /^[1-9][0-9]{0,18}$/u;
const GENERATIONS_NAME = `${DA_RELEASE_SCHEMA}.money_generations`;
/** The build's contract-award floor (PROC-ACX6): a column that may not exist yet. */
const FLOOR_COLUMN = 'ca_award_day_from';
/** The floor is optional: a read slower than this serves the fallback, never a held-up batch. */
const FLOOR_TIMEOUT_MS = 2000;
/** Undefined column, insufficient privilege, undefined table. */
const FLOOR_GONE = new Set(['42703', '42501', '42P01']);
const sqlStateOf = (error: unknown): string | null =>
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : null;

/** A ClickHouse string literal (single quotes and backslashes escaped). */
const lit = (value: string): string => `'${value.replace(/\\/gu, '\\\\').replace(/'/gu, "\\'")}'`;
const litList = (values: readonly string[]): string => values.map(lit).join(', ');

const tableOf = (base: string, build: string): string => `${base}_b${build}`;

/**
 * A contract-award record of the money build: an ordinary or call-off contract's awarded value, or
 * a framework agreement's ceiling, not dated before the build's contract-award floor. The one
 * definition the coverage read and the buyer presence list share.
 */
export const contractAwardRecordWhere = (caFloor: string): string =>
  `procurement_kind = 'contract_award'
           AND ((contract_kind IN ('ordinary', 'call_off') AND value_kind = 'awarded')
             OR (contract_kind = 'framework_agreement' AND value_kind = 'framework_ceiling'))
           AND (award_day IS NULL OR award_day >= toDate(${lit(caFloor)}))`;

/**
 * A build table that is gone (ClickHouse UNKNOWN_TABLE 60 / UNKNOWN_DATABASE 81),
 * or not readable by the API's ClickHouse user (ACCESS_DENIED 497: a build
 * activated before its per-build grant, SEC-GRANTS-PROC-2211), means the build
 * is not served: ServiceUnavailable, never a guessed total.
 */
const notServed = <T>(result: Result<T, ApiError>): Result<T, ApiError> =>
  result.isErr() &&
  result.error.type === 'Database' &&
  /\(code (60|81|497)\)/u.test(result.error.message)
    ? err(serviceUnavailable('the active money build is not available; retry later'))
    : result;

const CountString = Type.String({ pattern: '^[0-9]+$' });
const IntegerString = Type.String({ pattern: '^-?[0-9]+$' });
const Flag01 = Type.Union([Type.Literal('0'), Type.Literal('1')]);

const AggregateRowSchema = Type.Object(
  {
    value_kind: Type.String(),
    status: Type.String(),
    additive: Flag01,
    dated: Flag01,
    has_amount: Flag01,
    joint_win: Flag01,
    vat_basis: Type.String(),
    currency: Type.Union([Type.String(), Type.Null()]),
    unverified_head: Flag01,
    list_value: Flag01,
    withheld_supplier: Flag01,
    n: CountString,
    sum_bani: IntegerString,
    native_minor: IntegerString,
  },
  { additionalProperties: false }
);

/** The contract grain's rows: the totals' grouping plus contract kind and award month. */
const ContractRowSchema = Type.Object(
  {
    ...AggregateRowSchema.properties,
    contract_kind: Type.Union([Type.String(), Type.Null()]),
    month: Type.Union([Type.String({ pattern: '^[0-9]{4}-[0-9]{2}$' }), Type.Null()]),
  },
  { additionalProperties: false }
);

const NullableMonth = Type.Union([Type.String({ pattern: '^[0-9]{4}-[0-9]{2}$' }), Type.Null()]);

const KeyRowSchema = Type.Object(
  {
    bucket_key: Type.Union([Type.String(), Type.Null()]),
    key_class: Type.String(),
    n: CountString,
    wv: CountString,
    sb: IntegerString,
    un: CountString,
    uwv: CountString,
    usb: IntegerString,
    jwv: CountString,
    jsb: IntegerString,
    min_month: NullableMonth,
    max_month: NullableMonth,
  },
  { additionalProperties: false }
);

const CoverageRowSchema = Type.Object(
  {
    total: CountString,
    dated: CountString,
    counted: CountString,
    valued: CountString,
    with_cpv: CountString,
    with_geo: CountString,
    money: IntegerString,
    money_dated: IntegerString,
    money_geo: IntegerString,
  },
  { additionalProperties: false }
);

const CONTRACT_KINDS: readonly string[] = ['ordinary', 'call_off', 'framework_agreement'];

const LabelRowSchema = Type.Object(
  {
    label_set: Type.String(),
    key: Type.String(),
    label_ro: Type.String(),
    label_en: Type.String(),
    meaning_ro: Type.String(),
    meaning_en: Type.String(),
  },
  { additionalProperties: false }
);

const SupplierRowSchema = Type.Object({ ref: Type.String() }, { additionalProperties: false });

const NullableString = Type.Union([Type.String(), Type.Null()]);
const RecordFactRowSchema = Type.Object(
  {
    record_id: Type.String({ minLength: 1 }),
    contract_kind: NullableString,
    value_kind: Type.String(),
    status: Type.String(),
    additive_flag: Flag01,
    award_day_text: Type.Union([
      Type.String({ pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' }),
      Type.Null(),
    ]),
    amount_text: Type.Union([IntegerString, Type.Null()]),
    joint_flag: Flag01,
    cpv_code: NullableString,
  },
  { additionalProperties: false }
);
const RecordCountRowSchema = Type.Object({ n: CountString }, { additionalProperties: false });

/**
 * PROC-KB0Z records: the lei a fact counts, as the stats count it (`caMoneyCountedLei`: a counted
 * status, additive, with an amount; a joint win counts nothing in a supplier scope), else NULL.
 * A value order sorts by exactly this, so a page's values are the figures' summands in order.
 */
const countedBaniSql = (query: CaMoneyQuery): string =>
  `if(status IN (${litList(CA_MONEY_COUNTED_STATUSES)}) AND additive AND amount_bani IS NOT NULL${
    query.filters.supplierCode === null ? '' : ` AND NOT has(flags, 'joint_win')`
  }, amount_bani, NULL)`;

/**
 * Each order ends in the fact's key (record id, then value kind): one record's facts share its
 * contract kind, so one scope holds one fact per record; the value kind keeps the order total anyway.
 */
const recordOrder = (sort: CaMoneyRecordPageRequest['sort'], query: CaMoneyQuery): string => {
  switch (sort) {
    case 'date_desc':
      return 'award_day DESC NULLS LAST, record_id ASC, value_kind ASC';
    case 'date_asc':
      return 'award_day ASC NULLS LAST, record_id ASC, value_kind ASC';
    case 'value_desc':
      return `${countedBaniSql(query)} DESC NULLS LAST, award_day DESC NULLS LAST, record_id ASC, value_kind ASC`;
    case 'value_asc':
      return `${countedBaniSql(query)} ASC NULLS LAST, award_day DESC NULLS LAST, record_id ASC, value_kind ASC`;
  }
};

/**
 * The records population: the stats' WHERE and exact shapes, and in a window only dated facts (the
 * stats count undated ones apart, as undatedCount). Its count is the stats' `rows`.
 */
export const recordsWhere = (
  query: CaMoneyQuery,
  supplierRef: string | null,
  caFloor: string
): string =>
  [
    contractWhere(query, supplierRef, caFloor),
    shapeWhere(query),
    ...(query.bounded ? ['award_day IS NOT NULL'] : []),
  ].join(' AND ');

/** The page statement (exported for its tests). */
export const recordPageSql = (
  table: string,
  query: CaMoneyQuery,
  supplierRef: string | null,
  caFloor: string,
  page: CaMoneyRecordPageRequest
): string =>
  // Every computed column has an alias no table column has: ClickHouse resolves a SELECT alias
  // before a column of the same name in WHERE and ORDER BY (an alias `award_day` would turn the
  // floor and window into text comparisons, and an alias `amount_bani` the value order into text).
  `SELECT record_id, contract_kind, value_kind, status,
         toString(toUInt8(additive)) AS additive_flag,
         if(award_day IS NULL, NULL, toString(award_day)) AS award_day_text,
         if(amount_bani IS NULL, NULL, toString(amount_bani)) AS amount_text,
         toString(toUInt8(has(flags, 'joint_win'))) AS joint_flag,
         cpv_code
       FROM ${table}
       WHERE ${recordsWhere(query, supplierRef, caFloor)}
       ORDER BY ${recordOrder(page.sort, query)}
       LIMIT ${String(page.limit)} OFFSET ${String(page.offset)}`;

/**
 * The WHERE for one aggregate read: every non-status filter, undated rows admitted. A dated
 * contract-award fact before the floor is not read; other procurement kinds are not touched.
 */
export const moneyWhere = (
  filters: AggregateFilters,
  supplierRef: string | null,
  valueKinds: readonly ValueKind[],
  caFloor: string
): string => {
  const conds = [
    `procurement_kind IN (${litList(filters.procurementKinds)})`,
    `value_kind IN (${litList(valueKinds)})`,
  ];
  if (filters.procurementKinds.includes('contract_award')) {
    conds.push(
      `(procurement_kind != 'contract_award' OR award_day IS NULL OR award_day >= toDate(${lit(caFloor)}))`
    );
  }
  if (filters.contractKinds !== null) {
    conds.push(`contract_kind IN (${litList(filters.contractKinds)})`);
  }
  if (filters.from !== null || filters.to !== null) {
    // Undated rows stay in the population: they are the `undated` exclusion.
    const range = [
      ...(filters.from === null ? [] : [`award_day >= toDate(${lit(filters.from)})`]),
      ...(filters.to === null ? [] : [`award_day <= toDate(${lit(filters.to)})`]),
    ].join(' AND ');
    conds.push(`(award_day IS NULL OR (${range}))`);
  }
  if (filters.buyerCode !== null) conds.push(`buyer_code = ${lit(filters.buyerCode)}`);
  if (supplierRef !== null) conds.push(`has(supplier_refs, ${lit(supplierRef)})`);
  if (filters.cpvPrefix !== null) {
    conds.push(`startsWith(ifNull(cpv_code, ''), ${lit(filters.cpvPrefix)})`);
  }
  if (filters.countyCode !== null) {
    conds.push(`buyer_county_code = ${lit(filters.countyCode)}`);
  }
  if (filters.siruta !== null) conds.push(`toString(buyer_siruta) = ${lit(filters.siruta)}`);
  if (filters.vatBases !== null) conds.push(`vat_basis IN (${litList(filters.vatBases)})`);
  if (filters.q !== null) {
    conds.push(`positionCaseInsensitiveUTF8(ifNull(title_shown, ''), ${lit(filters.q)}) > 0`);
  }
  return conds.join(' AND ');
};

/** The totals' grouped columns: one row per combination a totals decision needs. */
const AGGREGATE_COLUMNS = `
           value_kind,
           status,
           toString(toUInt8(additive)) AS additive,
           toString(toUInt8(award_day IS NOT NULL)) AS dated,
           toString(toUInt8(amount_bani IS NOT NULL)) AS has_amount,
           toString(toUInt8(has(flags, 'joint_win'))) AS joint_win,
           vat_basis,
           currency,
           toString(toUInt8(ifNull(ca_head_status, '') = 'unverified')) AS unverified_head,
           toString(toUInt8(has(flags, 'list_value'))) AS list_value,
           toString(toUInt8(ifNull(toString(supplier_ref), '') = '0')) AS withheld_supplier,
           toString(count()) AS n,
           toString(sum(toInt128(ifNull(amount_bani, 0)))) AS sum_bani,
           toString(sum(toInt128(ifNull(native_amount, toDecimal64(0, 2)) * 100))) AS native_minor`;
const AGGREGATE_KEYS = `value_kind, status, additive, dated, has_amount, joint_win, vat_basis, currency,
                  unverified_head, list_value, withheld_supplier`;

const toAggregate = (row: Static<typeof AggregateRowSchema>): FactAggregate => {
  const dated = row.dated === '1';
  return {
    valueKind: row.value_kind as ValueKind,
    status: row.status as FactStatus,
    additive: row.additive === '1',
    dated,
    // The WHERE admits only in-range or undated rows.
    inRange: dated,
    hasAmount: row.has_amount === '1',
    jointWin: row.joint_win === '1',
    vatBasis: (['excluded', 'included'].includes(row.vat_basis)
      ? row.vat_basis
      : 'unknown') as VatBasis,
    currency: row.currency,
    unverifiedHead: row.unverified_head === '1',
    listValue: row.list_value === '1',
    withheldSupplier: row.withheld_supplier === '1',
    count: BigInt(row.n),
    sumBani: BigInt(row.sum_bani),
    nativeSumMinor: BigInt(row.native_minor),
  };
};

/** The contract grain's WHERE: the totals' own, plus the procedure type it may scope. */
const contractWhere = (query: CaMoneyQuery, supplierRef: string | null, caFloor: string): string =>
  [
    moneyWhere(query.filters, supplierRef, query.valueKinds, caFloor),
    ...(query.procedureType === null ? [] : [`procedure_type = ${lit(query.procedureType)}`]),
  ].join(' AND ');

/** Exactly the scope's record shapes (contract kind × value kind), never a cross pair. */
const shapeWhere = (query: CaMoneyQuery): string =>
  query.shapes.length === 0
    ? '0'
    : `(${query.shapes
        .map((s) => `(contract_kind = ${lit(s.contractKind)} AND value_kind = ${lit(s.valueKind)})`)
        .join(' OR ')})`;

const BuyerCodeRowSchema = Type.Object(
  { key: Type.String(), counted: Flag01 },
  { additionalProperties: false }
);

/** The first year of direct purchases the buyer page reads (the comparable years since 2019). */
const PAGE_DIRECT_FROM = '2019-01-01';
const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u;

/** The buyers the page counts, and those whose every record falls after the month it counts. */
export interface PresentBuyers {
  readonly keys: readonly string[];
  readonly afterCutoff: number;
}

/**
 * The buyers whose page counts at least one record (the procurement buyer pages that are listed,
 * owner decisions of 1 and 2 Dec 2026), read from one money build only, as that page counts them:
 *  - a direct purchase: an additive direct-acquisition fact dated from 2019, the years the page's
 *    direct-purchase series reads;
 *  - a contract award: a record of the analysis's own contract-award scope (`compileCaMoneyScope`,
 *    the WHERE and record shapes `contractRows` reads, under the build's floor) with an award
 *    day, since the page counts them by year and an undated record falls in no year;
 *  - in both, dated before `countedBefore`: the page counts the year in progress only through its
 *    cutoff (`core/page-cutoff`); null, when that cutoff cannot be read, counts with no bound.
 * A framework agreement alone is not counted. The buyers with records, all of them on or after
 * `countedBefore`, are counted, not listed. Codes only.
 */
export const readPresentBuyerCodes = async (
  reader: ClickhouseReader,
  build: string,
  caFloor: string,
  countedBefore: string | null
): Promise<Result<PresentBuyers, ApiError>> => {
  if (!BUILD_ID.test(build)) return err(databaseError('the active money build id is malformed'));
  if (countedBefore !== null && !DAY.test(countedBefore)) {
    return err(databaseError('the counted bound is malformed'));
  }
  const awards = compileCaMoneyScope({ grain: 'contract', recordKind: 'contract_award' });
  if (awards.isErr()) return err(awards.error);
  const awardRecord = `${contractWhere(awards.value, null, caFloor)} AND ${shapeWhere(awards.value)} AND award_day IS NOT NULL`;
  const directPurchase = `procurement_kind = 'direct_acquisition' AND additive
                      AND award_day >= toDate(${lit(PAGE_DIRECT_FROM)})`;
  const counted = countedBefore === null ? '1' : `award_day < toDate(${lit(countedBefore)})`;
  const rows = notServed(
    await reader.query(
      `SELECT buyer_code AS key,
              toString(toUInt8(countIf(${directPurchase} AND ${counted}) > 0
                               OR countIf(${awardRecord} AND ${counted}) > 0)) AS counted
         FROM ${tableOf('money_facts', build)}
        WHERE buyer_code IS NOT NULL
        GROUP BY buyer_code
       HAVING countIf(${directPurchase}) > 0
           OR countIf(${awardRecord}) > 0`,
      BuyerCodeRowSchema
    )
  );
  if (rows.isErr()) return err(rows.error);
  const keys: string[] = [];
  const seen = new Set<string>();
  let afterCutoff = 0;
  for (const row of rows.value) {
    // One row per buyer (grouped): a second is a malformed answer, never a second verdict.
    if (seen.has(row.key)) return err(databaseError('a buyer row is repeated'));
    seen.add(row.key);
    // Checked again here, not only by the schema: a buyer with no counted flag is never listed.
    const flag: string = row.counted;
    if (flag === '1') keys.push(row.key);
    else if (flag === '0') afterCutoff += 1;
    else return err(databaseError('a buyer row is malformed'));
  }
  return ok({ keys, afterCutoff });
};

/** A canonical 8-digit CPV level key from the code's first `digits` digits; null when coarser. */
const cpvLevelKey = (digits: number): string =>
  `if(match(ifNull(cpv_code, ''), '^[0-9]{8}') AND substring(cpv_code, ${String(digits)}, 1) != '0', concat(substring(cpv_code, 1, ${String(
    digits
  )}), '${'0'.repeat(8 - digits)}'), NULL)`;

const VALUE_CLASS = (key: string): string => `if(${key} IS NULL, 'none', 'value')`;

/** The bucket key and its class per served dimension (keys as the legacy analysis emitted them). */
const BREAKDOWN_KEYS: Readonly<Record<string, { readonly key: string; readonly cls: string }>> = {
  // An identifier that is not an organization's (over 10 digits) keys no bucket.
  authority: {
    key: 'if(buyer_code IS NOT NULL AND length(buyer_code) <= 10, buyer_code, NULL)',
    cls: "if(buyer_code IS NOT NULL AND length(buyer_code) <= 10, 'value', 'none')",
  },
  supplier: {
    key: `if(m.supplier_ref IS NOT NULL AND toString(m.supplier_ref) != '0' AND s.supplier_cui != '', s.supplier_cui, NULL)`,
    cls: `multiIf(m.supplier_ref IS NULL AND m.supplier_count >= 2, 'joint', m.supplier_ref IS NULL, 'none', toString(m.supplier_ref) = '0' OR s.supplier_cui = '', 'withheld', 'public')`,
  },
  cpvDivision: {
    key: "if(match(ifNull(cpv_code, ''), '^[0-9]{2}'), substring(cpv_code, 1, 2), NULL)",
    cls: VALUE_CLASS(
      "if(match(ifNull(cpv_code, ''), '^[0-9]{2}'), substring(cpv_code, 1, 2), NULL)"
    ),
  },
  cpvGroup: { key: cpvLevelKey(3), cls: VALUE_CLASS(cpvLevelKey(3)) },
  cpvClass: { key: cpvLevelKey(4), cls: VALUE_CLASS(cpvLevelKey(4)) },
  cpvCategory: { key: cpvLevelKey(5), cls: VALUE_CLASS(cpvLevelKey(5)) },
  cpvCode: {
    key: "if(match(ifNull(cpv_code, ''), '^[0-9]{8}'), substring(cpv_code, 1, 8), NULL)",
    cls: VALUE_CLASS(
      "if(match(ifNull(cpv_code, ''), '^[0-9]{8}'), substring(cpv_code, 1, 8), NULL)"
    ),
  },
  procedureType: { key: 'procedure_type', cls: VALUE_CLASS('procedure_type') },
  buyerCounty: { key: 'buyer_county_code', cls: VALUE_CLASS('buyer_county_code') },
};

const KEY_CLASSES: readonly string[] = ['value', 'public', 'withheld', 'joint', 'none'];

export const makeClickhouseMoneyRepo = (deps: {
  readonly db: Kysely<ProdDatabase>;
  readonly reader: ClickhouseReader;
}): MoneyTotalsPort & CaMoneyPort => {
  return {
    activeBuild: async () => {
      try {
        const result = await sql<{ build_id: string | null }>`
          select case
            when to_regclass(${`${DA_RELEASE_SCHEMA}.money_generations`}) is null then null
            else (select g.build_id::text
                    from procurement_v3.money_generations g
                   where g.status = 'active'
                   order by g.published_at desc
                   limit 1)
          end as build_id`.execute(deps.db);
        const build = result.rows[0]?.build_id ?? null;
        if (build === null) return ok(null);
        return BUILD_ID.test(build)
          ? ok(build)
          : err(databaseError('the active money build id is malformed'));
      } catch (error) {
        // The table arrives in a later migration (undefined_table, 42P01): until
        // then nothing is published. Any other failure is a failure.
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === '42P01'
        ) {
          return ok(null);
        }
        return err(databaseError('money generation read failed', error));
      }
    },

    caFloor: async (build) => {
      try {
        // Its own short, read-only transaction: the statement timeout applies to these two reads.
        const floor = await deps.db
          .transaction()
          .setAccessMode('read only')
          .execute(async (trx) => {
            await sql`set local statement_timeout = ${sql.lit(FLOOR_TIMEOUT_MS)}`.execute(trx);
            const readable = await sql<{ readable: boolean }>`
            select coalesce((select has_column_privilege(a.attrelid, a.attnum, 'SELECT')
              from pg_attribute a
              where a.attrelid = to_regclass(${GENERATIONS_NAME}) and a.attname = ${FLOOR_COLUMN}
                and a.attnum > 0 and not a.attisdropped), false) as readable`.execute(trx);
            if (readable.rows[0]?.readable !== true) return null;
            // A day outside 0001-9999 AD (to_char could overflow, or drop a BC era) reads as none.
            const result = await sql<{ floor: string | null }>`
            select case when d between date '0001-01-01' and date '9999-12-31'
              then to_char(d, 'YYYY-MM-DD') end as floor
            from (select max(${sql.ref(`g.${FLOOR_COLUMN}`)}) as d
                  from procurement_v3.money_generations g
                  where g.build_id::text = ${build}) x`.execute(trx);
            return result.rows[0]?.floor ?? null;
          });
        return ok(floor);
      } catch (error) {
        // Dropped or revoked since the catalog check: none, as when it was never there.
        if (FLOOR_GONE.has(sqlStateOf(error) ?? '')) return ok(null);
        return err(databaseError('money build floor read failed', error));
      }
    },

    labels: async (build) => {
      const rows = notServed(
        await deps.reader.query(
          `SELECT label_set, key, label_ro, label_en, meaning_ro, meaning_en FROM ${tableOf('money_labels', build)}`,
          LabelRowSchema
        )
      );
      if (rows.isErr()) return err(rows.error);
      const labels = rows.value.map((row) => ({
        labelSet: row.label_set,
        key: row.key,
        labelRo: row.label_ro,
        labelEn: row.label_en,
        meaningRo: row.meaning_ro,
        meaningEn: row.meaning_en,
      }));
      return ok(labels);
    },

    supplierRef: async (build, supplierCode) => {
      // toString: the scalar ref's ClickHouse type is not pinned by the contract.
      const rows = notServed(
        await deps.reader.query(
          `SELECT toString(supplier_ref) AS ref FROM ${tableOf('money_suppliers', build)} WHERE supplier_cui = ${lit(supplierCode)} AND toString(supplier_ref) != '0' LIMIT 1`,
          SupplierRowSchema
        )
      );
      return rows.map((value) => value[0]?.ref ?? null);
    },

    aggregate: async (build, filters, supplierRef, valueKinds, caFloor) => {
      const rows = notServed(
        await deps.reader.query(
          `SELECT ${AGGREGATE_COLUMNS}
         FROM ${tableOf('money_facts', build)}
         WHERE ${moneyWhere(filters, supplierRef, valueKinds, caFloor)}
         GROUP BY ${AGGREGATE_KEYS}`,
          AggregateRowSchema
        )
      );
      return rows.map((value) => value.map(toAggregate));
    },

    contractRows: async (build, query, supplierRef, caFloor) => {
      // The totals' read itself, grouped also by contract kind and award month.
      const rows = notServed(
        await deps.reader.query(
          `SELECT ${AGGREGATE_COLUMNS},
           contract_kind,
           if(award_day IS NULL, NULL, formatDateTime(award_day, '%Y-%m')) AS month
         FROM ${tableOf('money_facts', build)}
         WHERE ${contractWhere(query, supplierRef, caFloor)}
         GROUP BY ${AGGREGATE_KEYS}, contract_kind, month`,
          ContractRowSchema
        )
      );
      if (rows.isErr()) return err(rows.error);
      const out: CaMoneyRow[] = [];
      for (const row of rows.value) {
        // A kind outside the schema is never guessed into a figure.
        if (row.contract_kind !== null && !CONTRACT_KINDS.includes(row.contract_kind)) {
          return err(databaseError('the money build holds an unknown contract kind'));
        }
        out.push({
          ...toAggregate(row),
          contractKind: row.contract_kind as ContractKind | null,
          month: row.month,
        });
      }
      return ok(out);
    },

    contractBreakdown: async (build, query, supplierRef, caFloor, dimension) => {
      const key = BREAKDOWN_KEYS[dimension];
      if (key === undefined) {
        return err(databaseError(`contract breakdown by ${dimension} is not served`));
      }
      const f = query.filters;
      // The totals rule (exclusionOf, status awarded) as one predicate per role.
      const counted = `status = 'awarded' AND additive AND amount_bani IS NOT NULL`;
      const inScope = query.bounded ? 'award_day IS NOT NULL' : '1';
      const solo = f.supplierCode === null ? '1' : `NOT has(flags, 'joint_win')`;
      const joint = f.supplierCode === null ? '0' : `has(flags, 'joint_win')`;
      const bani = 'toInt128(ifNull(amount_bani, 0))';
      const join =
        dimension === 'supplier'
          ? `LEFT ANY JOIN (SELECT toString(supplier_ref) AS sref, supplier_cui FROM ${tableOf(
              'money_suppliers',
              build
            )}) s ON s.sref = toString(m.supplier_ref)`
          : '';
      const rows = notServed(
        await deps.reader.query(
          `SELECT ${key.key} AS bucket_key, ${key.cls} AS key_class,
           toString(countIf(${inScope})) AS n,
           toString(countIf(${inScope} AND ${counted} AND ${solo})) AS wv,
           toString(sumIf(${bani}, ${inScope} AND ${counted} AND ${solo})) AS sb,
           toString(countIf(award_day IS NULL)) AS un,
           toString(countIf(award_day IS NULL AND ${counted} AND ${solo})) AS uwv,
           toString(sumIf(${bani}, award_day IS NULL AND ${counted} AND ${solo})) AS usb,
           toString(countIf(${inScope} AND ${counted} AND ${joint})) AS jwv,
           toString(sumIf(${bani}, ${inScope} AND ${counted} AND ${joint})) AS jsb,
           if(countIf(award_day IS NOT NULL) = 0, NULL, formatDateTime(minIf(award_day, award_day IS NOT NULL), '%Y-%m')) AS min_month,
           if(countIf(award_day IS NOT NULL) = 0, NULL, formatDateTime(maxIf(award_day, award_day IS NOT NULL), '%Y-%m')) AS max_month
         FROM ${tableOf('money_facts', build)} AS m ${join}
         WHERE ${contractWhere(query, supplierRef, caFloor)} AND ${shapeWhere(query)}
         GROUP BY bucket_key, key_class`,
          KeyRowSchema
        )
      );
      if (rows.isErr()) return err(rows.error);
      const out: CaMoneyKeyRow[] = [];
      for (const row of rows.value) {
        if (!KEY_CLASSES.includes(row.key_class)) {
          return err(databaseError('the contract breakdown returned an unknown key class'));
        }
        out.push({
          key: row.bucket_key,
          keyClass: row.key_class as CaMoneyKeyClass,
          rows: BigInt(row.n),
          withValue: BigInt(row.wv),
          sumBani: BigInt(row.sb),
          undated: BigInt(row.un),
          undatedWithValue: BigInt(row.uwv),
          undatedBani: BigInt(row.usb),
          jointWithValue: BigInt(row.jwv),
          jointBani: BigInt(row.jsb),
          minMonth: row.min_month,
          maxMonth: row.max_month,
        });
      }
      return ok(out);
    },

    contractRecords: async (build, query, supplierRef, caFloor, page) => {
      if (
        !Number.isSafeInteger(page.offset) ||
        page.offset < 0 ||
        !Number.isSafeInteger(page.limit) ||
        page.limit < 1
      ) {
        return err(databaseError('a contract records page needs a whole offset and limit'));
      }
      const table = tableOf('money_facts', build);
      const counted = notServed(
        await deps.reader.query(
          `SELECT toString(count()) AS n FROM ${table} WHERE ${recordsWhere(query, supplierRef, caFloor)}`,
          RecordCountRowSchema
        )
      );
      if (counted.isErr()) return err(counted.error);
      const total = Number(counted.value[0]?.n ?? '0');
      const rows = notServed(
        await deps.reader.query(
          recordPageSql(table, query, supplierRef, caFloor, page),
          RecordFactRowSchema
        )
      );
      if (rows.isErr()) return err(rows.error);
      const facts: CaMoneyRecordFact[] = [];
      for (const row of rows.value) {
        // A kind outside the schema is never guessed into a row. A status is listed as the build
        // writes it, as the stats count it (a status the totals rule does not count counts no lei).
        if (
          (row.contract_kind !== null && !CONTRACT_KINDS.includes(row.contract_kind)) ||
          !(VALUE_KINDS as readonly string[]).includes(row.value_kind)
        ) {
          return err(databaseError('the money build holds an unknown record kind'));
        }
        facts.push({
          recordId: row.record_id,
          contractKind: row.contract_kind as ContractKind | null,
          valueKind: row.value_kind as ValueKind,
          status: row.status as FactStatus,
          additive: row.additive_flag === '1',
          awardDay: row.award_day_text,
          amountBani: row.amount_text === null ? null : BigInt(row.amount_text),
          jointWin: row.joint_flag === '1',
          cpvCode: row.cpv_code,
        });
      }
      return ok({ total, facts });
    },

    contractCoverage: async (build, caFloor) => {
      const record = contractAwardRecordWhere(caFloor);
      const valued = `status = 'awarded' AND additive AND amount_bani IS NOT NULL`;
      const rows = notServed(
        await deps.reader.query(
          `SELECT
           toString(count()) AS total,
           toString(countIf(award_day IS NOT NULL)) AS dated,
           toString(countIf(status = 'awarded' AND additive)) AS counted,
           toString(countIf(${valued})) AS valued,
           toString(countIf(cpv_code IS NOT NULL AND cpv_code != '')) AS with_cpv,
           toString(countIf(buyer_county_code IS NOT NULL)) AS with_geo,
           toString(sumIf(toInt128(ifNull(amount_bani, 0)), ${valued})) AS money,
           toString(sumIf(toInt128(ifNull(amount_bani, 0)), ${valued} AND award_day IS NOT NULL)) AS money_dated,
           toString(sumIf(toInt128(ifNull(amount_bani, 0)), ${valued} AND buyer_county_code IS NOT NULL)) AS money_geo
         FROM ${tableOf('money_facts', build)}
         WHERE ${record}`,
          CoverageRowSchema
        )
      );
      if (rows.isErr()) return err(rows.error);
      const row = rows.value[0];
      if (row === undefined)
        return err(databaseError('the money build coverage read returned no row'));
      return ok({
        total: row.total,
        dated: row.dated,
        counted: row.counted,
        valued: row.valued,
        withCpv: row.with_cpv,
        withGeo: row.with_geo,
        moneyBani: row.money,
        moneyDatedBani: row.money_dated,
        moneyGeoBani: row.money_geo,
      } satisfies CaMoneyCoverage);
    },
  };
};
