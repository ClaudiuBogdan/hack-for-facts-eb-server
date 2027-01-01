/**
 * Direct acquisitions release 1 — the SQL pieces every procurement_v3 reader
 * shares, so the supplier rule (D6, site-wide) exists in ONE place.
 *
 * The API reads parties and the D6 publication only through the data
 * platform's public views (SEC-GRANTS-PROC-2211, owner-approved 2026-11-22):
 * - `da_parties_public`: every buyer, and a supplier only when its code is
 *   disclosed (its `name_as_written` is NULL; names come from
 *   `party_public_names` by code). A purchase whose supplier party id is set
 *   but has no row here has a withheld supplier.
 * - `supplier_disclosure` (fiscal_code_clean, supplier_id): the disclosed
 *   (public company) suppliers; every row is public, so no predicate.
 *
 * D6: a supplier is named only when its public party row is present (and,
 * defensively, its code valid and present) AND `supplier_disclosure` is
 * readable in this snapshot. Without that grant the predicate is constant
 * false: every supplier is withheld (fails closed). The core re-checks every
 * party it serves (`isNamedSupplier`).
 */

import { sql, type Kysely, type RawBuilder } from 'kysely';

import { registerPreparedStatement, type ProdDatabase } from '@/modules/shared/index.js';

import {
  clearsSupplierCode,
  namingFromView,
  type SupplierNaming,
  type SupplierNamesViewRow,
} from '../../core/supplier-naming.js';

/** The serving schema. */
export const DA_RELEASE_SCHEMA = 'procurement_v3';

export const daV3Table = (name: string) => sql.table(`${DA_RELEASE_SCHEMA}.${name}`);

/** Buyers, and disclosed suppliers only (`name_as_written` NULL for suppliers). */
export const DA_PARTIES_PUBLIC = daV3Table('da_parties_public');
/** The disclosed suppliers: (fiscal_code_clean, supplier_id). */
export const SUPPLIER_DISCLOSURE = daV3Table('supplier_disclosure');
/** The view the D6 probes check (unqualified name, for `to_regclass`). */
export const SUPPLIER_DISCLOSURE_NAME = `${DA_RELEASE_SCHEMA}.supplier_disclosure`;

/**
 * One public party per purchase row (`b` buyer, `s` supplier), for point reads: list pages, detail,
 * lookups, records pages. A plain join into the security-barrier view is not pushed into it, so
 * every query would build the whole view (procurement-prod, EXPLAIN ANALYZE on prod, 22 Nov: a
 * list page of 100 took 1,482 ms). A lateral probe fenced with `offset 0` lets the planner probe
 * the view's keys per row instead (22 ms; a lookup 0.23 ms). The fence is a planner hint only: the
 * barrier still filters first. Whole-table aggregates keep the plain joins (`purchaseParties(false)`).
 */
export const publicPartyLateral = (
  alias: 'b' | 's',
  kind: 'buyer' | 'supplier',
  partyId: RawBuilder<unknown>,
  disclosedColumn = false
): RawBuilder<unknown> => sql`left join lateral (
    select x.source_name, x.portal_party_id, x.name_as_written, x.fiscal_code_clean, x.fiscal_code_status${
      disclosedColumn ? sql`, x.supplier_disclosed` : sql``
    }
    from ${DA_PARTIES_PUBLIC} x
    where x.source_name = p.source_name and x.party_kind = ${sql.lit(kind)}
      and x.portal_party_id = ${partyId}
    offset 0) ${sql.id(alias)} on true`;

/** The plain join of purchase `p`'s buyer `b`, for whole-table aggregates. */
const PLAIN_BUYER_JOIN = sql`left join ${DA_PARTIES_PUBLIC} b
    on b.source_name = p.source_name and b.party_kind = 'buyer'
   and b.portal_party_id = p.buyer_party_id`;
/** The plain join of purchase `p`'s supplier `s`, for whole-table aggregates. */
const PLAIN_SUPPLIER_JOIN = sql`left join ${DA_PARTIES_PUBLIC} s
    on s.source_name = p.source_name and s.party_kind = 'supplier'
   and s.portal_party_id = p.supplier_party_id`;

/** Which of purchase `p`'s parties an aggregate reads (a party is at most one row: see below). */
export interface PartyJoins {
  readonly buyer: boolean;
  readonly supplier: boolean;
}

/**
 * Buyer `b` and supplier `s` of purchase `p`: fenced lateral probes (both), or plain joins of the
 * parties an aggregate reads. A left join on the view's unique party key (source_name,
 * party_kind, portal_party_id) adds at most one row per purchase, so leaving out a party nothing
 * reads changes no count or sum; it only spares hashing the view (PROC buyer x CPV, 23 Nov).
 */
export const purchaseParties = (
  lateral: boolean,
  joins: PartyJoins = { buyer: true, supplier: true },
  disclosedColumn = false
): RawBuilder<unknown> =>
  lateral
    ? sql`${publicPartyLateral('b', 'buyer', sql`p.buyer_party_id`)}
  ${publicPartyLateral('s', 'supplier', sql`p.supplier_party_id`, disclosedColumn)}`
    : sql`${joins.buyer ? PLAIN_BUYER_JOIN : sql``}
  ${joins.supplier ? PLAIN_SUPPLIER_JOIN : sql``}`;

/**
 * The supplier party alias `s` (from `da_parties_public`) names its supplier under D6: see
 * `isNamedSupplier`. Before naming step 2b the view held a supplier row only for a disclosed
 * code, so the row WAS the gate. Once the view carries `supplier_disclosed` (true exactly for
 * supplier_disclosure codes; step 2b adds rows that show a code without disclosing it), the gate
 * is that column: every count, ranking, filter and scope requires it.
 */
export const namedSupplierSql = (present: boolean, disclosedColumn = false): RawBuilder<unknown> =>
  present
    ? sql`(s.portal_party_id is not null and s.fiscal_code_status = 'valid' and s.fiscal_code_clean is not null${
        disclosedColumn ? sql` and s.supplier_disclosed is true` : sql``
      })`
    : sql`false`;

/**
 * Naming step 2b, row level only: the supplier party `s` shows its code without D6 disclosing it
 * (a valid code, `supplier_disclosed` false). Never true before the column exists or without a
 * readable supplier_disclosure, and never used to count, rank, filter or scope.
 */
export const undisclosedSupplierSql = (
  present: boolean,
  disclosedColumn: boolean
): RawBuilder<unknown> =>
  present && disclosedColumn
    ? sql`(s.portal_party_id is not null and s.fiscal_code_status = 'valid' and s.fiscal_code_clean is not null and s.supplier_disclosed is false)`
    : sql`false`;

/** The supplier party-id subquery's gate on `pp`: the D6 column once it exists (see above). */
export const disclosedPartySql = (disclosedColumn: boolean): RawBuilder<unknown> =>
  disclosedColumn ? sql` and pp.supplier_disclosed is true` : sql``;

/**
 * The state of the D6 gate column `da_parties_public.supplier_disclosed` (naming step 2b) for this
 * login. `absent`: the view's supplier rows are the gate, as before. `readable`: the column is the
 * gate. `denied`: the gate cannot be read, so every supplier is withheld (fails closed; never the
 * row-presence rule, which would disclose step 2b's rows).
 */
export type DisclosedColumn = 'absent' | 'readable' | 'denied';

/** The column's state as one SQL text value (`absent` | `readable` | `denied`), for any probe. */
export const DISCLOSED_COLUMN_STATE_SQL = sql`(
    select case when count(*) = 0 then 'absent'
                when bool_and(has_column_privilege(a.attrelid, a.attnum, 'SELECT')) then 'readable'
                else 'denied' end
    from pg_attribute a
    where a.attrelid = to_regclass(${`${DA_RELEASE_SCHEMA}.da_parties_public`})
      and a.attname = 'supplier_disclosed' and a.attnum > 0 and not a.attisdropped)`;

/** A probed state; anything unexpected reads as `denied` (fails closed). */
export const disclosedColumnOf = (value: unknown): DisclosedColumn =>
  value === 'absent' || value === 'readable' ? value : 'denied';

/**
 * Whether `supplier_disclosure` exists AND this login may read it (a revoked
 * grant leaves the catalog entry in place). Not readable: every supplier is withheld.
 */
export const SUPPLIER_DISCLOSURE_READABLE_SQL = sql`coalesce(
  has_table_privilege(to_regclass(${SUPPLIER_DISCLOSURE_NAME}), 'SELECT'), false)`;

/** Codes per name statement (a page holds at most a few hundred). */
const NAME_LOOKUP_CHUNK = 500;

/** Naming step 2: the names view the owner grants to the API (`supplier_names_public`). */
const SUPPLIER_NAMES = daV3Table('supplier_names_public');
export const SUPPLIER_NAMES_NAME = `${DA_RELEASE_SCHEMA}.supplier_names_public`;

const supplierCodePredicate = (codes: readonly string[]) =>
  codes.length === 1
    ? sql`v.fiscal_code_clean = ${codes[0]}::text`
    : sql`v.fiscal_code_clean = any(${codes}::text[])`;

export const supplierCodesSql = (codes: readonly string[]) => sql<{
  code: string;
  code_shown: boolean | null;
}>`
  select v.fiscal_code_clean as code, v.code_shown
  from ${SUPPLIER_NAMES} v
  where ${supplierCodePredicate(codes)}`;

/** The names view's word on one code, as a row beside a filter's party rows. */
export const supplierClearanceRowSql = (code: string): RawBuilder<unknown> => sql`
      select 'clearance'::text as kind, null::text as source_name, null::text as portal_party_id,
        v.code_shown
      from ${SUPPLIER_NAMES} v
      where v.fiscal_code_clean = ${code}::text`;

/** Whether one code's rows of the names view clear it: at least one, and every one shows the code. */
export const isClearedByRows = (
  rows: readonly { readonly code_shown: boolean | null }[]
): boolean =>
  rows.length > 0 &&
  rows.every((row) =>
    clearsSupplierCode(
      namingFromView({ codeShown: row.code_shown, naming: null, displayName: null })
    )
  );

/** A code's row of the names view, by code. */
export const supplierNamesSql = (
  codes: readonly string[]
): RawBuilder<{
  code: string;
  naming: string | null;
  display_name: string | null;
  code_shown: boolean | null;
}> => sql`
  select v.fiscal_code_clean as code, v.naming, v.display_name, v.code_shown
  from ${SUPPLIER_NAMES} v
  where ${supplierCodePredicate(codes)}`;

registerPreparedStatement('supplier_code', supplierCodesSql(['']));
registerPreparedStatement('supplier_codes', supplierCodesSql([]));
registerPreparedStatement('supplier_name', supplierNamesSql(['']));
registerPreparedStatement('supplier_names', supplierNamesSql([]));

/** Whether this login may read the names view: table-level SELECT, as for supplier_disclosure. */
const probeSupplierNames = async (trx: Kysely<ProdDatabase>): Promise<boolean> => {
  const result = await sql<{ names_readable: boolean }>`
    select coalesce(
      has_table_privilege(to_regclass(${SUPPLIER_NAMES_NAME}), 'SELECT'),
      false
    ) as names_readable`.execute(trx);
  return result.rows[0]?.names_readable === true;
};

/**
 * How each of these DISCLOSED supplier codes is named, by code only (never a join
 * or a scan: each read is restricted to the requested codes). Every code
 * gets an entry. With `supplier_names_public` readable (probed in this
 * transaction, never cached): its naming, a code with no row being hidden (PROC-DG0B).
 * Without it every code is hidden: withheld, never named from the registry (PROC-DG0B, root 28
 * Nov). See `core/supplier-naming.ts`.
 */
export const supplierNamesByCode = async (
  trx: Kysely<ProdDatabase>,
  codes: readonly string[],
  /**
   * The grant as this snapshot's opening read it; asked here when absent. Lost since, the database
   * itself refuses the read: an error for the answer, never a name.
   */
  readable?: boolean
): Promise<ReadonlyMap<string, SupplierNaming>> => {
  try {
    return (await readSupplierNames(trx, codes, false, readable)) ?? new Map();
  } catch (error) {
    throw namesLookupError(error);
  }
};

/**
 * The namings of `codes` from the names view ONLY (`code_shown` decides): null when the view is
 * not readable, never the registry fallback. The money-build contract grain's supplier rankings
 * show a code only with the view's clearance (PROC-KB0Z).
 */
export const clearedSupplierNamesByCode = async (
  trx: Kysely<ProdDatabase>,
  codes: readonly string[]
): Promise<ReadonlyMap<string, SupplierNaming> | null> => {
  try {
    return await readSupplierNames(trx, codes, true);
  } catch (error) {
    throw namesLookupError(error);
  }
};

/**
 * PROC-DG0B: the codes among `codes` the names view clears in THIS snapshot (`clearsSupplierCode`):
 * the one test before a supplier code scopes a read. The view not readable clears none (fail
 * closed, never the registry fallback); no code asked reads nothing.
 */
export const clearedSupplierCodes = async (
  trx: Kysely<ProdDatabase>,
  codes: readonly string[]
): Promise<ReadonlySet<string>> => {
  try {
    const unique = [...new Set(codes)];
    if (unique.length === 0 || !(await probeSupplierNames(trx))) return new Set();
    const shown = new Map<string, boolean>();
    for (let start = 0; start < unique.length; start += NAME_LOOKUP_CHUNK) {
      const chunk = unique.slice(start, start + NAME_LOOKUP_CHUNK);
      const result = await supplierCodesSql(chunk).execute(trx);
      // A missing row never clears a code. For duplicates, every row must show it.
      for (const row of result.rows) {
        const cleared = clearsSupplierCode(
          namingFromView({ codeShown: row.code_shown, naming: null, displayName: null })
        );
        shown.set(row.code, cleared && shown.get(row.code) !== false);
      }
    }
    return new Set(unique.filter((code) => shown.get(code) === true));
  } catch (error) {
    throw namesLookupError(error);
  }
};

/**
 * A failed name lookup keeps only its SQLSTATE (so callers still map a missing grant or a
 * timeout): the database's message may quote a value it read, and errors are logged whole.
 */
export const namesLookupError = (error: unknown): Error => {
  const code =
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
  const sanitized = new Error(
    code === undefined ? 'Supplier names lookup failed' : `Supplier names lookup failed (${code})`
  );
  return code === undefined ? sanitized : Object.assign(sanitized, { code });
};

/** A supplier the names view cannot clear (it is not readable): withheld, never named. */
const WITHHELD_NAMING: SupplierNaming = { kind: 'hidden', name: null };

const readSupplierNames = async (
  trx: Kysely<ProdDatabase>,
  codes: readonly string[],
  requireView: boolean,
  readable?: boolean
): Promise<ReadonlyMap<string, SupplierNaming> | null> => {
  const unique = [...new Set(codes)];
  const names = new Map<string, SupplierNaming>();
  // No code asked: nothing is read, not even the grant (no code can need clearance).
  if (unique.length === 0) return names;
  // PROC-DG0B (root, 28 Nov): no registry fallback. Without the view nothing clears a code
  // (`code_shown` is never bypassed), so every supplier is withheld.
  if (!(readable ?? (await probeSupplierNames(trx)))) {
    if (requireView) return null;
    for (const code of unique) names.set(code, WITHHELD_NAMING);
    return names;
  }
  for (let start = 0; start < unique.length; start += NAME_LOOKUP_CHUNK) {
    const chunk = unique.slice(start, start + NAME_LOOKUP_CHUNK);
    const result = await supplierNamesSql(chunk).execute(trx);
    const rows = new Map<string, SupplierNamesViewRow>();
    // One row per code in the view; should two ever come back, the stricter (any not
    // showing its code, else any not named) wins.
    for (const row of result.rows) {
      const next: SupplierNamesViewRow = {
        naming: row.naming,
        displayName: row.display_name,
        codeShown: row.code_shown,
      };
      const prior = rows.get(row.code);
      rows.set(row.code, prior === undefined ? next : stricterRow(prior, next));
    }
    for (const code of chunk) names.set(code, namingFromView(rows.get(code)));
  }
  return names;
};

const RANK: Record<string, number> = { hidden: 0, code_only: 1, person_masked: 2, company: 3 };
const stricterRow = (a: SupplierNamesViewRow, b: SupplierNamesViewRow): SupplierNamesViewRow =>
  (RANK[namingFromView(a).kind] ?? 0) <= (RANK[namingFromView(b).kind] ?? 0) ? a : b;
