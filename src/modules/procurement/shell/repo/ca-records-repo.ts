/**
 * Contract awards (PROC-KB0Z step 1): SQL over the data platform's four
 * security-barrier views (`procurement_v3.ca_records_public`,
 * `ca_record_winners_public`, `ca_record_lots_public`, `ca_record_keys_public`;
 * scrapper 20261124T120040). Read-only; nothing here writes.
 *
 * Read shape (procurement-prod's reader rule 1, mandatory): a list reads its
 * KEYS first, filtered and sorted on the records view's plain columns only
 * (buyer_code, award_day, amount_lei, status), then its ROWS by
 * `source_name = $1 and match_id = any($2)`. Through a barrier view, a statement
 * that selects or filters a computed column (winner_count, lot_count, offers_received, flags,
 * buyer_person, buyer_name_masked, change_*) evaluates it for every row that
 * passes the filter before the sort and limit (77 s for a page by day), so those
 * columns are read only in the rows step. Never `record_id`, never
 * `(source_name, match_id) in (select ...)`, never a join of two views.
 *
 * Columns are named, never `*`: the grant is table-level, so a column the
 * platform appends later reaches nothing until it is added here.
 */

import { createHash } from 'node:crypto';

import { sql, type Kysely, type RawBuilder } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  databaseError,
  serviceUnavailable,
  timeoutError,
  type ApiError,
  type ProdDatabase,
} from '@/modules/shared/index.js';

import {
  daV3Table,
  DA_PARTIES_PUBLIC,
  DA_RELEASE_SCHEMA,
  SUPPLIER_DISCLOSURE,
  SUPPLIER_DISCLOSURE_NAME,
  SUPPLIER_NAMES_NAME,
  supplierNamesSql,
} from './da-v3-sql.js';
import {
  caRecordIdOf,
  type CaAppearance,
  type CaKey,
  type CaListSort,
  type CaLotRow,
  type CaRecordRow,
  type CaWinnerRow,
} from '../../core/ca-records.js';
import { namingFromView, type SupplierNamesViewRow } from '../../core/supplier-naming.js';

import type {
  CaBuyerProbe,
  CaCounts,
  CaKeySet,
  CaRecordsReader,
  CaRecordsRepo,
  CaWindow,
  CaWinnerGate,
  CaWinnerKeys,
} from '../../core/ca-records-ports.js';

type Db = Kysely<ProdDatabase>;

const RECORDS = daV3Table('ca_records_public');
const WINNERS = daV3Table('ca_record_winners_public');
const LOTS = daV3Table('ca_record_lots_public');
const DESCRIPTIONS = daV3Table('ca_record_descriptions_public');
const DESCRIPTIONS_NAME = `${DA_RELEASE_SCHEMA}.ca_record_descriptions_public`;
const KEYS = daV3Table('ca_record_keys_public');
const RELEASE = daV3Table('da_release');
const PUBLIC_NAMES = daV3Table('party_public_names');
const PARTIES_NAME = `${DA_RELEASE_SCHEMA}.da_parties_public`;
/** The main portal's source: its buyer row names a code before the archive's does. */
const MAIN_SOURCE = 'elicitatie_api_pub';
const NAME_CHUNK = 500;

/** The four views the API reads; all four must be readable or nothing is served. */
export const CA_VIEW_NAMES = [
  'ca_records_public',
  'ca_record_winners_public',
  'ca_record_lots_public',
  'ca_record_keys_public',
].map((view) => `${DA_RELEASE_SCHEMA}.${view}`);
const PUBLIC_NAMES_NAME = `${DA_RELEASE_SCHEMA}.party_public_names`;
const WINNERS_NAME = `${DA_RELEASE_SCHEMA}.ca_record_winners_public`;
/**
 * PROC-7MDE: the winners view's foreign-winner columns (country, published name). Read only once the
 * catalog shows both and this login may select them, so the API can ship before the view gains them
 * (a missing column would otherwise refuse every contract-award read as not deployed).
 */
const FOREIGN_COLUMNS = ['foreign_country', 'foreign_name'] as const;
const RECORDS_NAME = `${DA_RELEASE_SCHEMA}.ca_records_public`;
/** The records view's number of offers, read under the same guard and for the same reason. */
const OFFERS_COLUMN = 'offers_received';
/** The winners view's mark of a partner in a joint award, read under the same guard. */
const PARTNER_COLUMN = 'group_partner';

const AS_OF_SQL = sql`to_char(max(data_as_of) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const STATEMENT_TIMEOUT_MS = 10_000;

/**
 * The statement timeout of one snapshot: the repo's 10 s, or a shorter whole-millisecond one the
 * caller asks for (PROC-JTCQ). Anything else (not a positive integer, or longer) keeps 10 s.
 */
export const snapshotTimeoutMs = (asked: number | undefined): number =>
  asked !== undefined && Number.isInteger(asked) && asked > 0 && asked < STATEMENT_TIMEOUT_MS
    ? asked
    : STATEMENT_TIMEOUT_MS;
const RELEASE_NAME = `${DA_RELEASE_SCHEMA}.da_release`;
/**
 * The release's first served award day (PROC-ACX6, release 2): a column granted on its own. It is
 * named in SQL only once the catalog says it exists and this login may read it, so a release
 * without it (or a login without its grant) reads as before, with the fallback floor.
 */
const FLOOR_COLUMN = 'ca_award_day_from';

const readError = (error: unknown): ApiError => {
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  if (code === '42P01' || code === '42703' || code === '3F000')
    return serviceUnavailable('Contract-award views are not deployed.', 'not_deployed');
  if (code === '42501')
    return serviceUnavailable('Contract awards are not readable by this API.', 'not_readable');
  if (code === '57014') return timeoutError('Contract-award read timed out.');
  // Only the SQLSTATE: a driver message or detail may quote a value it read, and errors are logged.
  return databaseError(
    typeof code === 'string' ? `Contract-award read failed (${code})` : 'Contract-award read failed'
  );
};

const attempt = async <T>(run: () => Promise<T>): Promise<Result<T, ApiError>> => {
  try {
    return ok(await run());
  } catch (error) {
    return err(readError(error));
  }
};

const privilege = (name: string): RawBuilder<boolean> =>
  sql<boolean>`coalesce(has_table_privilege(to_regclass(${name}), 'SELECT'), false)`;

interface Access {
  readonly asOf: string | null;
  readonly views: boolean;
  /** All four views exist (whatever the grants): a refusal without them is `not_deployed`. */
  readonly deployed: boolean;
  /** `da_release.data_as_of` is readable: without it no data is `not_readable`, not `no_data`. */
  readonly release: boolean;
  readonly names: boolean;
  readonly registry: boolean;
  /** `da_parties_public` is readable: the portal's name of a buyer no registry names. */
  readonly portal: boolean;
  /** `supplier_disclosure` (the D6 gate) is readable: needed for any winner-code list. */
  readonly disclosure: boolean;
  /** The release's `ca_award_day_from` as `YYYY-MM-DD`; null when absent, not granted or null. */
  readonly floor: string | null;
  /** The winners view's foreign-winner columns exist and are readable (PROC-7MDE). */
  readonly foreign: boolean;
  /** The winners view's partner mark exists and is readable. */
  readonly partners: boolean;
  /** The records view's number of offers exists and is readable. */
  readonly offers: boolean;
}

/** The errors a floor read may meet when the column or its grant goes between the check and the read. */
const FLOOR_GONE = new Set(['42703', '42501', '42P01']);
const sqlStateOf = (error: unknown): string | null =>
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : null;

/**
 * The floor of the latest release row (there is one; the latest day if ever more), as `YYYY-MM-DD`.
 * A day outside 0001-9999 AD (which `to_char` could overflow on, or print without its era) reads as
 * none. The read runs in the snapshot's transaction under a savepoint: a column dropped or a grant
 * revoked since the catalog check (undefined column, insufficient privilege, undefined table) reads
 * as none and leaves the snapshot usable. Any other failure (a timeout) is a failure, as it would be
 * for any other statement of the snapshot.
 */
const readFloor = async (trx: Db): Promise<string | null> => {
  await sql`savepoint ca_floor`.execute(trx);
  try {
    const result = await sql<{ floor: string | null }>`
      select case when d between date '0001-01-01' and date '9999-12-31'
        then to_char(d, 'YYYY-MM-DD') end as floor
      from (select max(${sql.ref(`f.${FLOOR_COLUMN}`)}) as d from ${RELEASE} f
            where f.data_as_of = (select max(data_as_of) from ${RELEASE})) x`.execute(trx);
    await sql`release savepoint ca_floor`.execute(trx);
    return result.rows[0]?.floor ?? null;
  } catch (error) {
    const state = sqlStateOf(error);
    if (state === null || !FLOOR_GONE.has(state)) throw error;
    await sql`rollback to savepoint ca_floor`.execute(trx);
    return null;
  }
};

/**
 * What this login may read (catalog only, no view touched), then the release's data_as_of and, in
 * the snapshot (`withFloor`), its floor. The post-read recheck reads no floor: a floor that moves
 * without data_as_of moves only with its column grant, and that must never refuse an answer (the
 * answer keeps the floor its snapshot read; a publish moves data_as_of, which the recheck sees).
 */
const probeAccess = async (db: Db, withFloor: boolean): Promise<Access> => {
  const result = await sql<{
    views: boolean;
    deployed: boolean;
    names: boolean;
    registry: boolean;
    portal: boolean;
    disclosure: boolean;
    release: boolean;
    floor_readable: boolean | null;
    foreign_readable: boolean | null;
    partners_readable: boolean | null;
    offers_readable: boolean | null;
  }>`
    select ${sql.join(
      CA_VIEW_NAMES.map((name) => privilege(name)),
      sql` and `
    )} as views,
      ${sql.join(
        CA_VIEW_NAMES.map((name) => sql`to_regclass(${name}) is not null`),
        sql` and `
      )} as deployed,
      ${privilege(SUPPLIER_NAMES_NAME)} as names,
      ${privilege(PUBLIC_NAMES_NAME)} as registry,
      ${privilege(PARTIES_NAME)} as portal,
      ${privilege(SUPPLIER_DISCLOSURE_NAME)} as disclosure,
      -- The API's grant on da_release is per column (procurement-api-read.sql).
      coalesce(has_column_privilege(to_regclass(${RELEASE_NAME}), 'data_as_of', 'SELECT'),
        false) as release,
      -- The floor column, by its number: by name, has_column_privilege raises on a column dropped
      -- meanwhile; by number it answers null for one.
      coalesce((select has_column_privilege(a.attrelid, a.attnum, 'SELECT') from pg_attribute a
        where a.attrelid = to_regclass(${RELEASE_NAME}) and a.attname = ${FLOOR_COLUMN}
          and a.attnum > 0 and not a.attisdropped), false) as floor_readable,
      -- PROC-7MDE: both foreign-winner columns, each present and selectable (by number, as above).
      coalesce((select count(*) = ${FOREIGN_COLUMNS.length} and bool_and(has_column_privilege(a.attrelid,
          a.attnum, 'SELECT')) from pg_attribute a
        where a.attrelid = to_regclass(${WINNERS_NAME}) and a.attname = any(${[...FOREIGN_COLUMNS]}::text[])
          and a.attnum > 0 and not a.attisdropped), false) as foreign_readable,
      coalesce((select has_column_privilege(a.attrelid, a.attnum, 'SELECT') from pg_attribute a
        where a.attrelid = to_regclass(${WINNERS_NAME}) and a.attname = ${PARTNER_COLUMN}
          and a.attnum > 0 and not a.attisdropped), false) as partners_readable,
      coalesce((select has_column_privilege(a.attrelid, a.attnum, 'SELECT') from pg_attribute a
        where a.attrelid = to_regclass(${RECORDS_NAME}) and a.attname = ${OFFERS_COLUMN}
          and a.attnum > 0 and not a.attisdropped), false) as offers_readable`.execute(db);
  const row = result.rows[0];
  let asOf: string | null = null;
  let floor: string | null = null;
  if (row?.release === true) {
    const release = await sql<{ as_of: string | null }>`
      select ${AS_OF_SQL} as as_of from ${RELEASE}`.execute(db);
    asOf = release.rows[0]?.as_of ?? null;
    if (withFloor && row.floor_readable === true) floor = await readFloor(db);
  }
  return {
    asOf,
    views: row?.views === true,
    deployed: row?.deployed === true,
    release: row?.release === true,
    names: row?.names === true,
    registry: row?.registry === true,
    portal: row?.portal === true,
    disclosure: row?.disclosure === true,
    floor,
    foreign: row?.foreign_readable === true,
    partners: row?.partners_readable === true,
    offers: row?.offers_readable === true,
  };
};

const windowSql = (window: CaWindow): RawBuilder<unknown> =>
  window.to === null
    ? sql`r.award_day >= ${window.from}::date`
    : sql`r.award_day >= ${window.from}::date and r.award_day <= ${window.to}::date`;

const ORDER: Readonly<Record<CaListSort, RawBuilder<unknown>>> = {
  awardDayDesc: sql`r.award_day desc, r.source_name, r.match_id`,
  awardDayAsc: sql`r.award_day asc, r.source_name, r.match_id`,
  amountDesc: sql`r.amount_lei desc nulls last, r.award_day desc, r.source_name, r.match_id`,
};

/** Keys grouped by source, so each rows statement probes `(source_name, match_id = any(...))`. */
const bySource = (keys: readonly CaKey[]): Map<string, string[]> => {
  const groups = new Map<string, string[]>();
  for (const key of keys) {
    const ids = groups.get(key.sourceName) ?? [];
    ids.push(key.matchId);
    groups.set(key.sourceName, ids);
  }
  return groups;
};

const keyText = (key: CaKey): string => `${key.sourceName}\u0000${key.matchId}`;

interface RecordSqlRow {
  source_name: string;
  match_id: string;
  contract_kind: string | null;
  value_kind: string;
  additive: boolean;
  status: string;
  ca_head_status: string | null;
  amount_lei: string | null;
  native_amount: string | null;
  currency: string | null;
  fx_source: string | null;
  vat_basis: string;
  amount_origin: string | null;
  flags: string[] | null;
  change_lei: string | null;
  change_publication_day: string | null;
  award_day: string | null;
  publication_day: string | null;
  buyer_code: string | null;
  buyer_county_code: string | null;
  buyer_siruta: string | null;
  buyer_region: string | null;
  buyer_person: boolean | null;
  buyer_name_masked: string | null;
  cpv_code: string | null;
  cpv_division: string | null;
  cpv_group: string | null;
  cpv_class: string | null;
  procedure_id: string | null;
  notice_no: string | null;
  title: string | null;
  source_url: string | null;
  winner_count: number;
  lot_count: number;
  offers_received: number | null;
}

const toRecordRow = (row: RecordSqlRow): CaRecordRow => ({
  sourceName: row.source_name,
  matchId: row.match_id,
  contractKind: row.contract_kind,
  valueKind: row.value_kind,
  additive: row.additive,
  status: row.status,
  caHeadStatus: row.ca_head_status,
  amountLei: row.amount_lei,
  nativeAmount: row.native_amount,
  currency: row.currency,
  fxSource: row.fx_source,
  vatBasis: row.vat_basis,
  amountOrigin: row.amount_origin,
  flags: row.flags ?? [],
  changeLei: row.change_lei,
  changePublicationDay: row.change_publication_day,
  awardDay: row.award_day,
  publicationDay: row.publication_day,
  buyerCode: row.buyer_code,
  buyerCountyCode: row.buyer_county_code,
  buyerSiruta: row.buyer_siruta,
  buyerRegion: row.buyer_region,
  buyerPerson: row.buyer_person,
  buyerNameMasked: row.buyer_name_masked,
  cpvCode: row.cpv_code,
  cpvDivision: row.cpv_division,
  cpvGroup: row.cpv_group,
  cpvClass: row.cpv_class,
  procedureId: row.procedure_id,
  noticeNo: row.notice_no,
  title: row.title,
  sourceUrl: row.source_url,
  winnerCount: row.winner_count,
  lotCount: row.lot_count,
  offersReceived: row.offers_received,
});

const day = (column: string): RawBuilder<unknown> =>
  sql`to_char(r.${sql.ref(column)}, 'YYYY-MM-DD')`;

/** The rows step's columns: every served column by name, money as text, days as text. */
const RECORD_COLUMNS = sql`
  r.source_name, r.match_id, r.contract_kind, r.value_kind, r.additive, r.status, r.ca_head_status,
  r.amount_lei::text as amount_lei, r.native_amount::text as native_amount, r.currency, r.fx_source,
  r.vat_basis, r.amount_origin, r.flags, r.change_lei::text as change_lei,
  ${day('change_publication_day')} as change_publication_day,
  ${day('award_day')} as award_day, ${day('publication_day')} as publication_day,
  r.buyer_code, r.buyer_county_code, r.buyer_siruta, r.buyer_region, r.buyer_person,
  r.buyer_name_masked, r.cpv_code, r.cpv_division, r.cpv_group, r.cpv_class, r.procedure_id,
  r.notice_no, r.title, r.source_url, r.winner_count, r.lot_count`;

/** A buyer's records (the plain column). */
const buyerScope = (buyerCode: string): RawBuilder<unknown> => sql`r.buyer_code = ${buyerCode}`;
/**
 * A key set's records: each source's match ids, probed as every by-key read probes them, the
 * sources OR-ed (PROC-4ZMQ). An empty key set matches nothing.
 */
const keySetScope = (keys: CaKeySet): RawBuilder<unknown> =>
  keys.sources.length === 0
    ? sql`false`
    : sql`(${sql.join(
        keys.sources.map(
          (source) =>
            sql`(r.source_name = ${source.sourceName} and r.match_id = any(${source.matchIds}::text[]))`
        ),
        sql` or `
      )})`;

interface PageQuery {
  readonly window: CaWindow;
  readonly sort: CaListSort;
  readonly offset: number;
  readonly limit: number;
}

const keysPageSql = (
  scope: RawBuilder<unknown>,
  query: PageQuery
): RawBuilder<{ source_name: string; match_id: string }> => sql`
  select r.source_name, r.match_id
  from ${RECORDS} r
  where ${scope} and ${windowSql(query.window)}
  order by ${ORDER[query.sort]}
  offset ${query.offset} limit ${query.limit}`;

interface CountsRow {
  records: number;
  valued: number;
  review: number;
  undated: number;
}

const countsSql = (scope: RawBuilder<unknown>, window: CaWindow): RawBuilder<CountsRow> => sql`
  select count(*) filter (where ${windowSql(window)})::integer as records,
    count(*) filter (where ${windowSql(window)} and r.amount_lei is not null)::integer as valued,
    count(*) filter (where ${windowSql(window)} and r.status = 'identity_review')::integer as review,
    count(*) filter (where r.award_day is null)::integer as undated
  from ${RECORDS} r
  where ${scope}`;

/** The keys statement of a buyer's dated records in a window (plain columns only). */
export const buyerKeysSql = (query: PageQuery & { readonly buyerCode: string }) =>
  keysPageSql(buyerScope(query.buyerCode), query);

/** The counts statement of a buyer (plain columns only). */
export const buyerCountsSql = (buyerCode: string, window: CaWindow) =>
  countsSql(buyerScope(buyerCode), window);

/** The keys statement of a key set's dated records in a window (plain columns only). */
export const keySetPageSql = (query: PageQuery & { readonly keys: CaKeySet }) =>
  keysPageSql(keySetScope(query.keys), query);

/** The counts statement of a key set (plain columns only). */
export const keySetCountsSql = (keys: CaKeySet, window: CaWindow) =>
  countsSql(keySetScope(keys), window);

/** Whether D6 discloses a code: a by-code read of `supplier_disclosure`. */
export const disclosedCodeSql = (code: string): RawBuilder<{ disclosed: boolean }> => sql`
  select exists (select 1 from ${SUPPLIER_DISCLOSURE} d where d.fiscal_code_clean = ${code}) as disclosed`;

/**
 * Every key a winner code wins, with each winner row's D6 flag (one scan of the winners view:
 * procurement-prod measured 0.56-0.66 s whatever the code, so once per lookup, never per row).
 */
export const winnerKeysSql = (
  code: string,
  limit: number
): RawBuilder<{ source_name: string; match_id: string; supplier_disclosed: boolean | null }> => sql`
  select distinct w.source_name, w.match_id, w.supplier_disclosed
  from ${WINNERS} w
  where w.fiscal_code_clean = ${code}
  limit ${limit}`;

/** The rows statement of one source's keys. */
export const recordRowsSql = (
  sourceName: string,
  matchIds: readonly string[],
  /** Read the number of offers: only when the catalog shows it readable. */
  offers = false
): RawBuilder<RecordSqlRow> => sql`
  select ${RECORD_COLUMNS},
    ${offers ? sql`r.offers_received` : sql`null::integer as offers_received`}
  from ${RECORDS} r
  where r.source_name = ${sourceName} and r.match_id = any(${matchIds}::text[])`;

/** A record's award day by key (the plain column only). */
export const awardDaySql = (key: CaKey): RawBuilder<{ award_day: string | null }> => sql`
  select to_char(r.award_day, 'YYYY-MM-DD') as award_day
  from ${RECORDS} r
  where r.source_name = ${key.sourceName} and r.match_id = any(${[key.matchId]}::text[])`;

/** The winners of one source's keys. */
export const winnerRowsSql = (
  sourceName: string,
  matchIds: readonly string[],
  /** Read the foreign-winner columns (PROC-7MDE): only when the catalog shows them readable. */
  foreign = false,
  /** Read the partner mark: only when the catalog shows it readable. */
  partners = false
): RawBuilder<{
  source_name: string;
  match_id: string;
  winner_order: number | null;
  fiscal_code_clean: string | null;
  supplier_disclosed: boolean | null;
  foreign_country: string | null;
  foreign_name: string | null;
  group_partner: boolean | null;
}> => sql`
  select w.source_name, w.match_id, w.winner_order, w.fiscal_code_clean, w.supplier_disclosed,
    ${foreign ? sql`w.foreign_country, w.foreign_name` : sql`null::text as foreign_country, null::text as foreign_name`},
    ${partners ? sql`w.group_partner` : sql`null::boolean as group_partner`}
  from ${WINNERS} w
  where w.source_name = ${sourceName} and w.match_id = any(${matchIds}::text[])`;

/** The lots of one record. */
export const lotRowsSql = (
  key: CaKey
): RawBuilder<{
  lot_order: number;
  lot_number: string | null;
  title: string | null;
  cpv_code: string | null;
  estimated_value: string | null;
  currency: string | null;
  is_eu_funded: boolean | null;
  cancelled_status: string | null;
}> => sql`
  select l.lot_order, l.lot_number, l.title, l.cpv_code, l.estimated_value::text as estimated_value,
    l.currency, l.is_eu_funded, l.cancelled_status
  from ${LOTS} l
  where l.source_name = ${key.sourceName} and l.match_id = any(${[key.matchId]}::text[])
  order by l.lot_order, l.lot_number`;

/** Today's key of an appearance (the keys view, by its primary key). */
export const currentKeySql = (
  appearance: CaAppearance
): RawBuilder<{ source_name: string; match_id: string }> => sql`
  select k.source_name, k.match_id
  from ${KEYS} k
  where k.source_name = ${appearance.sourceName}
    and k.publication_id = ${appearance.publicationId}
    and k.contract_id = ${appearance.contractId}`;

/** Today's keys of many appearances: one probe of the keys view by (source, publication, contract). */
export const currentKeysSql = (
  appearances: readonly CaAppearance[]
): RawBuilder<{
  source_name: string;
  publication_id: string;
  contract_id: string;
  match_id: string;
}> => sql`
  select k.source_name, k.publication_id, k.contract_id, k.match_id
  from ${KEYS} k
  join unnest(${appearances.map((a) => a.sourceName)}::text[], ${appearances.map(
    (a) => a.publicationId
  )}::text[], ${appearances.map((a) => a.contractId)}::text[]) as x(source_name, publication_id, contract_id)
    on k.source_name = x.source_name and k.publication_id = x.publication_id
      and k.contract_id = x.contract_id`;

/** Any one record of a buyer (a keys step on the plain column). */
export const buyerAnyKeySql = (
  buyerCode: string
): RawBuilder<{ source_name: string; match_id: string }> => sql`
  select r.source_name, r.match_id from ${RECORDS} r
  where r.buyer_code = ${buyerCode} limit 1`;

const countsOf = (result: { rows: readonly CountsRow[] }): CaCounts => {
  const row = result.rows[0];
  return {
    recordCount: row?.records ?? 0,
    valuedCount: row?.valued ?? 0,
    identityReviewCount: row?.review ?? 0,
    undatedCount: row?.undated ?? 0,
  };
};

const HIDDEN_ROW: SupplierNamesViewRow = { naming: null, displayName: null, codeShown: false };

interface DescriptionCheck {
  readonly key: CaKey;
  readonly rows: readonly { readonly lot_order: number | null; readonly value: string }[];
}

const descriptionRows = (key: CaKey, fingerprint: boolean) =>
  sql<{ lot_order: number | null; value: string }>`
    select lot_order,
      ${fingerprint ? sql`encode(sha256(convert_to(description, 'UTF8')), 'hex')` : sql`description`} as value
    from ${DESCRIPTIONS}
    where source_name = ${key.sourceName} and match_id = ${key.matchId}
    order by lot_order nulls first`;

const makeReader = (
  trx: Db,
  access: Access,
  descriptionsRead: DescriptionCheck[]
): CaRecordsReader => ({
  dataAsOf: () => Promise.resolve(ok(access.asOf)),
  namesReadable: () => access.names,
  releaseReadable: () => access.release,
  publishedFloor: () => access.floor,

  buyerCounts: (buyerCode, window) =>
    attempt(async () => countsOf(await buyerCountsSql(buyerCode, window).execute(trx))),

  keySetCounts: (keys, window) =>
    attempt(async () => countsOf(await keySetCountsSql(keys, window).execute(trx))),

  keySetPage: (query) =>
    attempt(async () => {
      const result = await keySetPageSql(query).execute(trx);
      return result.rows.map((row) => ({ sourceName: row.source_name, matchId: row.match_id }));
    }),

  winnerGate: (code) =>
    attempt(async (): Promise<CaWinnerGate> => {
      // D6 and the names view must both be readable, or no code is in the gate (fails closed).
      if (!access.disclosure || !access.names)
        return { disclosed: false, naming: null, viewNamed: false };
      const result = await disclosedCodeSql(code).execute(trx);
      const disclosed = result.rows[0]?.disclosed === true;
      const names = await supplierNamesSql([code]).execute(trx);
      // Two rows for one code (never expected): not in the gate.
      if (names.rows.length > 1)
        return { disclosed: false, naming: namingFromView(HIDDEN_ROW), viewNamed: false };
      const row = names.rows[0];
      return {
        disclosed,
        naming: namingFromView(
          row === undefined
            ? undefined
            : { naming: row.naming, displayName: row.display_name, codeShown: row.code_shown }
        ),
        viewNamed: row?.naming === 'named',
      };
    }),

  winnerKeys: (code, limit) =>
    attempt(async (): Promise<CaWinnerKeys> => {
      const result = await winnerKeysSql(code, limit).execute(trx);
      const keys = new Map<string, CaKey>();
      let allDisclosed = true;
      let anyDisclosed = false;
      for (const row of result.rows) {
        if (row.supplier_disclosed === true) anyDisclosed = true;
        else allDisclosed = false;
        const key = { sourceName: row.source_name, matchId: row.match_id };
        keys.set(keyText(key), key);
      }
      return { keys: [...keys.values()], allDisclosed, anyDisclosed };
    }),

  buyerKeys: (query) =>
    attempt(async () => {
      const result = await buyerKeysSql(query).execute(trx);
      return result.rows.map((row) => ({ sourceName: row.source_name, matchId: row.match_id }));
    }),

  awardDayOf: (key) =>
    attempt(async () => {
      const result = await awardDaySql(key).execute(trx);
      const row = result.rows[0];
      return row === undefined ? null : { awardDay: row.award_day };
    }),

  recordsByKeys: (keys) =>
    attempt(async () => {
      const found = new Map<string, CaRecordRow>();
      for (const [sourceName, matchIds] of bySource(keys)) {
        const result = await recordRowsSql(sourceName, matchIds, access.offers).execute(trx);
        for (const row of result.rows) {
          const record = toRecordRow(row);
          found.set(keyText(record), record);
        }
      }
      return keys.flatMap((key) => {
        const record = found.get(keyText(key));
        return record === undefined ? [] : [record];
      });
    }),

  winnersByKeys: (keys) =>
    attempt(async () => {
      const rows: CaWinnerRow[] = [];
      for (const [sourceName, matchIds] of bySource(keys)) {
        const result = await readWinnerRows(trx, sourceName, matchIds, access);
        for (const row of result)
          rows.push({
            sourceName: row.source_name,
            matchId: row.match_id,
            winnerOrder: row.winner_order,
            fiscalCode: row.fiscal_code_clean,
            supplierDisclosed: row.supplier_disclosed,
            foreignCountry: row.foreign_country,
            foreignName: row.foreign_name,
            groupPartner: row.group_partner,
          });
      }
      // Every code is named through supplier_names_public only (no registry fallback); without
      // it no naming is attached and the core shows no code.
      const codes = [
        ...new Set(rows.flatMap((row) => (row.fiscalCode === null ? [] : [row.fiscalCode]))),
      ];
      if (codes.length === 0 || !access.names) return rows;
      const views = new Map<string, SupplierNamesViewRow>();
      for (let start = 0; start < codes.length; start += NAME_CHUNK) {
        const result = await supplierNamesSql(codes.slice(start, start + NAME_CHUNK)).execute(trx);
        for (const row of result.rows) {
          const next = {
            naming: row.naming,
            displayName: row.display_name,
            codeShown: row.code_shown,
          };
          // Two rows for one code (never expected): a code either hides is hidden.
          const prior = views.get(row.code);
          views.set(
            row.code,
            prior !== undefined && (prior.codeShown !== true || next.codeShown !== true)
              ? { ...next, codeShown: false }
              : next
          );
        }
      }
      return rows.map((row) =>
        row.fiscalCode === null
          ? row
          : { ...row, naming: namingFromView(views.get(row.fiscalCode)) }
      );
    }),

  lotsOf: (key) =>
    attempt(async () => {
      const result = await lotRowsSql(key).execute(trx);
      return result.rows.map((row): CaLotRow => ({
        ...key,
        lotOrder: row.lot_order,
        lotNumber: row.lot_number,
        title: row.title,
        cpvCode: row.cpv_code,
        estimatedValue: row.estimated_value,
        currency: row.currency,
        isEuFunded: row.is_eu_funded,
        cancelledStatus: row.cancelled_status,
      }));
    }),

  descriptionsOf: (key) =>
    attempt(async () => {
      const probe = await sql<{
        readable: boolean;
      }>`select ${privilege(DESCRIPTIONS_NAME)} as readable`.execute(trx);
      if (probe.rows[0]?.readable !== true) return [];
      const { rows } = await descriptionRows(key, false).execute(trx);
      if (rows.length === 0) return [];
      descriptionsRead.push({
        key,
        rows: rows.map((row) => ({
          lot_order: row.lot_order,
          value: createHash('sha256').update(row.value).digest('hex'),
        })),
      });
      return rows.map((row) => ({ lotOrder: row.lot_order, text: row.value }));
    }),

  currentKeyOf: (appearance: CaAppearance) =>
    attempt(async () => {
      const result = await currentKeySql(appearance).execute(trx);
      const row = result.rows[0];
      return row === undefined ? null : { sourceName: row.source_name, matchId: row.match_id };
    }),

  currentKeysOf: (appearances) =>
    attempt(async () => {
      const found = new Map<string, CaKey>();
      if (appearances.length === 0) return found;
      const result = await currentKeysSql(appearances).execute(trx);
      for (const row of result.rows)
        found.set(
          caRecordIdOf({
            sourceName: row.source_name,
            matchId: `ca:${row.publication_id}:${row.contract_id}`,
          }),
          { sourceName: row.source_name, matchId: row.match_id }
        );
      return found;
    }),

  buyerProbe: (buyerCode) =>
    attempt(async (): Promise<CaBuyerProbe | null> => {
      // Keys step: any one record of the buyer (plain columns), then its person flag by key.
      const keys = await buyerAnyKeySql(buyerCode).execute(trx);
      const key = keys.rows[0];
      if (key === undefined) return null;
      const result = await sql<{ buyer_person: boolean | null; buyer_name_masked: string | null }>`
        select r.buyer_person, r.buyer_name_masked from ${RECORDS} r
        where r.source_name = ${key.source_name} and r.match_id = any(${[key.match_id]}::text[])`.execute(
        trx
      );
      const row = result.rows[0];
      return row === undefined
        ? null
        : { person: row.buyer_person, maskedName: row.buyer_name_masked };
    }),

  buyerRegistryNames: (codes) =>
    attempt(async () => {
      const names = new Map<string, string>();
      if (codes.length === 0 || !access.registry) return names;
      const result = await sql<{ code: string; name: string | null }>`
        select n.fiscal_code_clean as code, n.registry_name as name
        from ${PUBLIC_NAMES} n
        where n.fiscal_code_clean = any(${[...new Set(codes)]}::text[])
          and n.buyer_name_public is true`.execute(trx);
      for (const row of result.rows) if (row.name !== null) names.set(row.code, row.name);
      return names;
    }),

  buyerPortalNames: (codes) =>
    attempt(async () => {
      const names = new Map<string, string>();
      // Without the registry read a named buyer would look unnamed: no portal name then either.
      if (codes.length === 0 || !access.portal || !access.registry) return names;
      // One probe per code: a plain join would build the whole barrier view (da-v3-sql.ts).
      // The view's own mask decides: a code with any masked buyer row gets no name here.
      const result = await sql<{ code: string; name: string | null }>`
        select c.code, x.name
        from unnest(${[...new Set(codes)]}::text[]) as c(code)
        cross join lateral (
          select (array_agg(p.name_as_written order by (p.source_name = ${MAIN_SOURCE}) desc,
                   p.source_name, p.portal_party_id))[1] as name
          from ${DA_PARTIES_PUBLIC} p
          where p.party_kind = 'buyer' and p.fiscal_code_clean = c.code
          having not bool_or(p.name_masked)) x`.execute(trx);
      for (const row of result.rows) if (row.name !== null) names.set(row.code, row.name);
      return names;
    }),
});

/**
 * One source's winner rows. With the foreign-winner columns (PROC-7MDE) or the partner mark the
 * read runs under a savepoint: a column dropped or its grant lost between the probe and the read
 * reads as without them (typed nulls), never a refused request (Sol round 1). The view itself gone
 * still fails.
 */
const readWinnerRows = async (
  trx: Db,
  sourceName: string,
  matchIds: readonly string[],
  { foreign, partners }: Pick<Access, 'foreign' | 'partners'>
) => {
  if (!foreign && !partners) return (await winnerRowsSql(sourceName, matchIds).execute(trx)).rows;
  await sql`savepoint ca_winners`.execute(trx);
  try {
    const result = await winnerRowsSql(sourceName, matchIds, foreign, partners).execute(trx);
    await sql`release savepoint ca_winners`.execute(trx);
    return result.rows;
  } catch (error) {
    const state = sqlStateOf(error);
    if (state === null || !FLOOR_GONE.has(state)) throw error;
    await sql`rollback to savepoint ca_winners`.execute(trx);
    await sql`release savepoint ca_winners`.execute(trx);
    return (await winnerRowsSql(sourceName, matchIds).execute(trx)).rows;
  }
};

const disabled = (): ApiError =>
  serviceUnavailable('Contract awards are not enabled on this server.', 'not_enabled');

const REPUBLISHED = (reason: 'republished' | 'not_readable' = 'republished'): ApiError =>
  serviceUnavailable(
    'contract-award data was republished during this request; repeat the request',
    reason
  );

export const makeCaRecordsRepo = (db: Db, enabled: boolean): CaRecordsRepo => ({
  enabled,
  snapshot: async (read, options) => {
    if (!enabled) return err(disabled());
    const timeoutMs = snapshotTimeoutMs(options?.statementTimeoutMs);
    const descriptionsRead: DescriptionCheck[] = [];
    try {
      const seen: { access: Access | null } = { access: null };
      const result = await db
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute(async (trx) => {
          await sql`set transaction read only`.execute(trx);
          await sql`set local statement_timeout = ${sql.lit(timeoutMs)}`.execute(trx);
          const access = await probeAccess(trx, true);
          seen.access = access;
          if (!access.views)
            return err(
              serviceUnavailable(
                'Contract awards are not readable by this API.',
                access.deployed ? 'not_readable' : 'not_deployed'
              )
            );
          return read(makeReader(trx, access, descriptionsRead));
        });
      const before = seen.access;
      if (result.isErr() || before === null) return result;
      // After the read: the same release, and the names and D6 views no less readable than they were.
      // Read fresh (its own read-only transaction, so it sees the latest release and grants), under
      // the snapshot's timeout: a recheck waiting on a publish's lock stops with the read (PROC-JTCQ).
      const { now, descriptionsCurrent } = await db
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute(async (trx) => {
          await sql`set transaction read only`.execute(trx);
          await sql`set local statement_timeout = ${sql.lit(timeoutMs)}`.execute(trx);
          const now = await probeAccess(trx, false);
          for (const { key, rows } of descriptionsRead) {
            const fresh = await descriptionRows(key, true).execute(trx);
            if (JSON.stringify(fresh.rows) !== JSON.stringify(rows)) {
              return { now, descriptionsCurrent: false };
            }
          }
          return { now, descriptionsCurrent: true };
        });
      // A grant lost during the read (the release column's included, whose loss also empties
      // asOf): the same answer, logged as a grant fault. Otherwise a changed release republished.
      const lost =
        !now.release ||
        !now.views ||
        (!now.names && before.names) ||
        (!now.disclosure && before.disclosure) ||
        // The foreign-winner columns withdrawn during the read: their names are not served (Sol).
        (!now.foreign && before.foreign);
      if (lost) return err(REPUBLISHED('not_readable'));
      return now.asOf === before.asOf && descriptionsCurrent ? result : err(REPUBLISHED());
    } catch (error) {
      return err(readError(error));
    }
  },
});
