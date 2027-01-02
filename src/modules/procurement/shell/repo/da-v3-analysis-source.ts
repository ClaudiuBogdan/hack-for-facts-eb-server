/**
 * Direct acquisitions release 1 — the analysis API's direct_acquisition grain
 * answered from procurement_v3 over Postgres (root's release-1 fallback until a
 * ClickHouse projection of procurement_v3 is published behind the same
 * interface; see `da-routing-analysis-repo.ts`).
 *
 * Population and money:
 * - recordCount: every purchase in scope (refused, expired and not-yet-
 *   qualified years included); withValue: the counted ones.
 * - valueAwardedSum: Σ counted_value of counted purchases (SQL numeric) — the
 *   data platform's counted value, lei excluding VAT. The reported value never
 *   enters a figure. No estimated, ceiling or modification money exists here.
 * - date basis: finalization_day; a purchase without one is undated.
 *
 * Dimensions: authority (valid buyer code), supplier (D6 below), CPV division,
 * group, class, category and code from category_code, buyer region, county and
 * SIRUTA through the same join shape the data platform uses for the legacy
 * facts (buyer code → core.public_entities, ONRC registered office fallback →
 * core.territories, public rows only). Supplier geography, status, procedure
 * type, record kind, framework role and title search are refused upstream
 * (routing) and again here.
 *
 * D6 (one rule, `da-v3-sql.ts`): a supplier is keyed and named only when its
 * code is disclosed (a public party row, with supplier_disclosure readable).
 * Every withheld supplier is ONE key, `natural_person`; a purchase without a
 * supplier is the unknown bucket. A supplierCui scope that is not public
 * matches nothing. Supplier names come from party_public_names, by code.
 *
 * Consistency: every read is one read-only REPEATABLE READ snapshot that
 * re-reads da_release and refuses if the publication moved since the request
 * resolved its generation, so one answer never mixes two nightly publishes.
 * The generation's buildId is data_as_of in epoch microseconds; its quality
 * verdict is measured from procurement_v3 once per publication. Answers for
 * scopes with no authority or supplier are cached per publication.
 */

import { Decimal } from 'decimal.js';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  alwaysServedPurchase,
  databaseError,
  DIRECT_PURCHASES_FROM,
  FIRST_DAY_READABLE_SQL,
  FIRST_DAY_SQL,
  invalidInput,
  isWithheldOrganizationIdentifier,
  PURCHASES,
  registerPreparedStatement,
  servedPurchase,
  serviceUnavailable,
  timeoutError,
  withoutLeadingZeros,
  type ApiError,
  type Logger,
  type NaturalPersonFormRepo,
  type ProdDatabase,
} from '@/modules/shared/index.js';

import {
  DA_PARTIES_PUBLIC,
  DA_RELEASE_SCHEMA,
  daV3Table,
  disclosedPartySql,
  DISCLOSED_COLUMN_STATE_SQL,
  disclosedColumnOf,
  namedSupplierSql,
  type DisclosedColumn,
  SUPPLIER_DISCLOSURE_READABLE_SQL,
  purchaseParties,
  undisclosedSupplierSql,
  SUPPLIER_DISCLOSURE,
  SUPPLIER_DISCLOSURE_NAME,
  supplierNamesByCode,
  clearedSupplierNamesByCode,
  clearedSupplierCodes,
  type PartyJoins,
} from './da-v3-sql.js';
import {
  DA_NATURAL_PERSON_BUCKET,
  BASIS_ALLOW_FLOOR,
  COUNT_TIME_DEGRADE_FLOOR,
  TOPN_SIRUTA_MAX,
  type GenerationCapabilities,
  type MeasureId,
  type SeriesBucket,
} from '../../core/constants.js';
import { servedDaRecordRows, type DaRecordRowToServe } from '../../core/da-served-names.js';
import {
  servedSupplierName,
  undisclosedNaming,
  type ServedSupplierKind,
  type SupplierClearancePort,
  type SupplierNaming,
} from '../../core/supplier-naming.js';

import type { AnalysisScope } from '../../core/analysis-scope.js';
import type { GrainQualityVerdict } from '../../core/gate-v2.js';
import type {
  ActiveGeneration,
  AnalysisBreakdownBucketRow,
  AnalysisRepo,
  BreakdownRanking,
  AnalysisStatsRead,
  CaSupplierNamesPort,
  ConcentrationRead,
  DaSupplierNamesPort,
} from '../../core/ports.js';

type Db = Kysely<ProdDatabase>;
type Sql = RawBuilder<unknown>;

const PARTIES = DA_PARTIES_PUBLIC;
const RELEASE = daV3Table('da_release');
const PRIVACY_TABLE = SUPPLIER_DISCLOSURE;

const STATEMENT_TIMEOUT_MS = 15_000;
/** The once-per-publication quality measurement scans the whole table. */
const QUALITY_TIMEOUT_MS = 120_000;
const CACHE_MAX_ENTRIES = 1000;

/** The key every withheld supplier shares (never a fiscal code: codes are digits). */
export const DA_V3_WITHHELD_SUPPLIER_KEY = DA_NATURAL_PERSON_BUCKET;

/** Attached to every direct-acquisition envelope this source answers. */
export const DA_V3_VALUE_NOTE =
  'direct acquisitions (release 1): money is the counted value, lei excluding VAT — a corrected value where an approved correction applies; purchases the data platform does not count (refused or expired, removed from the portal, value not confirmed (currency and VAT basis), reviewed entry errors) are in recordCount and add no money; every withheld (natural-person) supplier is one supplier, key natural_person';

export const DA_V3_CAPABILITIES: GenerationCapabilities = {
  frameworkRole: false,
  supplierGeography: false,
  directAcquisitionV3: true,
};

/** The procurement_v3 direct-acquisition source: the DA reads of AnalysisRepo plus its own generation. */
export interface DaV3AnalysisSource extends CaSupplierNamesPort {
  /** The DA grain's generation; null when the release holds no data yet. */
  generation(): Promise<Result<ActiveGeneration | null, ApiError>>;
  statsFor: AnalysisRepo['statsFor'];
  seriesFor: AnalysisRepo['seriesFor'];
  distinctSeriesFor: AnalysisRepo['distinctSeriesFor'];
  breakdownFor: AnalysisRepo['breakdownFor'];
  concentrationFor: AnalysisRepo['concentrationFor'];
  recordsFor: AnalysisRepo['recordsFor'];
  /** PROC-B51G: the D6-gated names of a breakdown's company buckets (`DaSupplierNamesPort`). */
  namesOf: DaSupplierNamesPort['namesOf'];
  clearedSupplierCodes: SupplierClearancePort['clearedSupplierCodes'];
}

// ── errors and snapshots ─────────────────────────────────────────────────────

const readError = (error: unknown): ApiError => {
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  if (code === '42P01' || code === '42703' || code === '3F000')
    return serviceUnavailable(
      'Direct acquisitions release 1 tables are not deployed.',
      'not_deployed'
    );
  // Insufficient privilege (e.g. the geography fallback's kernel tables, outside the API's
  // grant, read only when da_buyer_geography is not readable): not served.
  if (code === '42501')
    return serviceUnavailable(
      'Direct acquisitions data is not readable by this API.',
      'not_readable'
    );
  if (code === '57014') return timeoutError('Direct acquisitions analysis read timed out.');
  return databaseError('Direct acquisitions analysis read failed', error);
};

const REPUBLISHED = (reason: 'republished' | 'not_readable' = 'republished'): ApiError =>
  serviceUnavailable(
    'direct-acquisition data was republished during this request; repeat the request',
    reason
  );

interface Ctx {
  readonly trx: Db;
  /** supplier_disclosure is readable in this snapshot (else every supplier is withheld). */
  readonly privacy: boolean;
  /**
   * `da_parties_public.supplier_disclosed` exists (naming step 2b): it is the gate, and a supplier
   * row without it only shows its code on records pages. Absent: the row is the gate.
   */
  readonly disclosedColumn: boolean;
  /** The rollup tables this login can read in this snapshot (absent: read live). */
  readonly rollups: ReadonlySet<string>;
  /** The first day served of the old portal in this snapshot (`firstServedDay`). */
  readonly servedFrom: string;
  /**
   * PROC-DG0B: the read's supplier scope code (leading zeros dropped) when the names view clears
   * it in this snapshot. A supplier scope matches only this code, so a read that never looked its
   * code up matches nothing (fail closed).
   */
  readonly clearedSupplier?: string;
  /** Public keys read for the cleared supplier in this snapshot. An empty set matches nothing. */
  readonly supplierKeys?: readonly PartyKey[];
  /**
   * PROC-5AZG: the read's buyer code (leading zeros dropped) and its public party keys, read in
   * this snapshot by `withBuyerKeys` or `withPairKeys`. A live buyer scope of that code binds these
   * ids instead of the party-id subquery.
   */
  readonly buyerKeys?: { readonly code: string; readonly keys: readonly PartyKey[] };
  /**
   * A county and its buyers' public party keys, read in this snapshot by `withCountyKeys`. A live
   * scope of that county binds these ids and joins no buyer to find its place.
   */
  readonly countyKeys?: { readonly county: string; readonly keys: readonly PartyKey[] };
}

/** One public party row's key: what a party scope's subquery reads, as a row. */
interface PartyKey {
  readonly source_name: string;
  readonly portal_party_id: string;
}

/** Which rollups exist and are readable: absent ones are read live, so nothing depends on them. */
/**
 * The readable rollups. A supplier-keyed rollup counts only on the supplier_ref
 * schema: it must carry `supplier_ref` and supplier_disclosure its `supplier_id`.
 * A table still on an earlier shape is skipped, so those reads stay live.
 */
const openingSql = (timeoutMs: number) => {
  const names = [...DA_V3_ROLLUPS.map((r) => r.table), 'da_rollup_distinct', BUYER_GEOGRAPHY];
  const supplierKeyed = DA_V3_ROLLUPS.filter((r) => r.keys.includes('supplier')).map(
    (r) => r.table
  );
  const schema = `${DA_RELEASE_SCHEMA}.`;
  const hasColumn = (table: Sql, column: string) => sql`exists (
      select 1 from pg_attribute a
      where a.attrelid = ${table} and a.attname = ${column} and a.attnum > 0 and not a.attisdropped)`;
  // The read's settings and all it asks the catalogue, in ONE statement: each statement is a trip to
  // the database, on a connection others wait for. Catalogue only, each table and column looked up by
  // name, so nothing missing or not readable makes it fail. Never retain its answers across reads.
  // No JIT: the planner's join estimates through the barrier views run thousands of times too high,
  // so even a 30 ms read paid about 220 ms compiling (prod, 22 Nov; PROC-C4HN). The settings hold
  // from the next statement on.
  return sql<{
    disclosed_column: string;
    disclosure_readable: boolean;
    first_day_readable: boolean;
    readable_rollups: string[];
  }>`
    select set_config('statement_timeout', ${String(timeoutMs)}::text, true),
      set_config('jit', 'off', true),
      ${DISCLOSED_COLUMN_STATE_SQL} as disclosed_column,
      ${SUPPLIER_DISCLOSURE_READABLE_SQL} as disclosure_readable,
      ${FIRST_DAY_READABLE_SQL} as first_day_readable,
      array(select n from unnest(${names}::text[]) n
    where coalesce(has_table_privilege(to_regclass(${schema} || n), 'SELECT'), false)
      and (not (n = any(${supplierKeyed}::text[]))
           or (${hasColumn(sql`to_regclass(${schema} || n)`, 'supplier_ref')}
               and ${hasColumn(sql`to_regclass(${SUPPLIER_DISCLOSURE_NAME})`, 'supplier_id')}))) as readable_rollups`;
};

const openSnapshot = async (trx: Db, timeoutMs: number) => {
  const result = await openingSql(timeoutMs).execute(trx);
  const row = result.rows[0];
  const column = disclosedColumnOf(row?.disclosed_column);
  return {
    column,
    privacy: column !== 'denied' && row?.disclosure_readable === true,
    rollups: new Set(row?.readable_rollups),
    withFirstDay: row?.first_day_readable === true,
  };
};

/** `data_as_of` in epoch microseconds: digits, so a client can pin it as a build. */
const BUILD_ID_SQL = sql`(extract(epoch from max(data_as_of)) * 1000000)::bigint::text`;
const AS_OF_SQL = sql`to_char(max(data_as_of) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** What a snapshot opens on: its publication, its first served day, each only where it is needed. */
const openedReleaseSql = (withBuild: boolean, withFirstDay: boolean) =>
  sql<{ build_id: string | null; first_day: string | null }>`
    select ${withBuild ? BUILD_ID_SQL : sql`null::text`} as build_id,
           ${withFirstDay ? FIRST_DAY_SQL : sql`null::text`} as first_day
    from ${RELEASE}`;

/**
 * Filled by a read's snapshot: whether supplier_disclosure was readable (names possible), and the
 * D6 column's state it read under.
 */
interface ReadSeen {
  privacy: boolean;
  column?: DisclosedColumn;
}

const snapshot = async <T>(
  db: Db,
  timeoutMs: number,
  expectBuild: string | null,
  read: (ctx: Ctx) => Promise<Result<T, ApiError>>,
  seen?: ReadSeen,
  /** The read's supplier scope, if any: looked up in the names view in this snapshot. */
  supplierCode?: string
): Promise<Result<T, ApiError>> => {
  try {
    return await db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const { column, privacy, rollups, withFirstDay } = await openSnapshot(trx, timeoutMs);
        // The publication of this snapshot and its first served day, in one more.
        const release =
          expectBuild !== null || withFirstDay
            ? (await openedReleaseSql(expectBuild !== null, withFirstDay).execute(trx)).rows[0]
            : undefined;
        if (expectBuild !== null && release?.build_id !== expectBuild) return err(REPUBLISHED());
        if (seen !== undefined) {
          seen.privacy = privacy;
          seen.column = column;
        }
        // The same snapshot as the read, so the view and the facts are of one publication.
        const code = supplierCode === undefined ? undefined : withoutLeadingZeros(supplierCode);
        const cleared =
          code !== undefined && privacy && (await clearedSupplierCodes(trx, [code])).has(code)
            ? code
            : undefined;
        return read({
          trx,
          privacy,
          rollups,
          servedFrom: release?.first_day ?? DIRECT_PURCHASES_FROM,
          disclosedColumn: column === 'readable',
          ...(cleared !== undefined && { clearedSupplier: cleared }),
        });
      });
  } catch (error) {
    return err(readError(error));
  }
};

// ── facts: live rows or a publish-time rollup ───────────────────────────────

/** The buyer's attributed SIRUTA: administrative tier first, ONRC registered office second. */
const BUYER_SIRUTA = sql`coalesce(pe.territorial_siruta_code, areg.selected_uat_siruta_code)`;

/**
 * The buyer's place pinned to the DA publication (procurement_v3.da_buyer_geography,
 * built from GEO_JOIN in the publish transaction, like the rollups). When it is
 * readable the live reads join it, so live and rollup answers place a buyer the
 * same way; otherwise they join today's kernel geography.
 */
const BUYER_GEOGRAPHY = 'da_buyer_geography';
const PINNED_GEO_JOIN = sql`
  left join ${daV3Table(BUYER_GEOGRAPHY)} t
    on t.authority_cui = b.fiscal_code_clean and b.fiscal_code_status = 'valid'`;
const geoJoin = (ctx: Ctx): Sql => (ctx.rollups.has(BUYER_GEOGRAPHY) ? PINNED_GEO_JOIN : GEO_JOIN);

const GEO_JOIN = sql`
  left join core.public_entities pe
    on pe.cui = b.fiscal_code_clean and b.fiscal_code_status = 'valid'
  left join companies_v2.registrations areg
    on areg.cui = b.fiscal_code_clean and b.fiscal_code_status = 'valid'
   and pe.territorial_siruta_code is null
  left join core.territories t
    on t.territorial_siruta_code = ${BUYER_SIRUTA} and t.privacy_class = 'public'`;

/** The key columns a rollup carries (beyond month); `siruta` only through `LOCALITY_ROLLUP`. */
type RollupKey = 'authority' | 'supplier' | 'cpv' | 'county' | 'siruta';

/** A chosen rollup; `geo` reads the buyer's place from the pinned geography (`LOCALITY_ROLLUP`). */
interface ChosenRollup {
  readonly table: string;
  readonly keys: readonly RollupKey[];
  readonly geo?: true;
}

/**
 * The publish-time rollups (procurement_v3, built by the data platform in the
 * data_as_of transaction, so one snapshot sees facts and rollups of one
 * publication). Each row holds purchases, counted_purchases, counted_value and
 * symbolic_purchases for its keys and month; a supplier is an opaque
 * supplier_ref (supplier_privacy.supplier_id, 0 = withheld), never a code (NULL month = undated); every
 * purchase lands in exactly one row of each table, so every table sums to the
 * whole release. Smallest first: a read uses the first that covers it.
 */
export const DA_V3_ROLLUPS: readonly {
  readonly table: string;
  readonly keys: readonly RollupKey[];
}[] = [
  { table: 'da_rollup_county_month', keys: ['county'] },
  { table: 'da_rollup_cpv_month', keys: ['cpv'] },
  { table: 'da_rollup_authority_month', keys: ['authority'] },
  { table: 'da_rollup_county_cpv_month', keys: ['county', 'cpv'] },
  // A buyer's CPV breakdowns (owner, 23 Nov): live, they read every year of the buyer's purchases.
  { table: 'da_rollup_authority_cpv_month', keys: ['authority', 'cpv'] },
  { table: 'da_rollup_supplier_month', keys: ['supplier'] },
  { table: 'da_rollup_supplier_cpv_month', keys: ['supplier', 'cpv'] },
  { table: 'da_rollup_authority_supplier_month', keys: ['authority', 'supplier', 'county'] },
];
const DISTINCT_ROLLUP = 'da_rollup_distinct';

registerPreparedStatement('da_opening', openingSql(0));

/**
 * The buyer's locality (SIRUTA) as a rollup key, derived at read time (owner, 11 Dec 2026): the
 * buyer rollup joined to the pinned geography on the buyer code. The data platform builds the
 * county rollups the same way (county follows authority_cui through da_buyer_geography, in the
 * same publish), so a locality answer equals the live scan and its localities sum to the county
 * figures (prod, 11 Dec: all 4,602 county rows equal; GR and AR top 25 equal to live). Used only
 * by a read that needs the locality, so every other read keeps its rollup.
 */
const LOCALITY_ROLLUP: ChosenRollup = {
  table: 'da_rollup_authority_month',
  keys: ['authority', 'county', 'siruta'],
  geo: true,
};

/**
 * One county with one category, by buyer or by locality: the buyer × CPV rollup with the buyer's
 * place from the pinned geography, as `LOCALITY_ROLLUP` (`isCountyCategory` only).
 */
const COUNTY_CATEGORY_ROLLUP: ChosenRollup = {
  table: 'da_rollup_authority_cpv_month',
  keys: ['authority', 'cpv', 'county', 'siruta'],
  geo: true,
};

/**
 * One way of reading the facts. The live form counts purchase rows; a rollup
 * form sums the measures of pre-aggregated rows. Every aggregate a read emits
 * goes through these, so one compiler serves both and they cannot drift.
 */
interface Facts {
  /** The rollup table, or null for the live purchase rows. */
  readonly rollup: string | null;
  readonly from: Sql;
  /** The date column windows and buckets read (finalization_day, or the rollup month). */
  readonly day: Sql;
  /** The rows that count: a rollup's zeroed rows never do, nor a purchase that is not served yet. */
  readonly base: Sql;
  /** Purchases matching `pred`. */
  rows(pred: Sql): Sql;
  /** Counted purchases matching `pred`. */
  counted(pred: Sql): Sql;
  /** Whether a row holds a counted purchase (a rollup's row: at least one). */
  readonly hasCounted: Sql;
  /** Σ counted value of counted purchases matching `pred` (NULL when none summed). */
  money(pred: Sql): Sql;
  readonly authority: Sql;
  /** Rows of one buyer code. */
  authorityScope(code: string): Sql;
  /**
   * The supplier's key: public code, natural_person, or NULL (no supplier). Null on a bare
   * rollup: its rows carry an opaque supplier_ref, keyed only through `supplierRows`.
   */
  readonly supplierKey: Sql | null;
  /** True when the supplier is named under D6 (it has a public party row); live rows only. */
  readonly supplierNamed: Sql | null;
  /** Rows of one supplier code, only while it is public. */
  supplierScope(code: string): Sql;
  /** The category code the CPV levels are cut from. */
  readonly cpv: Sql;
  readonly county: Sql;
  readonly region: Sql;
  /** The buyer's locality (SIRUTA): live or `LOCALITY_ROLLUP` only; null on the other rollups. */
  readonly siruta: Sql | null;
}

/**
 * The purchases of one valid party code, as (source_name, party id) pairs. A supplier also needs
 * the D6 column once it exists (`gate`): a row that only shows its code is never a scope.
 */
const partyIds = (kind: 'buyer' | 'supplier', column: Sql, code: string, gate: Sql = sql``): Sql =>
  sql`(p.source_name, ${column}) in (select pp.source_name, pp.portal_party_id from ${PARTIES} pp
      where pp.party_kind = ${kind} and pp.fiscal_code_status = 'valid' and pp.fiscal_code_clean = ${code}${gate})`;

/** One party's rows, read id by id: its ids, and the column of the purchases that holds them. */
interface PartyRows {
  readonly ids: Sql;
  readonly column: Sql;
}

/** The distinct ids of one valid party code; its own (source, id) pairs are the scope's condition. */
const partyIdsOf = (kind: 'buyer' | 'supplier', code: string, gate: Sql = sql``): Sql =>
  sql`select distinct pp.portal_party_id from ${PARTIES} pp
      where pp.party_kind = ${kind} and pp.fiscal_code_status = 'valid'
        and pp.fiscal_code_clean = ${code}${gate}`;

/** Match each ID only within its own source. Both columns come from fixed SQL fragments. */
const partyIdsCondition = (keys: readonly PartyKey[], column: Sql): Sql => {
  const sources = [...new Set(keys.map((key) => key.source_name))];
  if (sources.length === 0) return sql`false`;
  return sql`(${sql.join(
    sources.map(
      (source) =>
        sql`(p.source_name = ${source} and ${column} = any(${keys
          .filter((key) => key.source_name === source)
          .map((key) => key.portal_party_id)}::text[]))`
    ),
    sql` or `
  )})`;
};

/**
 * The live rows. `pointReads` (a records page: a few rows by an index order) probes each row's
 * parties through fenced lateral subqueries; aggregates join the view plainly (see
 * `publicPartyLateral`), and only the parties they read (`joins`): `authority` and the buyer
 * geography read `b`; `supplierKey` and `supplierNamed` read `s`. Party scopes go by party ids
 * and read neither. A read that names an unjoined party fails on the missing alias, never
 * silently.
 */
const liveFacts = (ctx: Ctx, geo: boolean, pointReads: boolean, joins: PartyJoins): Facts => {
  const named = namedSupplierSql(ctx.privacy, ctx.disclosedColumn);
  return {
    rollup: null,
    from: sql`
  from ${PURCHASES} p
  ${purchaseParties(pointReads, joins, ctx.disclosedColumn)}
  ${geo ? geoJoin(ctx) : sql``}`,
    day: sql`p.finalization_day`,
    base: servedPurchase(ctx.servedFrom),
    rows: (pred) => sql`count(*) filter (where ${pred})`,
    counted: (pred) => sql`count(*) filter (where ${pred} and p.counted)`,
    hasCounted: sql`p.counted`,
    money: (pred) => sql`sum(p.counted_value) filter (where ${pred} and p.counted)`,
    authority: sql`case when b.fiscal_code_status = 'valid' then b.fiscal_code_clean end`,
    authorityScope: (code) =>
      ctx.buyerKeys?.code === code
        ? partyIdsCondition(ctx.buyerKeys.keys, sql`p.buyer_party_id`)
        : partyIds('buyer', sql`p.buyer_party_id`, code),
    // A withheld supplier has no public row: "no supplier" is the purchase's own null id.
    supplierKey: sql`case when p.supplier_party_id is null then null
        when ${named} then s.fiscal_code_clean
        else ${DA_V3_WITHHELD_SUPPLIER_KEY} end`,
    supplierNamed: named,
    // By party ids, so the planner reaches the purchases through the party index instead of
    // reading a year of purchases and filtering on the joined party row (measured 18 Nov). The
    // match IS the D6 test: before naming step 2b the view held a supplier row only for a
    // disclosed code; once it carries supplier_disclosed the subquery requires that column. It also
    // requires a valid status and an equal, non-null code on the same unique party key (no per-row
    // probe of `s`); with supplier_disclosure unreadable nothing matches.
    // PROC-DG0B: and only for the code the names view cleared in this snapshot.
    supplierScope: (code) =>
      ctx.privacy && ctx.clearedSupplier === code
        ? ctx.supplierKeys === undefined
          ? partyIds(
              'supplier',
              sql`p.supplier_party_id`,
              code,
              disclosedPartySql(ctx.disclosedColumn)
            )
          : partyIdsCondition(ctx.supplierKeys, sql`p.supplier_party_id`)
        : sql`false`,
    cpv: sql`p.category_code`,
    county: sql`t.county_code`,
    region: sql`t.region`,
    siruta: sql`t.territorial_siruta_code`,
  };
};

/**
 * A rollup's rows, never joined to a party: every scope predicate reads the rollup's own columns
 * (a supplier scope by its supplier_ref), and the supplier key exists only on `supplierRows`.
 * `geo` (`LOCALITY_ROLLUP`) joins the pinned geography on the rollup's buyer code and reads the
 * buyer's place from it; a buyer without a place (or a purchase without a valid buyer code) has
 * none, as live.
 */
const rollupFacts = (ctx: Ctx, table: string, keys: readonly RollupKey[], geo = false): Facts => {
  const withSupplier = keys.includes('supplier') && ctx.privacy;
  const place = geo
    ? {
        county: sql`g.county_code`,
        region: sql`g.region`,
        siruta: sql`g.territorial_siruta_code`,
      }
    : { county: sql`r.county_code`, region: sql`r.region`, siruta: null };
  return {
    rollup: table,
    from: geo
      ? sql`
  from ${daV3Table(table)} r
  left join ${daV3Table(BUYER_GEOGRAPHY)} g on g.authority_cui = r.authority_cui`
      : sql`
  from ${daV3Table(table)} r`,
    day: sql`r.month`,
    base: sql`r.purchases > 0`,
    rows: (pred) => sql`coalesce(sum(r.purchases) filter (where ${pred}), 0)`,
    counted: (pred) => sql`coalesce(sum(r.counted_purchases) filter (where ${pred}), 0)`,
    hasCounted: sql`r.counted_purchases > 0`,
    money: (pred) => sql`sum(r.counted_value) filter (where ${pred} and r.counted_purchases > 0)`,
    authority: sql`r.authority_cui`,
    authorityScope: (code) => sql`r.authority_cui = ${code}`,
    supplierKey: null,
    supplierNamed: null,
    // A public code's id, looked up once, so the scope uses the rollup's supplier_ref index. The
    // lookup IS the D6 test: the view holds the id only while the code is disclosed (both its
    // columns are unique in supplier_privacy, and its ids are positive identities).
    // PROC-DG0B: and only for the code the names view cleared in this snapshot.
    supplierScope: (code) =>
      withSupplier && ctx.clearedSupplier === code
        ? sql`r.supplier_ref > 0 and r.supplier_ref = (select sp.supplier_id from ${PRIVACY_TABLE} sp
            where sp.fiscal_code_clean = ${code})`
        : sql`false`,
    cpv: sql`r.cpv8`,
    ...place,
  };
};

/** Breakdown/facet key per dimension; null = the unknown bucket. */
const dimensionKey = (f: Facts, dimension: string): Result<Sql, ApiError> => {
  const cpv8 = sql`${f.cpv} ~ '^[0-9]{8}'`;
  const level = (digit: number, keep: number) =>
    sql`case when ${cpv8} and substr(${f.cpv}, ${sql.lit(digit)}, 1) <> '0' then left(${f.cpv}, ${sql.lit(keep)}) || ${'0'.repeat(8 - keep)} end`;
  switch (dimension) {
    case 'authority':
      return ok(f.authority);
    case 'supplier':
      return f.supplierKey === null
        ? err(databaseError('a rollup supplier key is read through supplierRows'))
        : ok(f.supplierKey);
    case 'cpvDivision':
      return ok(sql`case when ${f.cpv} ~ '^[0-9]{2}' then left(${f.cpv}, 2) end`);
    case 'cpvGroup':
      return ok(level(3, 3));
    case 'cpvClass':
      return ok(level(4, 4));
    case 'cpvCategory':
      return ok(level(5, 5));
    case 'cpvCode':
      return ok(sql`case when ${cpv8} then left(${f.cpv}, 8) end`);
    case 'buyerRegion':
      return ok(f.region);
    case 'buyerCounty':
      return ok(f.county);
    case 'buyerSiruta':
      return f.siruta === null ? err(databaseError('buyerSiruta has no rollup')) : ok(f.siruta);
    default:
      return err(
        invalidInput(
          `breakdown(${dimension}) is not available for direct acquisitions in release 1`,
          'dimension'
        )
      );
  }
};

const GEO_DIMENSIONS = new Set(['buyerRegion', 'buyerCounty', 'buyerSiruta']);

/** The rollup key a breakdown or distinct dimension needs (undefined: none can answer it). */
const DIMENSION_KEY: Readonly<Record<string, RollupKey>> = {
  authority: 'authority',
  supplier: 'supplier',
  cpvDivision: 'cpv',
  cpvGroup: 'cpv',
  cpvClass: 'cpv',
  cpvCategory: 'cpv',
  cpvCode: 'cpv',
  buyerRegion: 'county',
  buyerCounty: 'county',
  buyerSiruta: 'siruta',
};

/** Whether the scope holds a category, at any level. */
const hasCategory = (scope: AnalysisScope): boolean =>
  [scope.cpvDivision, scope.cpvGroup, scope.cpvClass, scope.cpvCategory, scope.cpvCode].some(
    (code) => code !== undefined
  );

/** The first day of the scope's window; null when it has no beginning. */
const windowStart = (scope: AnalysisScope): string | null =>
  scope.year !== undefined
    ? `${String(scope.year)}-01-01`
    : scope.from !== undefined
      ? `${scope.from}-01`
      : null;

/** What `isCountyCategory` may hold: one county, one category and a window. */
const COUNTY_CATEGORY_FIELDS: ReadonlySet<string> = new Set([
  'grain',
  'buyerCounty',
  'cpvDivision',
  'cpvGroup',
  'cpvClass',
  'cpvCategory',
  'cpvCode',
  'year',
  'from',
  'to',
]);

/**
 * One county with one category, in a period and with no other filter. The snapshot holds the
 * published places and the period begins on the first served day or later: there the monthly tables
 * and the purchases hold the same rows at the same places, so a part of the answer may come from
 * either (owner, 2 Jan 2027).
 */
const isCountyCategory = (ctx: Ctx, scope: AnalysisScope): boolean => {
  const start = windowStart(scope);
  return (
    ctx.rollups.has(BUYER_GEOGRAPHY) &&
    scope.buyerCounty !== undefined &&
    hasCategory(scope) &&
    start !== null &&
    start >= ctx.servedFrom &&
    Object.entries(scope).every(
      ([field, value]) => value === undefined || COUNTY_CATEGORY_FIELDS.has(field)
    )
  );
};

/**
 * The smallest rollup in this snapshot that covers the scope and the dimension,
 * or null (read live): value bounds have no rollup. A read that needs the locality uses
 * `LOCALITY_ROLLUP` when the buyer rollup and the pinned geography are both readable and it
 * needs nothing beyond a buyer code, a county or region, and the locality; otherwise it is live. One
 * county with one category, in a period, is also answered by buyer and by locality, from
 * `COUNTY_CATEGORY_ROLLUP`.
 */
const chooseRollup = (
  ctx: Ctx,
  scope: AnalysisScope,
  dimension: string | undefined
): ChosenRollup | null => {
  if (scope.valueMin !== undefined || scope.valueMax !== undefined) return null;
  const needs = new Set<RollupKey>();
  if (scope.buyerSiruta !== undefined) needs.add('siruta');
  if (scope.authorityCui !== undefined) needs.add('authority');
  if (scope.supplierCui !== undefined) needs.add('supplier');
  if (hasCategory(scope)) needs.add('cpv');
  if (scope.buyerRegion !== undefined || scope.buyerCounty !== undefined) needs.add('county');
  if (dimension !== undefined) {
    const key = DIMENSION_KEY[dimension];
    if (key === undefined) return null;
    needs.add(key);
  }
  const holds = (rollup: Pick<ChosenRollup, 'table' | 'keys'>): boolean =>
    ctx.rollups.has(rollup.table) && [...needs].every((key) => rollup.keys.includes(key));
  const placed =
    ctx.rollups.has(BUYER_GEOGRAPHY) && holds(LOCALITY_ROLLUP) ? LOCALITY_ROLLUP : null;
  const own = needs.has('siruta') ? placed : (DA_V3_ROLLUPS.find(holds) ?? null);
  return (
    own ??
    (isCountyCategory(ctx, scope) && holds(COUNTY_CATEGORY_ROLLUP) ? COUNTY_CATEGORY_ROLLUP : null)
  );
};

interface Compiled {
  readonly facts: Facts;
  /** Rows of the scope: dims AND (dated window OR undated). */
  readonly where: Sql;
  /** The dims alone, without the window (true when there are none). */
  readonly dims: Sql;
  /** The live rows join a party or the buyer's place: `from` is more than the purchases. */
  readonly joined: boolean;
  /** Rows that feed the dated (period) aggregates. */
  readonly dated: Sql;
  /** Rows without a day, those that are served. */
  readonly undated: Sql;
  readonly bounded: boolean;
}

/** Scope fields this source refuses outright (routing refuses them first). */
const REFUSED_SCOPE: readonly (readonly [keyof AnalysisScope, string])[] = [
  ['q', 'title search is not available for direct acquisitions: free text is withheld'],
  ['supplierRegion', 'supplier geography is not available for direct acquisitions'],
  ['supplierCounty', 'supplier geography is not available for direct acquisitions'],
  ['supplierSiruta', 'supplier geography is not available for direct acquisitions'],
  ['status', 'status is not available for direct acquisitions in release 1'],
  ['procedureType', 'direct acquisitions have no procedure type'],
  ['recordKind', 'record kind exists only on contracts'],
  ['frameworkRole', 'framework role exists only on contracts'],
];

const CPV_PREFIXES = [
  ['cpvGroup', 3],
  ['cpvClass', 4],
  ['cpvCategory', 5],
] as const;

/** The digit string right after a prefix of the same length (`45` → `46`); null after all nines. */
const nextPrefix = (prefix: string): string | null =>
  /^9+$/u.test(prefix) ? null : (BigInt(prefix) + 1n).toString().padStart(prefix.length, '0');

/**
 * A CPV prefix scope (`exact`: the `left()` test). A records page (`pointReads`, live rows) also
 * gets the same prefix as a range on `category_code`, which `da_purchases_category_code_idx`
 * serves with real statistics: `left()` has none, so the planner guessed 1,158 rows for CPV 45 in a
 * year (54,854 counted) and, for an 8-digit code under a value or date order, walked the whole
 * ordering index row by row until the 15 s timeout (prod, 26-27 Nov: 64 of 65 records timeouts).
 * Under the database's C collation (core/filters.ts; checked on prod, 27 Nov) every code that
 * starts with the prefix lies in [prefix, next), so the range only adds an index path; `left()`
 * stays for exactness. Aggregates (their plans were not measured with it) and rollups keep the
 * plain test.
 */
const cpvPrefix = (f: Facts, exact: Sql, prefix: string, pointReads: boolean): Sql => {
  if (!pointReads || f.rollup !== null || !/^\d+$/u.test(prefix)) return exact;
  const next = nextPrefix(prefix);
  return next === null
    ? sql`${f.cpv} >= ${prefix} and ${exact}`
    : sql`${f.cpv} >= ${prefix} and ${f.cpv} < ${next} and ${exact}`;
};

/** The scope's window over a date column (both bounds month-aligned). */
const windowOn = (day: Sql, scope: AnalysisScope): { dated: Sql; bounded: boolean } => {
  const start = windowStart(scope);
  const bounds: Sql[] = start === null ? [] : [sql`${day} >= ${start}::date`];
  if (scope.year !== undefined) {
    bounds.push(sql`${day} < ${`${String(scope.year + 1)}-01-01`}::date`);
  } else {
    if (scope.to !== undefined)
      bounds.push(sql`${day} < (${`${scope.to}-01`}::date + interval '1 month')`);
  }
  return bounds.length > 0
    ? { dated: sql`(${day} is not null and ${sql.join(bounds, sql` and `)})`, bounded: true }
    : { dated: sql`true`, bounded: false };
};

/** The code of a scope of one party and no other filter (`grain` only picks the source), else null. */
const onlyParty = (scope: AnalysisScope, party: 'supplierCui' | 'authorityCui'): string | null => {
  const code = scope[party];
  const alone = Object.entries(scope).every(
    ([field, value]) => value === undefined || field === party || field === 'grain'
  );
  return code !== undefined && alone ? withoutLeadingZeros(code) : null;
};

/**
 * Compile a scope over the facts that answer it: the smallest covering rollup,
 * or the live rows (`live` forces them: records list purchases).
 */
const compile = (
  ctx: Ctx,
  scope: AnalysisScope,
  dimension?: string,
  live = false,
  pointReads = false,
  // False for a read that names no party (a breakdown's or concentration's scope totals): neither
  // is joined, whatever the dimension (same rollup choice). A party is at most one row per purchase,
  // so leaving it out changes no count and no sum.
  readsParty = true
): Result<Compiled, ApiError> => {
  for (const [field, message] of REFUSED_SCOPE)
    if (scope[field] !== undefined) return err(invalidInput(message, field));
  const rollup = live ? null : chooseRollup(ctx, scope, dimension);
  const countyIds =
    rollup === null && ctx.countyKeys !== undefined && ctx.countyKeys.county === scope.buyerCounty
      ? partyIdsCondition(ctx.countyKeys.keys, sql`p.buyer_party_id`)
      : null;
  const geo =
    (dimension !== undefined && GEO_DIMENSIONS.has(dimension)) ||
    scope.buyerRegion !== undefined ||
    (scope.buyerCounty !== undefined && countyIds === null) ||
    scope.buyerSiruta !== undefined;
  // The parties the live aggregate reads: the buyer for its code or geography, the supplier
  // for its key. A records page (pointReads) probes both for each row it lists.
  const joins: PartyJoins = {
    buyer: pointReads || geo || (readsParty && dimension === 'authority'),
    supplier: pointReads || (readsParty && dimension === 'supplier'),
  };
  const f =
    rollup === null
      ? liveFacts(ctx, geo, pointReads, joins)
      : rollupFacts(ctx, rollup.table, rollup.keys, rollup.geo === true);
  // Every purchase of a window that begins on the first served day or later is served: there only
  // the rows without a day need the test, and the dated ones keep their index-only reads.
  const start = windowStart(scope);
  const servedWindow = rollup === null && start !== null && start >= ctx.servedFrom;
  const undated = servedWindow
    ? sql`(${f.day} is null and ${alwaysServedPurchase})`
    : sql`${f.day} is null`;
  const conds: Sql[] = servedWindow ? [] : [f.base];
  // Codes compare in the platform's form (no leading zeros); a legacy code still matches.
  if (scope.authorityCui !== undefined)
    conds.push(f.authorityScope(withoutLeadingZeros(scope.authorityCui)));
  if (scope.supplierCui !== undefined)
    conds.push(f.supplierScope(withoutLeadingZeros(scope.supplierCui)));
  if (scope.cpvDivision !== undefined)
    conds.push(
      cpvPrefix(f, sql`left(${f.cpv}, 2) = ${scope.cpvDivision}`, scope.cpvDivision, pointReads)
    );
  for (const [field, length] of CPV_PREFIXES) {
    const value = scope[field];
    if (value !== undefined) {
      const prefix = value.slice(0, length);
      conds.push(cpvPrefix(f, sql`left(${f.cpv}, ${length}) = ${prefix}`, prefix, pointReads));
    }
  }
  if (scope.cpvCode !== undefined)
    conds.push(cpvPrefix(f, sql`left(${f.cpv}, 8) = ${scope.cpvCode}`, scope.cpvCode, pointReads));
  if (scope.buyerRegion !== undefined) conds.push(sql`${f.region} = ${scope.buyerRegion}`);
  if (scope.buyerCounty !== undefined)
    conds.push(countyIds ?? sql`${f.county} = ${scope.buyerCounty}`);
  if (scope.buyerSiruta !== undefined) {
    if (f.siruta === null) return err(databaseError('a buyerSiruta scope has no rollup'));
    // SIRUTA codes are digits; anything else can never match.
    conds.push(
      /^\d{1,7}$/u.test(scope.buyerSiruta)
        ? sql`${f.siruta} = ${String(Number(scope.buyerSiruta))}`
        : sql`false`
    );
  }
  // Value bounds restrict the rows to counted purchases whose counted value is in range (live only).
  if (scope.valueMin !== undefined || scope.valueMax !== undefined) {
    conds.push(sql`p.counted`);
    if (scope.valueMin !== undefined)
      conds.push(sql`p.counted_value >= ${String(scope.valueMin)}::numeric`);
    if (scope.valueMax !== undefined)
      conds.push(sql`p.counted_value <= ${String(scope.valueMax)}::numeric`);
  }
  const dims = conds.length > 0 ? sql.join([...conds], sql` and `) : sql`true`;
  const { dated, bounded } = windowOn(f.day, scope);
  conds.push(sql`(${dated} or ${undated})`);
  const joined = rollup === null && (joins.buyer || joins.supplier || geo);
  return ok({
    facts: f,
    where: sql.join(conds, sql` and `),
    dims,
    joined,
    dated,
    undated,
    bounded,
  });
};

/**
 * The scope of a breakdown's or concentration's totals. They name no party, so they join none and
 * need no rollup that holds the dimension: for one county with one category they come from the
 * rollup that holds the scope, as the scope's own figures do.
 */
const compileTotals = (
  ctx: Ctx,
  scope: AnalysisScope,
  dimension: string
): Result<Compiled, ApiError> =>
  isCountyCategory(ctx, scope) && chooseRollup(ctx, scope, dimension) === null
    ? compile(ctx, scope)
    : compile(ctx, scope, dimension, false, false, false);

/** A scope of value bounds and at most a window (`grain` only picks the source; PROC-5AZG). */
const isValueWindowOnly = (scope: AnalysisScope): boolean =>
  (scope.valueMin !== undefined || scope.valueMax !== undefined) &&
  Object.entries(scope).every(
    ([field, value]) =>
      value === undefined || ['valueMin', 'valueMax', 'year', 'from', 'to', 'grain'].includes(field)
  );

/** The view joined to the whole release's per-supplier sums: one hash join over the view. */
const WHOLE_RELEASE_JOIN = sql`left join ${PRIVACY_TABLE} sv on sv.supplier_id = r.supplier_ref`;
/** The view probed once per sum (fenced, see `publicPartyLateral`): scoped or bucketed sums. */
const SUMS_PROBE = sql`left join lateral (select x.fiscal_code_clean from ${PRIVACY_TABLE} x
      where x.supplier_id = r.supplier_ref offset 0) sv on true`;

/** The rows a supplier-keyed aggregate groups: compiled facts with a supplier key. */
interface SupplierRows {
  readonly c: Compiled;
  readonly key: Sql;
  /** The bucket of each row (`supplierRows`'s `bucket` column, or the facts' own day). */
  readonly bucket: (bucket: SeriesBucket) => Sql;
}

/**
 * The rows a supplier-keyed aggregate (breakdown, concentration, distinct suppliers) groups.
 *
 * Live rows: as compiled, keyed per row. A rollup (PROC-C4HN): the rows matching `filter` are
 * summed per supplier_ref, and per `bucket` when given, FIRST; only those sums meet the D6 view.
 * Joining the view to every rollup row cost a merge join, or a probe per row (prod, 22 Nov:
 * all-years breakdown 6.4 s). Measured on prod per shape (22 Nov, EXPLAIN ANALYZE, JIT off):
 * the whole release's sums (no scope but a window, no bucket) take one hash join over the view
 * (all years 1.1 s, 2025 0.32 s; probing each sum 1.7 s and 0.57 s). Scoped or bucketed sums
 * probe the view per sum (an authority 33 ms against 63 ms; 2025 by quarter 0.7 s against 3.1 s,
 * where the join planned a merge over the rollup's whole key index).
 *
 * The sums keep the rollup's measure columns and alias, so the rollup's own measures read them
 * unchanged; they have no month (read buckets through `bucket`, never the facts' `day`). Every
 * row they keep matched `filter`, so the returned `where` and `dated` are `true`; `filter` must
 * hold `dated` whenever the caller's measures do (a group with no dated rows then never forms,
 * as `datedHaving` drops it).
 */
/**
 * A live read keyed by supplier joins the supplier side of the barrier view, which the planner
 * cannot key. Misestimating a scope as one row, it chose a nested loop that re-read the view's
 * whole supplier side (≈171k rows, each through the D6 and naming checks) per scope row: CPV ×
 * buyer-county × month supplier breakdowns and concentrations timed out at 15 s (Chronos dev,
 * 24 Nov). Without nested loops it hashes the view once: 0.9–5 s on the same scopes, up to a
 * county's year. For the rest of this read's own transaction only (like `jit = off`); a rollup
 * read never joins the view and keeps the planner's choice.
 */
const hashSupplierJoin = async (ctx: Ctx, c: Compiled): Promise<void> => {
  if (c.facts.rollup === null) await sql`set local enable_nestloop = off`.execute(ctx.trx);
};

/**
 * PROC-5AZG (owner, 6 Dec 2026): a live read keyed by supplier with a buyer code (a supplier
 * breakdown or concentration) binds the buyer's party ids, read first, like the records list
 * (PROC-NPT7). Without nested loops (`hashSupplierJoin`) the party-id subquery could not drive
 * `da_purchases_buyer_day_idx`, and the plan read every purchase of the window (prod, 5 Dec: 6-8 GiB
 * per statement; the largest buyer's 2025 cost 2.17M, against 17k with the ids bound). The keys
 * come from the same view, with the same condition, in the same snapshot as the subquery, so the
 * rows are the same; a code with no key matches nothing. Call it before `hashSupplierJoin`, so the
 * lookup keeps the planner's choice. A read a rollup answers needs no ids and reads none.
 */
const withBuyerKeys = async (ctx: Ctx, scope: AnalysisScope, dimension: string): Promise<Ctx> => {
  if (scope.authorityCui === undefined || chooseRollup(ctx, scope, dimension) !== null) return ctx;
  const code = withoutLeadingZeros(scope.authorityCui);
  const keys = await sql<PartyKey>`
    select pp.source_name, pp.portal_party_id from ${PARTIES} pp
    where pp.party_kind = 'buyer' and pp.fiscal_code_status = 'valid' and pp.fiscal_code_clean = ${code}
    order by 1, 2`.execute(ctx.trx);
  return { ...ctx, buyerKeys: { code, keys: keys.rows } };
};

/**
 * A supplier with a buyer territory, or with a CPV code where no monthly table holds the scope and
 * the dimension, is read from the purchases: by the supplier's party ids, looked up first. With one
 * buyer's code beside the category the planner starts from the smaller side: that stays its choice.
 * Bind only the keys the existing gate permits, after name clearance and before any
 * aggregate in this repeatable-read transaction. Other scopes retain their current plans.
 */
const withSupplierKeys = async (
  ctx: Ctx,
  scope: AnalysisScope,
  dimension?: string
): Promise<Ctx> => {
  const liveCategory =
    scope.authorityCui === undefined &&
    hasCategory(scope) &&
    chooseRollup(ctx, scope, dimension) === null;
  if (
    (scope.buyerSiruta === undefined && !liveCategory) ||
    scope.supplierCui === undefined ||
    !ctx.privacy ||
    ctx.clearedSupplier !== withoutLeadingZeros(scope.supplierCui)
  )
    return ctx;
  const keys = await sql<PartyKey>`
    select pp.source_name, pp.portal_party_id from ${PARTIES} pp
    where pp.party_kind = 'supplier' and pp.fiscal_code_status = 'valid'
      and pp.fiscal_code_clean = ${ctx.clearedSupplier}${disclosedPartySql(ctx.disclosedColumn)}
    order by 1, 2`.execute(ctx.trx);
  // The buyers join as one hash for the rest of this transaction (as `hashSupplierJoin`).
  if (scope.buyerSiruta === undefined) await sql`set local enable_nestloop = off`.execute(ctx.trx);
  return { ...ctx, supplierKeys: keys.rows };
};

/** What the scope of `withPairKeys` may hold: one buyer, one supplier and a window. */
const PAIR_FIELDS: ReadonlySet<string> = new Set([
  'grain',
  'authorityCui',
  'supplierCui',
  'year',
  'from',
  'to',
]);

/**
 * A records page of one buyer and one supplier, largest first, binds both sides' party ids, read
 * first, as `withBuyerKeys` does. With subqueries the page was read from the supplier's side alone:
 * every purchase of a national supplier in the window was fetched to keep the buyer's few (dev,
 * 31 Dec: 114,174 pages for the largest pair, 2,170 this way, and never more for smaller ones).
 * Bound, the planner reads the smaller side, or meets the indexes of both.
 * Largest first only: in date order bound ids can make the planner walk the table by day, which is
 * worse than the subqueries. Any other order or filter keeps them.
 * The supplier's ids are read only once the names view cleared its code; any other code keeps
 * matching nothing.
 */
const withPairKeys = async (ctx: Ctx, scope: AnalysisScope, sort: string): Promise<Ctx> => {
  if (
    sort !== 'value_desc' ||
    scope.authorityCui === undefined ||
    scope.supplierCui === undefined ||
    Object.entries(scope).some(
      ([field, value]) => value !== undefined && !PAIR_FIELDS.has(field)
    ) ||
    !ctx.privacy ||
    ctx.clearedSupplier !== withoutLeadingZeros(scope.supplierCui)
  )
    return ctx;
  const code = withoutLeadingZeros(scope.authorityCui);
  const keys = await sql<PartyKey & { readonly party_kind: string }>`
    select pp.party_kind, pp.source_name, pp.portal_party_id from ${PARTIES} pp
    where pp.party_kind = 'buyer' and pp.fiscal_code_status = 'valid' and pp.fiscal_code_clean = ${code}
    union all
    select pp.party_kind, pp.source_name, pp.portal_party_id from ${PARTIES} pp
    where pp.party_kind = 'supplier' and pp.fiscal_code_status = 'valid'
      and pp.fiscal_code_clean = ${ctx.clearedSupplier}${disclosedPartySql(ctx.disclosedColumn)}
    order by 1, 2, 3`.execute(ctx.trx);
  const of = (kind: string) => keys.rows.filter((key) => key.party_kind === kind);
  return { ...ctx, buyerKeys: { code, keys: of('buyer') }, supplierKeys: of('supplier') };
};

/**
 * One county with one category (`isCountyCategory`) where the purchases themselves are read: binds
 * the party ids of the county's buyers, read first, as `withBuyerKeys` does for one buyer. The
 * places come from the published geography and the ids from the same view, with the same condition,
 * in the same snapshot as the joins they stand for, so the rows are the same. The codes of the
 * county are read first, so the view is asked for them alone (dev, 2 Jan: 18 to 56 ms for 662 to
 * 2,267 ids, against 617 ms as a join). Call it before `hashSupplierJoin`, as `withBuyerKeys`.
 */
const withCountyKeys = async (ctx: Ctx, scope: AnalysisScope): Promise<Ctx> => {
  const county = scope.buyerCounty;
  if (county === undefined || !isCountyCategory(ctx, scope)) return ctx;
  const keys = await sql<PartyKey>`
    select pp.source_name, pp.portal_party_id from ${PARTIES} pp
    where pp.party_kind = 'buyer' and pp.fiscal_code_status = 'valid'
      and pp.fiscal_code_clean = any (array(
        select t.authority_cui from ${daV3Table(BUYER_GEOGRAPHY)} t where t.county_code = ${county}))
    order by 1, 2`.execute(ctx.trx);
  return { ...ctx, countyKeys: { county, keys: keys.rows } };
};

const supplierRows = (
  ctx: Ctx,
  scope: AnalysisScope,
  c: Compiled,
  filter: Sql,
  bucket?: SeriesBucket
): Result<SupplierRows, ApiError> => {
  const f = c.facts;
  if (f.rollup === null) {
    const key = dimensionKey(f, 'supplier');
    return key.isErr()
      ? err(key.error)
      : ok({ c, key: key.value, bucket: (b) => bucketOf(f.day, b) });
  }
  // supplier_ref is supplier_privacy.supplier_id (0 = withheld, NULL = no supplier); the code
  // comes from supplier_disclosure in this snapshot, only while it is disclosed (D6 on read).
  // Without that grant nothing is joined and every supplier is withheld (fails closed).
  const from = sql`
  from (select ${bucket === undefined ? sql`null::text` : bucketOf(sql`r.month`, bucket)} as bucket,
               r.supplier_ref,
               sum(r.purchases) as purchases,
               sum(r.counted_purchases) as counted_purchases,
               sum(r.counted_value) filter (where r.counted_purchases > 0) as counted_value
        ${f.from}
        where ${filter}
        group by 1, 2) r
  ${!ctx.privacy ? sql`` : bucket === undefined && windowOnly(scope) ? WHOLE_RELEASE_JOIN : SUMS_PROBE}`;
  return ok({
    c: { ...c, facts: { ...f, from }, where: sql`true`, dated: sql`true` },
    // `sv` exists only when joined: without the grant the key never names it.
    key: ctx.privacy
      ? sql`case when r.supplier_ref is null then null
        when r.supplier_ref > 0 and sv.fiscal_code_clean is not null then sv.fiscal_code_clean
        else ${DA_V3_WITHHELD_SUPPLIER_KEY} end`
      : sql`case when r.supplier_ref is null then null else ${DA_V3_WITHHELD_SUPPLIER_KEY} end`,
    bucket: () => sql`r.bucket`,
  });
};

// ── shared aggregates ────────────────────────────────────────────────────────

/**
 * Σ counted value over `pred`, NULL when no counted row matches (the null law).
 * Exact: no rounding before anything is summed or compared.
 */
const countedSum = (f: Facts, pred: Sql): Sql =>
  sql`case when ${f.counted(pred)} = 0 then null else (${f.money(pred)})::text end`;

interface StatsRow {
  rows: string;
  with_value: string;
  awarded: string | null;
  min_month: string | null;
  max_month: string | null;
  undated_count: string;
  undated_value: string | null;
}

const statsSelect = (c: Compiled): Sql => {
  const f = c.facts;
  const dayKnown = sql`${c.dated} and ${f.day} is not null`;
  const undated = sql`${f.day} is null`;
  return sql`
  (${f.rows(c.dated)})::text as rows,
  (${f.counted(c.dated)})::text as with_value,
  ${countedSum(f, c.dated)} as awarded,
  to_char(min(${f.day}) filter (where ${dayKnown}), 'YYYY-MM') as min_month,
  to_char(max(${f.day}) filter (where ${dayKnown}), 'YYYY-MM') as max_month,
  (${f.rows(undated)})::text as undated_count,
  ${countedSum(f, undated)} as undated_value`;
};

const toStats = (row: StatsRow | undefined): AnalysisStatsRead => ({
  rows: row?.rows ?? '0',
  withValue: row?.with_value ?? '0',
  withEstimated: '0',
  valueAwardedSum: row?.awarded ?? null,
  valueEstimatedSum: null,
  valueCeilingSum: null,
  valueModAdjustedSum: null,
  valueAwardedMatchedSum: null,
  minMonth: row?.min_month ?? null,
  maxMonth: row?.max_month ?? null,
  undatedCount: row?.undated_count ?? '0',
  undatedValueRon: row?.undated_value ?? null,
  valueWithheldAssociationSum: null,
});

/**
 * PROC-5AZG (owner, 6 Dec 2026): the stats of value bounds within a window, and no other filter,
 * read the dated and the undated rows apart. Read together (`dated or undated`), the plan ORed two
 * index scans and fetched every row in range from the heap (prod, 1-5 Dec: 1.6 GiB per call). Apart,
 * the dated part needs only `da_purchases_finalization_counted_value_idx` (finalization_day,
 * counted_value where counted), an index-only scan while the table's pages are all-visible. Every
 * row is counted with a value (the bounds require both), so the counts need no filter and read no
 * other column; the answer is the one `statsSelect` gives. Only for the purchases alone: totals
 * that join a party or the buyer's place (a breakdown by authority or geography) need the heap,
 * and would build the join twice.
 */
const readValueStats = async (ctx: Ctx, c: Compiled): Promise<AnalysisStatsRead> => {
  const f = c.facts;
  const result = await sql<StatsRow>`
    select d.n::text as rows, d.n::text as with_value,
           case when d.n = 0 then null else d.v::text end as awarded,
           to_char(d.lo, 'YYYY-MM') as min_month, to_char(d.hi, 'YYYY-MM') as max_month,
           u.n::text as undated_count, case when u.n = 0 then null else u.v::text end as undated_value
    from (select count(*) as n, sum(p.counted_value) as v, min(${f.day}) as lo, max(${f.day}) as hi
          ${f.from} where ${c.dims} and ${c.dated}) d,
         (select count(*) as n, sum(p.counted_value) as v
          ${f.from} where ${c.dims} and ${c.undated}) u`.execute(ctx.trx);
  return toStats(result.rows[0]);
};

const readStats = async (
  ctx: Ctx,
  c: Compiled,
  scope: AnalysisScope
): Promise<AnalysisStatsRead> => {
  if (c.bounded && c.facts.rollup === null && !c.joined && isValueWindowOnly(scope))
    return readValueStats(ctx, c);
  const result = await sql<StatsRow>`
    select ${statsSelect(c)} ${c.facts.from} where ${c.where}`.execute(ctx.trx);
  return toStats(result.rows[0]);
};

const bucketOf = (day: Sql, bucket: SeriesBucket): Sql =>
  ({
    month: sql`to_char(${day}, 'YYYY-MM')`,
    quarter: sql`to_char(${day}, 'YYYY') || '-Q' || extract(quarter from ${day})::int::text`,
    year: sql`to_char(${day}, 'YYYY')`,
  })[bucket];

const datedHaving = (c: Compiled): Sql =>
  c.bounded ? sql`having ${c.facts.rows(c.dated)} > 0` : sql``;

/** A bucket's counted money, exact; '0.00' when none (the ClickHouse bucket convention). */
const bucketSum = (f: Facts, pred: Sql): Sql => sql`coalesce((${f.money(pred)})::text, '0.00')`;

/** Exact decimal text for the breakdown's `other` remainder: totals − top − unknown. */
const minus = (total: string | null, parts: readonly string[]): string =>
  parts.reduce((acc, part) => acc.minus(part), new Decimal(total ?? '0')).toFixed();

const UNFILTERED = (scope: AnalysisScope): boolean =>
  scope.authorityCui === undefined && scope.supplierCui === undefined;

/** The scope selects nothing but a window: the whole release. */
const windowOnly = (scope: AnalysisScope): boolean =>
  scope.authorityCui === undefined &&
  scope.supplierCui === undefined &&
  scope.cpvDivision === undefined &&
  scope.cpvGroup === undefined &&
  scope.cpvClass === undefined &&
  scope.cpvCategory === undefined &&
  scope.cpvCode === undefined &&
  scope.buyerRegion === undefined &&
  scope.buyerCounty === undefined &&
  scope.buyerSiruta === undefined &&
  scope.valueMin === undefined &&
  scope.valueMax === undefined;

/** The window lines up with whole buckets (a month window cannot use a year's distinct count). */
const windowAligned = (scope: AnalysisScope, bucket: SeriesBucket): boolean => {
  if (bucket === 'month' || scope.year !== undefined) return true;
  // A quarter window starts on a quarter's first month and ends on a quarter's last (PROC-YP8P).
  const [starts, ends] =
    bucket === 'year'
      ? [['01'], ['12']]
      : [
          ['01', '04', '07', '10'],
          ['03', '06', '09', '12'],
        ];
  return (
    (scope.from === undefined ||
      starts.some((month) => scope.from?.endsWith(`-${month}`) === true)) &&
    (scope.to === undefined || ends.some((month) => scope.to?.endsWith(`-${month}`) === true))
  );
};

/**
 * Whether this publication's distinct rollup holds quarter rows (PROC-YP8P; a publication built
 * before them holds none, so quarters are counted from the facts as before). Same snapshot.
 */
const hasQuarterDistincts = async (ctx: Ctx): Promise<boolean> => {
  const result = await sql<{ present: boolean }>`
    select exists (
      select 1 from ${daV3Table(DISTINCT_ROLLUP)} d where d.bucket_kind = 'quarter'
    ) as present`.execute(ctx.trx);
  return result.rows[0]?.present === true;
};

/** The quality columns the data platform computes into da_release at publish. */
interface QualityRow {
  total: string;
  dated: string;
  counted: string;
  accepted: string;
  with_cpv: string;
  with_geo: string;
  money: string | null;
  money_dated: string | null;
  money_geo: string | null;
}

const QUALITY_COLUMNS = [
  'rows',
  'dated',
  'counted',
  'accepted',
  'with_cpv',
  'with_geo',
  'money',
  'money_dated',
  'money_geo',
] as const;

/**
 * The publication's quality figures from da_release when the platform computes
 * them at publish (all nine columns readable); null: measure them live.
 */
const readPublishedQuality = async (ctx: Ctx): Promise<{ rows: QualityRow[] } | null> => {
  const present = await sql<{ n: string }>`
    select count(*)::text as n from pg_attribute
    where attrelid = to_regclass(${`${DA_RELEASE_SCHEMA}.da_release`})
      and attname = any(${[...QUALITY_COLUMNS]}::text[]) and not attisdropped
      and has_column_privilege(attrelid, attname, 'SELECT')`.execute(ctx.trx);
  if (Number(present.rows[0]?.n ?? '0') !== QUALITY_COLUMNS.length) return null;
  const result = await sql<QualityRow>`
    select r.rows::text as total, r.dated::text as dated, r.counted::text as counted,
           r.accepted::text as accepted, r.with_cpv::text as with_cpv, r.with_geo::text as with_geo,
           r.money::text as money, r.money_dated::text as money_dated, r.money_geo::text as money_geo
    from ${RELEASE} r
    where r.data_as_of = (select max(data_as_of) from ${RELEASE})`.execute(ctx.trx);
  const row = result.rows[0];
  // A partial payload (any figure NULL) is not a measurement: measure live instead.
  if (result.rows.length !== 1 || row === undefined) return null;
  return Object.values(row).every((value) => value !== null) ? { rows: result.rows } : null;
};

interface RecordRow {
  id: string;
  date: string | null;
  authority_cui: string | null;
  /** The buyer's stored code whatever its status: the name mask's lookup only, never served. */
  authority_code: string | null;
  authority_name: string | null;
  supplier_cui: string | null;
  /** `undisclosed`: naming step 2b, the code is shown without D6 disclosing it (row level only). */
  supplier_display_kind: 'company' | 'undisclosed' | 'natural_person' | null;
  value_ron: string | null;
  status: string | null;
  cpv_code: string | null;
  cpv_label: string | null;
}

/**
 * A records row's supplier as served: a supplier D6 discloses takes its naming
 * (`core/supplier-naming.ts`); one whose code the names view may not show is
 * served like a withheld supplier (no code, no name).
 */
const recordSupplier = (
  cui: string | null,
  kind: RecordRow['supplier_display_kind'],
  names: ReadonlyMap<string, SupplierNaming>
): {
  cui: string | null;
  name: string | null;
  kind: ServedSupplierKind | 'natural_person' | null;
} => {
  if (kind === null) return { cui: null, name: null, kind: null };
  const withheld = { cui: null, name: null, kind: 'natural_person' } as const;
  if (cui === null) return withheld;
  if (kind === 'company') {
    const naming = names.get(cui) ?? { kind: 'code_only', name: null };
    if (naming.kind === 'hidden') return withheld;
    return { cui, name: servedSupplierName(naming), kind: naming.kind };
  }
  if (kind === 'undisclosed' && !isWithheldOrganizationIdentifier(cui)) {
    // Without a view row that shows the code, or before the grant: withheld (core rule).
    const naming = undisclosedNaming(names.get(cui) ?? { kind: 'hidden', name: null });
    if (naming.kind !== 'person_masked' && naming.kind !== 'code_only') return withheld;
    return { cui, name: servedSupplierName(naming), kind: naming.kind };
  }
  return withheld;
};

/** SQLSTATE 42501 (insufficient privilege), as the names lookup keeps it. */
const isPermissionDenied = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === '42501';

// ── the source ───────────────────────────────────────────────────────────────

/**
 * @param naturalPersonForms the kernel's registry forms (PROC-DNZ3): the records page serves a
 *   natural-person form's party name masked, and is the error when they cannot be read.
 */
export const makeDaV3AnalysisSource = (
  db: Db,
  naturalPersonForms: NaturalPersonFormRepo,
  logger?: Logger
): DaV3AnalysisSource => {
  const qualityByBuild = new Map<string, Promise<Result<GrainQualityVerdict, ApiError>>>();
  let cacheBuild: string | null = null;
  const cache = new Map<string, Result<unknown, ApiError>>();

  /** Unfiltered (no authority/supplier) answers are cached per publication; others run live. */
  /**
   * The publication and privacy state RIGHT NOW, in ONE statement (a publish
   * cannot fall between the two): whether `build` is still the current build,
   * whether supplier_disclosure is readable, and the D6 column's state (D6 is
   * readable only when that column is not denied). Unreadable on error.
   */
  const probeNow = async (
    build: string
  ): Promise<{ current: boolean; privacy: boolean; column: DisclosedColumn; failed: boolean }> => {
    try {
      const probe = await sql<{
        build_id: string | null;
        privacy: boolean | null;
        disclosed_column: string | null;
      }>`
        select ${BUILD_ID_SQL} as build_id,
               ${SUPPLIER_DISCLOSURE_READABLE_SQL} as privacy,
               ${DISCLOSED_COLUMN_STATE_SQL} as disclosed_column
        from ${RELEASE}`.execute(db);
      const row = probe.rows[0];
      const column = disclosedColumnOf(row?.disclosed_column);
      // D6 is readable only with the grant and a gate column that is absent or readable.
      return {
        current: row?.build_id === build,
        privacy: row?.privacy === true && column !== 'denied',
        column,
        failed: false,
      };
    } catch {
      // The probe itself failed (a revoked release grant, for one): a grant fault in the logs.
      return { current: false, privacy: false, column: 'denied', failed: true };
    }
  };

  /**
   * An entry is reused, and stored, only while the build is current and D6 is
   * readable, checked before the lookup AND after the fill; it answers only under
   * the D6 column state it was read with (returned here, part of the key).
   */
  const cacheable = async (build: string): Promise<DisclosedColumn | null> => {
    const now = await probeNow(build);
    return now.current && now.privacy ? now.column : null;
  };

  /**
   * A read not served from the cache is answered only if, after it, its build is
   * STILL current and, when it could name suppliers, supplier_disclosure is still
   * readable (a revoked grant withholds everyone). Otherwise the caller repeats
   * the request: rows and a disclosureKey the server already knows are stale are
   * never returned.
   */
  const settled = async <T>(
    build: string,
    result: Result<T, ApiError>,
    seen: ReadSeen,
    joined = false
  ): Promise<Result<T, ApiError>> => {
    if (result.isErr()) return result;
    const now = await probeNow(build);
    // A read that began before this request saw the gate as it was then: a grant that came back in
    // between would have this request answered with everything withheld.
    if (joined && now.privacy && !seen.privacy) return err(REPUBLISHED());
    // A D6 column that appeared, went or changed grant during the read: repeat the request.
    const sameColumn = seen.column === undefined || seen.column === now.column;
    if (now.failed) return err(REPUBLISHED('not_readable'));
    if (!now.current) return err(REPUBLISHED());
    if ((now.privacy || !seen.privacy) && sameColumn) return result;
    return err(
      REPUBLISHED(
        now.column === 'denied' || (seen.privacy && !now.privacy) ? 'not_readable' : 'republished'
      )
    );
  };

  /** Fills in flight, keyed like the cache: identical concurrent misses share one read. */
  const filling = new Map<string, Promise<Result<unknown, ApiError>>>();

  /** Buyers' reads in flight, by question: nothing is kept once one has ended. */
  const reading = new Map<string, Promise<{ result: Result<unknown, ApiError>; seen: ReadSeen }>>();

  /**
   * A question about one buyer: equal ones that arrive while it is being read share that one read,
   * and each is settled by itself (the publication and the gate as they are after it). Many readers
   * of one address ask the same thing within seconds. Never with a supplier in the scope: its code
   * is cleared inside the read, and a clearance withdrawn meanwhile must reach every later request.
   */
  const sharedRead = async <T>(
    build: string,
    question: string,
    load: (seen: ReadSeen) => Promise<Result<T, ApiError>>
  ): Promise<Result<T, ApiError>> => {
    let read = reading.get(question);
    const joined = read !== undefined;
    if (read === undefined) {
      const seen: ReadSeen = { privacy: false };
      read = load(seen)
        .then((result) => ({ result, seen }))
        .finally(() => reading.delete(question));
      reading.set(question, read);
    }
    const { result, seen } = await read;
    return settled(build, result as Result<T, ApiError>, seen, joined);
  };

  const cached = async <T>(
    build: string,
    scope: AnalysisScope,
    key: unknown,
    load: (seen: ReadSeen) => Promise<Result<T, ApiError>>
  ): Promise<Result<T, ApiError>> => {
    if (scope.supplierCui === undefined && !UNFILTERED(scope))
      return sharedRead(build, JSON.stringify([build, key, scope]), load);
    const seen: ReadSeen = { privacy: false };
    if (!UNFILTERED(scope)) return settled(build, await load(seen), seen);
    const column = await cacheable(build);
    if (column === null) return settled(build, await load(seen), seen);
    if (cacheBuild !== build) {
      cache.clear();
      filling.clear();
      cacheBuild = build;
    }
    // The build and the D6 column's state are part of the key: an entry can only answer its own
    // publication under the gate it was read with.
    const cacheKey = JSON.stringify([build, column, key, scope]);
    const hit = cache.get(cacheKey);
    if (hit !== undefined) return hit as Result<T, ApiError>;
    const joined = filling.get(cacheKey);
    if (joined !== undefined) return (await joined) as Result<T, ApiError>;
    const fill = (async (): Promise<Result<unknown, ApiError>> => {
      const result = await load(seen);
      if (result.isErr()) return result;
      // Kept AND returned only if this build is still the cache's and still current and
      // readable. A fill that a publish overtook is neither kept nor served: its rows
      // and its disclosureKey belong to a publication the server now knows is stale
      // (another request may already have served the newer one), so the caller is
      // told to repeat the request. A re-read here cannot help: the request's build
      // and disclosureKey were fixed before this read.
      if (cacheBuild !== build) return err(REPUBLISHED());
      const after = await probeNow(build);
      const stillCacheable = after.current && after.privacy ? after.column : null;
      if (seen.column !== column || stillCacheable !== column)
        // D6 lost or denied during the fill is a grant fault; a moved build or column a republish.
        return err(
          REPUBLISHED(
            after.failed || after.column === 'denied' || (after.current && !after.privacy)
              ? 'not_readable'
              : 'republished'
          )
        );
      if (cache.size >= CACHE_MAX_ENTRIES) {
        const oldest = cache.keys().next();
        if (oldest.done !== true) cache.delete(oldest.value);
      }
      cache.set(cacheKey, result);
      return result;
    })();
    filling.set(cacheKey, fill);
    try {
      return (await fill) as Result<T, ApiError>;
    } finally {
      if (filling.get(cacheKey) === fill) filling.delete(cacheKey);
    }
  };

  /** Coverage measured from procurement_v3 once per publication (row share and counted-money share). */
  const measureQuality = (build: string): Promise<Result<GrainQualityVerdict, ApiError>> => {
    const known = qualityByBuild.get(build);
    if (known !== undefined) return known;
    const promise = snapshot(db, QUALITY_TIMEOUT_MS, build, async (ctx) => {
      const precomputed = await readPublishedQuality(ctx);
      const result =
        precomputed ??
        (await sql<{
          total: string;
          dated: string;
          counted: string;
          accepted: string;
          with_cpv: string;
          with_geo: string;
          money: string | null;
          money_dated: string | null;
          money_geo: string | null;
        }>`
        with per_buyer as (
          select p.source_name, p.buyer_party_id,
                 count(*) as n,
                 count(*) filter (where p.finalization_day is not null) as dated,
                 count(*) filter (where p.counted) as counted,
                 count(*) filter (where p.outcome = 'accepted') as accepted,
                 count(*) filter (where p.category_code ~ '^[0-9]{2}') as with_cpv,
                 coalesce(sum(p.counted_value) filter (where p.counted), 0) as money,
                 coalesce(sum(p.counted_value) filter (where p.counted and p.finalization_day is not null), 0) as money_dated
          from ${PURCHASES} p
          where ${servedPurchase(ctx.servedFrom)}
          group by p.source_name, p.buyer_party_id
        )
        select sum(pb.n)::text as total, sum(pb.dated)::text as dated,
               sum(pb.counted)::text as counted, sum(pb.accepted)::text as accepted,
               sum(pb.with_cpv)::text as with_cpv,
               coalesce(sum(pb.n) filter (where t.territorial_siruta_code is not null), 0)::text as with_geo,
               sum(pb.money)::text as money, sum(pb.money_dated)::text as money_dated,
               coalesce(sum(pb.money) filter (where t.territorial_siruta_code is not null), 0)::text as money_geo
        from per_buyer pb
        left join ${PARTIES} b
          on b.source_name = pb.source_name and b.party_kind = 'buyer'
         and b.portal_party_id = pb.buyer_party_id
        ${geoJoin(ctx)}`.execute(ctx.trx));
      const row = result.rows[0];
      const total = new Decimal(row?.total ?? '0');
      const ratio = (part: string | null | undefined, whole: Decimal): number =>
        whole.isZero() ? 0 : new Decimal(part ?? '0').div(whole).toDecimalPlaces(4).toNumber();
      const money = new Decimal(row?.money ?? '0');
      const date = ratio(row?.dated, total);
      const geo = ratio(row?.with_geo, total);
      const cls = (coverage: number): 'allow' | 'degraded' | 'abstain' =>
        coverage >= BASIS_ALLOW_FLOOR
          ? 'allow'
          : coverage >= COUNT_TIME_DEGRADE_FLOOR
            ? 'degraded'
            : 'abstain';
      return ok({
        coverage: {
          date,
          // Informational: counted share of accepted purchases (a value not confirmed is not counted).
          value: ratio(row?.counted, new Decimal(row?.accepted ?? '0')),
          geo,
          cpv: ratio(row?.with_cpv, total),
        },
        coverage_money: {
          date: ratio(row?.money_dated, money),
          geo: ratio(row?.money_geo, money),
        },
        // Money is the data platform's counted value: which purchases count is the
        // platform's reviewed rule, so the counted sum is served, never gated on coverage.
        classes: { spend: 'allow', time: cls(date), geo: cls(geo) },
      } satisfies GrainQualityVerdict);
    }).then((result) => {
      if (result.isErr()) {
        qualityByBuild.delete(build);
        logger?.warn(
          { build, error: result.error.message },
          'direct-acquisition quality read failed'
        );
      }
      return result;
    });
    qualityByBuild.set(build, promise);
    return promise;
  };

  const generation: DaV3AnalysisSource['generation'] = async () => {
    const release = await snapshot(db, STATEMENT_TIMEOUT_MS, null, async (ctx) => {
      const result = await sql<{ build_id: string | null; as_of: string | null }>`
        select ${BUILD_ID_SQL} as build_id, ${AS_OF_SQL} as as_of from ${RELEASE}`.execute(ctx.trx);
      const row = result.rows[0];
      return ok(row === undefined ? null : { ...row, privacy: ctx.privacy });
    });
    if (release.isErr()) return err(release.error);
    const build = release.value?.build_id ?? null;
    if (build === null || release.value?.as_of == null) return ok(null);
    const quality = await measureQuality(build);
    return ok({
      buildId: build,
      publishedAt: release.value.as_of,
      matrixHash: null,
      // No verdict when coverage could not be measured: time/geo/money then abstain (fail closed).
      quality: quality.isOk() ? { direct_acquisition: quality.value } : {},
      capabilities: DA_V3_CAPABILITIES,
      // supplier_disclosure publishes in the same transaction as the facts (one data_as_of).
      disclosureKey: release.value.privacy ? release.value.as_of : 'unavailable',
      notes: [DA_V3_VALUE_NOTE],
    });
  };

  const statsFor: DaV3AnalysisSource['statsFor'] = (_route, scope, gen) =>
    cached(gen.buildId, scope, ['stats'], (seen) =>
      snapshot(
        db,
        STATEMENT_TIMEOUT_MS,
        gen.buildId,
        async (snap) => {
          const ctx = await withSupplierKeys(snap, scope);
          const c = compile(ctx, scope);
          if (c.isErr()) return err(c.error);
          return ok(await readStats(ctx, c.value, scope));
        },
        seen,
        scope.supplierCui
      )
    );

  const seriesFor: DaV3AnalysisSource['seriesFor'] = (_route, scope, gen, measure) =>
    cached(gen.buildId, scope, ['series', measure], (seen) =>
      snapshot(
        db,
        STATEMENT_TIMEOUT_MS,
        gen.buildId,
        async (snap) => {
          const ctx = await withSupplierKeys(snap, scope);
          const c = compile(ctx, scope);
          if (c.isErr()) return err(c.error);
          const f = c.value.facts;
          const dated = sql`${f.day} is not null`;
          const valueOf: Partial<Record<MeasureId, Sql>> = {
            recordCount: sql`(${f.rows(dated)})::text`,
            withValueCount: sql`(${f.counted(dated)})::text`,
            valueAwardedSum: countedSum(f, dated),
          };
          const value = valueOf[measure];
          if (value === undefined)
            return err(
              invalidInput(
                `series measure '${measure}' is not served for direct acquisitions`,
                'measure'
              )
            );
          const result = await sql<{
            month: string | null;
            value: string | null;
            record_count: string;
            with_value: string;
            awarded: string | null;
          }>`
          select ${bucketOf(f.day, 'month')} as month,
                 ${value} as value,
                 (${f.rows(sql`true`)})::text as record_count,
                 (${f.counted(sql`true`)})::text as with_value,
                 ${countedSum(f, sql`true`)} as awarded
          ${f.from}
          where ${c.value.where}
          group by 1
          order by 1 asc nulls last`.execute(ctx.trx);
          return ok(
            result.rows.map((row) => ({
              month: row.month,
              value: row.value,
              recordCount: row.record_count,
              withValue: row.with_value,
              valueAwardedSum: row.awarded,
            }))
          );
        },
        seen,
        scope.supplierCui
      )
    );

  /**
   * The whole release's distinct counts per month or year, from the publish-time
   * distinct rollup: every withheld supplier is one supplier (as live), so the
   * supplier count is the public suppliers plus one when any is withheld. The
   * per-bucket counts and money come from the smallest rollup.
   */
  const distinctFromRollup = async (
    ctx: Ctx,
    c: Compiled,
    scope: AnalysisScope,
    key: 'authority' | 'supplier',
    bucket: SeriesBucket
  ) => {
    const day = sql`d.bucket`;
    const value =
      key === 'authority'
        ? sql`d.distinct_authorities`
        : ctx.privacy
          ? sql`d.distinct_public_suppliers + case when d.has_withheld then 1 else 0 end`
          : // Unreadable privacy: every supplier is withheld, so at most one.
            sql`case when d.distinct_public_suppliers > 0 or d.has_withheld then 1 else 0 end`;
    const counts = await sql<{
      bucket: string | null;
      record_count: string;
      with_value: string;
      awarded: string | null;
    }>`
      select ${bucketOf(c.facts.day, bucket)} as bucket,
             (${c.facts.rows(sql`true`)})::text as record_count,
             (${c.facts.counted(sql`true`)})::text as with_value,
             ${countedSum(c.facts, sql`true`)} as awarded
      ${c.facts.from}
      where ${c.where}
      group by 1`.execute(ctx.trx);
    const distinct = await sql<{ bucket: string; value: string }>`
      select ${bucketOf(day, bucket)} as bucket, (${value})::text as value
      from ${daV3Table(DISTINCT_ROLLUP)} d
      where d.bucket_kind = ${bucket} and ${windowOn(day, scope).dated}`.execute(ctx.trx);
    const byBucket = new Map(distinct.rows.map((row) => [row.bucket, row.value]));
    return counts.rows
      .map((row) => ({
        bucket: row.bucket,
        // The undated bucket's distinct count is never served (only its counts are).
        value: row.bucket === null ? '0' : (byBucket.get(row.bucket) ?? '0'),
        recordCount: row.record_count,
        withValue: row.with_value,
        valueAwardedSum: row.awarded,
      }))
      .sort((a, b) =>
        a.bucket === null ? 1 : b.bucket === null ? -1 : a.bucket.localeCompare(b.bucket)
      );
  };

  const distinctSeriesFor: DaV3AnalysisSource['distinctSeriesFor'] = (
    _route,
    scope,
    gen,
    key,
    bucket,
    counted
  ) =>
    cached(gen.buildId, scope, ['distinct', key, bucket, counted], (seen) =>
      snapshot(
        db,
        STATEMENT_TIMEOUT_MS,
        gen.buildId,
        async (snap) => {
          const dimension = key === 'supplier' ? 'supplier' : 'authority';
          const ctx = await withSupplierKeys(snap, scope, dimension);
          // The stored counts of the whole release are over every record, never the counted ones.
          if (
            !counted &&
            windowOnly(scope) &&
            windowAligned(scope, bucket) &&
            ctx.rollups.has(DISTINCT_ROLLUP) &&
            (bucket !== 'quarter' || (await hasQuarterDistincts(ctx)))
          ) {
            const whole = compile(ctx, scope);
            if (whole.isErr()) return err(whole.error);
            if (whole.value.facts.rollup !== null)
              return ok(await distinctFromRollup(ctx, whole.value, scope, dimension, bucket));
          }
          const compiled = compile(ctx, scope, dimension);
          if (compiled.isErr()) return err(compiled.error);
          const scoped = compiled.value;
          if (dimension === 'supplier') await hashSupplierJoin(ctx, scoped);
          const grouped =
            dimension === 'supplier'
              ? supplierRows(ctx, scope, scoped, scoped.where, bucket)
              : dimensionKey(scoped.facts, dimension).map((key) => ({
                  c: scoped,
                  key,
                  bucket: (b: SeriesBucket) => bucketOf(scoped.facts.day, b),
                }));
          if (grouped.isErr()) return err(grouped.error);
          const { c, key: keyExpr } = grouped.value;
          const f = c.facts;
          const counting = counted ? sql`case when ${f.hasCounted} then ${keyExpr} end` : keyExpr;
          const result = await sql<{
            bucket: string | null;
            value: string;
            record_count: string;
            with_value: string;
            awarded: string | null;
          }>`
          select ${grouped.value.bucket(bucket)} as bucket,
                 count(distinct ${counting})::text as value,
                 (${f.rows(sql`true`)})::text as record_count,
                 (${f.counted(sql`true`)})::text as with_value,
                 ${countedSum(f, sql`true`)} as awarded
          ${f.from}
          where ${c.where}
          group by 1
          order by 1 asc nulls last`.execute(ctx.trx);
          return ok(
            result.rows.map((row) => ({
              bucket: row.bucket,
              // The undated bucket's distinct count is never served; one placeholder on both paths.
              value: row.bucket === null ? '0' : row.value,
              recordCount: row.record_count,
              withValue: row.with_value,
              valueAwardedSum: row.awarded,
            }))
          );
        },
        seen,
        scope.supplierCui
      )
    );

  const breakdownFor: DaV3AnalysisSource['breakdownFor'] = (
    _route,
    scope,
    gen,
    dimension,
    topN,
    rankBy
  ) =>
    cached(gen.buildId, scope, ['breakdown', dimension, topN, rankBy], (seen) =>
      snapshot(
        db,
        STATEMENT_TIMEOUT_MS,
        gen.buildId,
        async (snap) => {
          const scopedKeys = await withSupplierKeys(snap, scope, dimension);
          const ctx =
            dimension === 'supplier'
              ? await withCountyKeys(await withBuyerKeys(scopedKeys, scope, dimension), scope)
              : scopedKeys;
          const compiled = compile(ctx, scope, dimension);
          if (compiled.isErr()) return err(compiled.error);
          const scoped = compiled.value;
          if (dimension === 'supplier') await hashSupplierJoin(ctx, scoped);
          // A supplier breakdown groups supplierRows (on a rollup: summed per supplier first).
          const grouped =
            dimension === 'supplier'
              ? supplierRows(ctx, scope, scoped, sql`${scoped.where} and ${scoped.dated}`)
              : dimensionKey(scoped.facts, dimension).map((key) => ({ c: scoped, key }));
          if (grouped.isErr()) return err(grouped.error);
          const { c, key } = grouped.value;
          const f = c.facts;
          const whole = compileTotals(ctx, scope, dimension);
          if (whole.isErr()) return err(whole.error);
          const totals = await readStats(ctx, whole.value, scope);
          const { dated, where } = c;
          // The unknown bucket (no supplier: supplier_ref NULL, the key's first case) is read from
          // the scope's own rows, so a rollup never joins the view for it.
          const unknownR = await sql<{ cnt: string; wv: string; awarded: string }>`
          select (${scoped.facts.rows(scoped.dated)})::text as cnt,
                 (${scoped.facts.counted(scoped.dated)})::text as wv,
                 ${bucketSum(scoped.facts, scoped.dated)} as awarded
          ${scoped.facts.from}
          where ${scoped.where} and ${
            dimension === 'supplier' && scoped.facts.rollup !== null
              ? sql`r.supplier_ref is null`
              : sql`(${key}) is null`
          }`.execute(ctx.trx);
          const unknown = unknownR.rows[0] ?? { cnt: '0', wv: '0', awarded: '0.00' };
          const valueBearing = BigInt(totals.withValue) - BigInt(unknown.wv);
          const rankedBy: BreakdownRanking =
            rankBy === 'value' && valueBearing <= 0n ? 'count' : rankBy;
          const rank = {
            value: sql`coalesce(${f.money(dated)}, 0)`,
            count: f.rows(dated),
            countedCount: f.counted(dated),
          }[rankedBy];
          const top = await sql<{ key: string; cnt: string; wv: string; awarded: string }>`
          select ${key} as key,
                 (${f.rows(dated)})::text as cnt,
                 (${f.counted(dated)})::text as wv,
                 ${bucketSum(f, dated)} as awarded
          ${f.from}
          where ${where} and (${key}) is not null
          group by 1
          ${datedHaving(c)}
          order by ${rank} desc, 1 asc
          limit ${Math.max(1, Math.min(topN, TOPN_SIRUTA_MAX))}`.execute(ctx.trx);
          let otherCnt = BigInt(totals.rows) - BigInt(unknown.cnt);
          let otherWv = BigInt(totals.withValue) - BigInt(unknown.wv);
          const buckets: AnalysisBreakdownBucketRow[] = [];
          for (const row of top.rows) {
            buckets.push({
              kind: 'top',
              key: row.key,
              recordCount: row.cnt,
              withValue: row.wv,
              valueAwardedSum: row.awarded,
            });
            otherCnt -= BigInt(row.cnt);
            otherWv -= BigInt(row.wv);
          }
          buckets.push({
            kind: 'other',
            key: null,
            recordCount: otherCnt.toString(),
            withValue: otherWv.toString(),
            valueAwardedSum: minus(totals.valueAwardedSum, [
              unknown.awarded,
              ...top.rows.map((row) => row.awarded),
            ]),
          });
          buckets.push({
            kind: 'unknown',
            key: null,
            recordCount: unknown.cnt,
            withValue: unknown.wv,
            valueAwardedSum: unknown.awarded,
          });
          return ok({ buckets, totals, rankedBy });
        },
        seen,
        scope.supplierCui
      )
    );

  const concentrationFor: DaV3AnalysisSource['concentrationFor'] = (_route, scope, gen, basis) =>
    cached(gen.buildId, scope, ['concentration', basis], (seen) =>
      snapshot(
        db,
        STATEMENT_TIMEOUT_MS,
        gen.buildId,
        async (snap) => {
          const ctx = await withCountyKeys(
            await withBuyerKeys(await withSupplierKeys(snap, scope, 'supplier'), scope, 'supplier'),
            scope
          );
          const compiled = compile(ctx, scope, 'supplier');
          if (compiled.isErr()) return err(compiled.error);
          const scoped = compiled.value;
          await hashSupplierJoin(ctx, scoped);
          const keyR = supplierRows(ctx, scope, scoped, sql`${scoped.where} and ${scoped.dated}`);
          if (keyR.isErr()) return err(keyR.error);
          const { c } = keyR.value;
          const f = c.facts;
          const whole = compileTotals(ctx, scope, 'supplier');
          if (whole.isErr()) return err(whole.error);
          const totals = await readStats(ctx, whole.value, scope);
          const { dated, where } = c;
          const measure = basis === 'value' ? sql`coalesce(${f.money(dated)}, 0)` : f.rows(dated);
          // Exact: no rounding before core computes shares and HHI.
          const fmt = (x: Sql) => sql`coalesce(${x}, 0)::text`;
          const result = await sql<{
            supplier_count: string;
            counted_suppliers: string;
            positive: string;
            total: string;
            top1: string;
            top5: string;
            squares: string;
            unknown: string | null;
          }>`
          with g as (
            select ${keyR.value.key} as key, ${measure} as m, ${f.counted(dated)} > 0 as has_counted
            ${f.from}
            where ${where}
            group by 1
            ${datedHaving(c)}
          ), pos as (select m from g where key is not null and m > 0)
          select (select count(*) from g where key is not null)::text as supplier_count,
                 (select count(*) from g where key is not null and has_counted)::text as counted_suppliers,
                 (select count(*) from pos)::text as positive,
                 ${fmt(sql`(select sum(m) from pos)`)} as total,
                 ${fmt(sql`(select max(m) from pos)`)} as top1,
                 ${fmt(sql`(select sum(m) from (select m from pos order by m desc limit 5) x)`)} as top5,
                 ${fmt(sql`(select sum(m * m) from pos)`)} as squares,
                 (select sum(m)::text from g where key is null) as unknown`.execute(ctx.trx);
          const row = result.rows[0];
          if (row === undefined) return err(databaseError('concentration returned no row'));
          const count = Number(row.supplier_count);
          const countedSuppliers = Number(row.counted_suppliers);
          const positive = Number(row.positive);
          if (![count, countedSuppliers, positive].every(Number.isSafeInteger))
            return err(databaseError('concentration supplier count is not an exact integer'));
          const unknownIsZero = row.unknown === null || new Decimal(row.unknown).isZero();
          return ok({
            supplierCount: count,
            countedSupplierCount: countedSuppliers,
            positiveSupplierCount: positive,
            measureTotal: row.total,
            top1Measure: row.top1,
            top5Measure: row.top5,
            measureSquaredSum: row.squares,
            totals,
            unknownSupplierMeasure: unknownIsZero ? null : row.unknown,
          } satisfies ConcentrationRead);
        },
        seen,
        scope.supplierCui
      )
    );

  // Never cached (a page), so settled directly: a page a publish overtook is not served.
  const recordsFor: DaV3AnalysisSource['recordsFor'] = async (_route, scope, gen, page) => {
    const seen: ReadSeen = { privacy: false };
    // PROC-DNZ3: the page's party names of a natural-person form masked, by the buyer's stored
    // code, after the snapshot (its connection released) and before the after-read publication
    // check (`settled`), so a page withdrawn while the registry was read is still refused. Fails
    // closed: a registry read error is the page's error.
    const read = await readRecordsPage(scope, gen, page, seen);
    const served = read.isErr()
      ? err(read.error)
      : (await servedDaRecordRows(naturalPersonForms, read.value.rows)).map((rows) => ({
          total: read.value.total,
          rows,
        }));
    return settled(gen.buildId, served, seen);
  };

  /** One records page as read in one snapshot, each row with its buyer's stored code. */
  const readRecordsPage = async (
    scope: AnalysisScope,
    gen: ActiveGeneration,
    page: Parameters<DaV3AnalysisSource['recordsFor']>[3],
    seen: ReadSeen
  ): Promise<Result<{ total: string; rows: DaRecordRowToServe[] }, ApiError>> =>
    snapshot(
      db,
      STATEMENT_TIMEOUT_MS,
      gen.buildId,
      async (opened) => {
        const pair = await withPairKeys(opened, scope, page.sort);
        // A county's buyers by their ids, largest first only: the order this was measured in.
        const ctx = page.sort === 'value_desc' ? await withCountyKeys(pair, scope) : pair;
        // The page lists purchases (live rows, parties probed per row); its total is a count
        // (a rollup when one covers it, else the live rows joined plainly).
        const c = compile(ctx, scope, undefined, true, true);
        if (c.isErr()) return err(c.error);
        // Without pinned geography a geography scope's total stays live like its rows: the
        // rollups place the buyer as of the DA publish, the kernel join as of today, and a page
        // must agree with itself. With it, both place the buyer the same way.
        const geoScoped =
          scope.buyerRegion !== undefined ||
          scope.buyerCounty !== undefined ||
          scope.buyerSiruta !== undefined;
        // The page's own rows join the buyer's place, unless the county is bound by its buyers' ids.
        const joinsPlace = geoScoped && ctx.countyKeys === undefined;
        const counting =
          geoScoped && !ctx.rollups.has(BUYER_GEOGRAPHY)
            ? compile(ctx, scope, undefined, true)
            : compile(ctx, scope);
        if (counting.isErr()) return err(counting.error);
        const money = sql`case when p.counted then p.counted_value end`;
        const where = sql`${c.value.where} and ${c.value.dated}`;
        const from = c.value.facts.from;
        const isNamed = c.value.facts.supplierNamed;
        if (isNamed === null) return err(databaseError('records read live rows only'));
        // Naming step 2b: a supplier whose code is shown without D6 disclosing it, on this page
        // (before the column exists the statement is as it was).
        const isUndisclosed = undisclosedSupplierSql(ctx.privacy, ctx.disclosedColumn);
        const undisclosedOr = ctx.disclosedColumn ? sql` or ${isUndisclosed}` : sql``;
        const undisclosedWhen = ctx.disclosedColumn
          ? sql`
                    when ${isUndisclosed} then 'undisclosed'`
          : sql``;
        // Without a place to join the filter reads only the purchase row (party scopes go by party
        // ids), so the page is chosen from da_purchases alone and only its rows probe their
        // parties: probing first would run a lateral probe per candidate row before the sort
        // (prod, 22 Nov: a supplier with 514k purchases timed out at 15 s).
        const columns = sql`p.purchase_id, p.source_name, p.buyer_party_id, p.supplier_party_id,
                 p.finalization_day, p.counted, p.counted_value, p.outcome,
                 p.category_code, p.category_as_written`;
        // PROC-Z6GX (owner, 5 Dec): one supplier code and nothing else, in date order, is read per
        // supplier party id through da_purchases_supplier_day_idx, at most limit + offset rows
        // each, and only those are sorted and paged. As one join the plan fetched every purchase
        // of the supplier to keep one (prod, 5 Dec: 12 GiB read per 10 min, up to 14.9 s). By id,
        // not by (source, id): a supplier mostly keeps one id across both sources and the index
        // has no source; `where` still keeps only the code's own (source, id) pairs. Only for a code
        // the scope reads at all (PROC-DG0B): otherwise the page stays as it was, matching nothing.
        const code = onlyParty(scope, 'supplierCui');
        const supplierRows: PartyRows | null =
          code !== null && ctx.privacy && ctx.clearedSupplier === code
            ? {
                ids: partyIdsOf('supplier', code, disclosedPartySql(ctx.disclosedColumn)),
                column: sql`p.supplier_party_id`,
              }
            : null;
        // One buyer code and nothing else, in value order, the same way through the platform's
        // (buyer_party_id, counted_value, purchase_id) index: as one join every purchase of the
        // buyer was read and sorted (dev, 31 Dec: 95,000 purchases, cut off at 15 s; 6 ms this way).
        const buyer = onlyParty(scope, 'authorityCui');
        const buyerRows: PartyRows | null =
          buyer === null
            ? null
            : { ids: partyIdsOf('buyer', buyer), column: sql`p.buyer_party_id` };
        const rowsFrom = (
          extra: Sql,
          order: Sql,
          limit: number,
          offset: number,
          each: PartyRows | null
        ): Sql =>
          joinsPlace
            ? sql`${from}
        where ${where} and ${extra}`
            : each !== null
              ? sql`from (
          select ${columns}
          from (${each.ids}) ids
          cross join lateral (
            select ${columns}
            from ${PURCHASES} p
            where ${each.column} = ids.portal_party_id and ${where} and ${extra}
            order by ${order}
            limit ${limit + offset}) p
          order by ${order}
          limit ${limit} offset ${offset}) p
        ${purchaseParties(true, undefined, ctx.disclosedColumn)}`
              : sql`from (
          select ${columns}
          from ${PURCHASES} p
          where ${where} and ${extra}
          order by ${order}
          limit ${limit} offset ${offset}) p
        ${purchaseParties(true, undefined, ctx.disclosedColumn)}`;
        const pageOf = (
          extra: Sql,
          order: Sql,
          limit: number,
          offset: number,
          each: PartyRows | null = null
        ) =>
          sql<RecordRow>`
        select p.purchase_id as id,
               p.finalization_day::text as date,
               case when b.fiscal_code_status = 'valid' then b.fiscal_code_clean end as authority_cui,
               b.fiscal_code_clean as authority_code,
               b.name_as_written as authority_name,
               case when ${isNamed}${undisclosedOr} then s.fiscal_code_clean end as supplier_cui,
               case when p.supplier_party_id is null then null
                    when ${isNamed} then 'company'${undisclosedWhen} else 'natural_person' end as supplier_display_kind,
               (${money})::text as value_ron,
               p.outcome as status,
               case when p.category_code ~ '^[0-9]{8}' then left(p.category_code, 8) end as cpv_code,
               p.category_as_written as cpv_label
        ${rowsFrom(extra, order, limit, offset, each)}
        order by ${order}
        ${joinsPlace ? sql`limit ${limit} offset ${offset}` : sql``}`.execute(ctx.trx);
        // Every order runs in two phases, the same order as `key desc|asc nulls last,
        // purchase_id desc|asc`: the rows with a key by an order an index serves, then the rest
        // by id, the offset carried across. A single nulls-last (or expression) order sorts every
        // purchase: the date order over all years timed out (PROC-AP75); phase 1 uses
        // da_purchases_finalization_day_idx (23 ms on prod), the value order the where-counted
        // (counted_value, purchase_id) index.
        const desc = page.sort === 'date_desc' || page.sort === 'value_desc';
        const byDate = page.sort === 'date_desc' || page.sort === 'date_asc';
        const keyed = byDate
          ? sql`p.finalization_day is not null`
          : sql`p.counted and p.counted_value is not null`;
        const keyedOrder = byDate
          ? desc
            ? sql`p.finalization_day desc, p.purchase_id desc`
            : sql`p.finalization_day asc, p.purchase_id asc`
          : desc
            ? sql`p.counted_value desc, p.purchase_id desc`
            : sql`p.counted_value asc, p.purchase_id asc`;
        // Only phase 1 goes per party: a supplier's in date order (PROC-Z6GX), a buyer's in value
        // order, each served by its index.
        const each = byDate ? supplierRows : buyerRows;
        const first = (await pageOf(keyed, keyedOrder, page.limit, page.offset, each)).rows;
        let rows: RecordRow[] = first;
        if (first.length < page.limit) {
          // The keyed rows before this page: offset + what it read, unless it read none, then
          // counted, capped at the offset (all the carry needs): with no party join without a
          // place to join (party scopes resolve party ids through their own subquery on the
          // public view), else over the live rows joined plainly (the scope reads the buyer).
          let before = page.offset + first.length;
          if (first.length === 0 && page.offset > 0) {
            const plain = compile(ctx, scope, undefined, true);
            if (plain.isErr()) return err(plain.error);
            const n = await sql<{ n: string }>`
              select count(*)::text as n from (
                select 1 ${joinsPlace ? plain.value.facts.from : sql`from ${PURCHASES} p`}
                where ${plain.value.where} and ${plain.value.dated} and ${keyed}
                limit ${page.offset}) as capped`.execute(ctx.trx);
            before = Number(n.rows[0]?.n ?? '0');
          }
          const rest = (
            await pageOf(
              sql`not (${keyed})`,
              desc ? sql`p.purchase_id desc` : sql`p.purchase_id asc`,
              page.limit - first.length,
              Math.max(0, page.offset - before)
            )
          ).rows;
          rows = [...first, ...rest];
        }
        const t = counting.value;
        const total = await sql<{ total: string }>`
        select (${t.facts.rows(t.dated)})::text as total ${t.facts.from} where ${t.where}`.execute(
          ctx.trx
        );
        // Disclosed suppliers' naming, by this page's codes only.
        const names = await supplierNamesByCode(
          ctx.trx,
          rows.flatMap((row) => row.supplier_cui ?? [])
        );
        const mapped = rows.map((row): DaRecordRowToServe => {
          const supplier = recordSupplier(row.supplier_cui, row.supplier_display_kind, names);
          return {
            authorityCode: row.authority_code,
            row: {
              id: row.id,
              date: row.date,
              // Free text is withheld until reviewed: the CPV label stands in the title's place.
              title: null,
              authorityCui: row.authority_cui,
              authorityName: row.authority_name,
              supplierCui: supplier.cui,
              supplierName: supplier.name,
              supplierDisplayKind: supplier.kind,
              valueRon: row.value_ron,
              status: row.status,
              recordKind: null,
              cpvCode: row.cpv_code,
              cpvLabel: row.cpv_label,
            },
          };
        });
        return ok({ total: total.rows[0]?.total ?? '0', rows: mapped });
      },
      seen,
      scope.supplierCui
    );

  // In the publication the buckets were read from, with supplier_disclosure readable, in one
  // snapshot, and settled after it like a records page: a publish or a revoked grant before or
  // during the read refuses (repeat), and is never named. Never cached.
  const namesOf: DaV3AnalysisSource['namesOf'] = async (buildId, codes) => {
    const seen: ReadSeen = { privacy: false };
    return settled(
      buildId,
      await snapshot(
        db,
        STATEMENT_TIMEOUT_MS,
        buildId,
        async (ctx) => {
          if (!ctx.privacy) return err(REPUBLISHED('not_readable'));
          // PROC-DG0B: the names view only. Unreadable, no ranked code can be shown, so the
          // ranking is refused retryably (never named from the registry).
          const names = await clearedSupplierNamesByCode(ctx.trx, codes);
          return names === null ? err(REPUBLISHED('not_readable')) : ok(names);
        },
        seen
      ),
      seen
    );
  };

  // Both contract filters and rankings check the same publication before and after the read.
  const contractLookup = async <T>(
    buildId: string,
    read: (trx: Db) => Promise<T>,
    unreadable: T
  ): Promise<Result<T, ApiError>> => {
    const seen: ReadSeen = { privacy: false };
    return settled(
      buildId,
      await snapshot(
        db,
        STATEMENT_TIMEOUT_MS,
        buildId,
        async (ctx) => {
          if (!ctx.privacy) return err(REPUBLISHED('not_readable'));
          try {
            return ok(await read(ctx.trx));
          } catch (error) {
            // PROC-DG0B: the view's grant revoked after its probe: read as not readable (every
            // code withheld), never an error only a D6-public code could cause. The lookup is
            // this transaction's last statement.
            if (isPermissionDenied(error)) return ok(unreadable);
            throw error;
          }
        },
        seen
      ),
      seen
    );
  };

  // PROC-DG0B: the names view's clearance now, for an echo or a totals filter (callers re-check D6
  // after it). By the code as given; looked up without leading zeros, as the view keys it.
  const clearedCodesNow: DaV3AnalysisSource['clearedSupplierCodes'] = async (codes) => {
    if (codes.length === 0) return ok(new Set());
    const read = await snapshot(db, STATEMENT_TIMEOUT_MS, null, async (ctx) => {
      try {
        return ok(await clearedSupplierCodes(ctx.trx, codes.map(withoutLeadingZeros)));
      } catch (error) {
        // The grant revoked between the probe and the read: nothing is cleared, the same answer
        // a D6-withheld code gets (never an error only a D6-public code could cause). The
        // statement is this transaction's last, so its abort costs nothing.
        if (isPermissionDenied(error)) return ok(new Set<string>());
        throw error;
      }
    });
    return read.map(
      (cleared) => new Set(codes.filter((code) => cleared.has(withoutLeadingZeros(code))))
    );
  };

  return {
    generation,
    statsFor,
    seriesFor,
    distinctSeriesFor,
    breakdownFor,
    concentrationFor,
    recordsFor,
    namesOf,
    clearedNamesOf: (buildId, codes) =>
      contractLookup(buildId, (trx) => clearedSupplierNamesByCode(trx, codes), null),
    clearedCodesOf: (buildId, codes) =>
      contractLookup(buildId, (trx) => clearedSupplierCodes(trx, codes), new Set<string>()),
    clearedSupplierCodes: clearedCodesNow,
  };
};
