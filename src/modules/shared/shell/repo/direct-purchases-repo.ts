/**
 * Direct purchases from the reviewed release (`procurement_v3`), for the money-flow answers.
 *
 * The data platform writes monthly sums per supplier and per buyer in the transaction that writes
 * the purchases; each read here is one statement, so it sees one release (only the first day served
 * is read before it, `firstServedDay`). How far a release goes is the day of its newest purchase: the
 * time of its last write says nothing of that. A supplier stands in them by an opaque number. Its
 * number is looked up in `supplier_disclosure`, which holds disclosed codes only, and its code must be
 * shown by `supplier_names_public` too: the rule of the procurement module's supplier figures. For any other code there is nothing to read, and the answer
 * is the one of a code without purchases. A buyer stands in them by its code, and its sum holds the
 * purchases from every supplier.
 *
 * These relations are read with the procurement grant (`procurementDbFor`), never with the kernel's.
 * A read that fails is an error, whatever the reason: an answer without the purchases would pass for
 * one of a party that has none.
 */

import { sql, type Kysely, type RawBuilder } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import { organizationIdentifierIsServable } from './organization-privacy.js';
import { firstServedDay, PURCHASES, servedPurchase } from './served-purchases.js';
import {
  DIRECT_PURCHASE_FLOW,
  mergeCounterparties,
  withPurchaseYears,
} from '../../core/direct-purchases.js';
import { databaseError, type ApiError } from '../../core/errors.js';
import {
  withoutLeadingZeros,
  type Counterparty,
  type FlowDirection,
  type IsoDate,
} from '../../core/types.js';

import type { DirectPurchasesPort, FlowReadOptions, FlowsRepo } from '../../core/ports.js';
import type { ProdDatabase } from '../db/types.js';

type Db = Kysely<ProdDatabase>;

const SCHEMA = 'procurement_v3';
const table = (name: string) => sql.table(`${SCHEMA}.${name}`);
const BY_SUPPLIER = 'da_rollup_supplier_month';
const BY_BUYER = 'da_rollup_authority_month';
const BY_PAIR = 'da_rollup_authority_supplier_month';
const DISCLOSURE = 'supplier_disclosure';
const NAMES = 'supplier_names_public';

/** Codes per statement over the names view, which is read by code only. */
const CODES_PER_READ = 500;

/**
 * The rows with counted purchases, in the served months or without a finalization day. The other
 * measure, `purchases`, holds refused and expired offers too, so it is never served.
 */
const countedRows = (firstDay: IsoDate) => sql`m.counted_purchases > 0
       and (m.month is null or m.month >= ${sql.lit(firstDay)}::date)`;

/** The rows of one supplier code, only while it is disclosed and its code is shown. */
const ofSupplier = (code: string): RawBuilder<unknown> => sql`m.supplier_ref > 0
       and m.supplier_ref = (select d.supplier_id from ${table(DISCLOSURE)} d
                              where d.fiscal_code_clean = ${code})
       and (select bool_and(n.code_shown is true) from ${table(NAMES)} n
             where n.fiscal_code_clean = ${code})`;
const ofBuyer = (code: string): RawBuilder<unknown> => sql`m.authority_cui = ${code}`;

const newestDay = (firstDay: IsoDate) => sql`(select max(p.finalization_day)::text
                         from ${PURCHASES} p where p.counted and ${servedPurchase(firstDay)})`;

interface YearRow {
  readonly through: string | null;
  readonly year: number | null;
  readonly count: string | null;
  readonly total: string | null;
}

export const makeDirectPurchasesRepo = (db: Db): DirectPurchasesPort => {
  /** `run` gets the first day served, read just before it. */
  const read = async <T>(
    name: string,
    run: (firstDay: IsoDate) => Promise<T>
  ): Promise<Result<T, ApiError>> => {
    try {
      return ok(await run(await firstServedDay(db)));
    } catch (error) {
      return err(databaseError(`directPurchases.${name} failed`, error));
    }
  };

  return {
    yearsOf: (cui, direction: FlowDirection) =>
      read('yearsOf', async (firstDay) => {
        const code = withoutLeadingZeros(cui);
        const { rows } = await sql<YearRow>`
          select ${newestDay(firstDay)} as through, y.year, y.count, y.total
            from (values (1)) one (row)
            left join (
              select extract(year from m.month)::int as year, sum(m.counted_purchases) as count,
                     sum(m.counted_value) as total
                from ${table(direction === 'in' ? BY_SUPPLIER : BY_BUYER)} m
               where ${direction === 'in' ? ofSupplier(code) : ofBuyer(code)}
                 and ${countedRows(firstDay)}
               group by 1
            ) y on true
           order by y.year desc nulls last`.execute(db);
        const through = rows[0]?.through ?? null;
        if (through === null) return null;
        return {
          through,
          years: rows.flatMap((row) =>
            row.count === null || row.total === null
              ? []
              : [{ year: row.year, count: Number(row.count), totalAmountRon: row.total }]
          ),
        };
      }),

    buyersOf: (cui, limit) =>
      read('buyersOf', async (firstDay) => {
        const { rows } = await sql<{ cui: string; total: string; count: string }>`
          select m.authority_cui as cui, sum(m.counted_value) as total,
                 sum(m.counted_purchases) as count
            from ${table(BY_PAIR)} m
           where ${ofSupplier(withoutLeadingZeros(cui))}
             and ${countedRows(firstDay)}
             and m.authority_cui is not null and ${organizationIdentifierIsServable('m.authority_cui')}
           group by m.authority_cui
           order by sum(m.counted_value) desc, m.authority_cui
           limit ${Math.min(Math.max(limit, 1), 100)}`.execute(db);
        return rows.map((row) => ({
          cui: row.cui,
          totalAmountRon: row.total,
          count: Number(row.count),
        }));
      }),

    through: () =>
      read('through', async (firstDay) => {
        const { rows } = await sql<{ through: string | null }>`
          select ${newestDay(firstDay)} as through`.execute(db);
        return rows[0]?.through ?? null;
      }),

    suppliersWithMoney: () =>
      read('suppliersWithMoney', async (firstDay) => {
        const { rows } = await sql<{ code: string }>`
          select d.fiscal_code_clean as code
            from (select m.supplier_ref from ${table(BY_SUPPLIER)} m
                   where m.supplier_ref > 0 and ${countedRows(firstDay)}
                   group by m.supplier_ref
                  having sum(m.counted_value) <> 0) s
            join ${table(DISCLOSURE)} d on d.supplier_id = s.supplier_ref`.execute(db);
        return rows.map((row) => row.code);
      }),

    shownSuppliers: (cuis) =>
      read('shownSuppliers', async () => {
        const shown = new Set<string>();
        for (let start = 0; start < cuis.length; start += CODES_PER_READ) {
          const { rows } = await sql<{ code: string }>`
            select n.fiscal_code_clean as code
              from ${table(NAMES)} n
             where n.fiscal_code_clean = any(${cuis.slice(start, start + CODES_PER_READ)}::text[])
             group by n.fiscal_code_clean
            having bool_and(n.code_shown is true)`.execute(db);
          for (const row of rows) shown.add(row.code);
        }
        return shown;
      }),
  };
};

/**
 * The flows repository with the direct purchases beside the kinds of its own table. A caller that
 * leaves the kind out (`excludeFlowTypes`, as the disclosure gate does) gets none, and no sign that
 * there are any. The payees of a buyer's purchases are never listed, and no per-flow list, network
 * or grouping has the kind.
 */
export const withDirectPurchases = (
  flows: FlowsRepo,
  purchases: DirectPurchasesPort,
  /** The names of buyers by code; a code without one is served without a name. */
  buyerNames: (cuis: readonly string[]) => Promise<ReadonlyMap<string, string>>
): FlowsRepo => {
  const wanted = (options: FlowReadOptions | undefined): boolean =>
    options?.excludeFlowTypes?.includes(DIRECT_PURCHASE_FLOW) !== true;
  const buyers = async (
    cui: string,
    limit: number
  ): Promise<Result<readonly Counterparty[], ApiError>> => {
    const read = await purchases.buyersOf(cui, limit);
    if (read.isErr()) return err(read.error);
    try {
      const names = await buyerNames(read.value.map((row) => row.cui));
      return ok(
        read.value.map((row) => ({
          cui: row.cui,
          name: names.get(row.cui) ?? null,
          flowType: DIRECT_PURCHASE_FLOW,
          totalAmountRon: row.totalAmountRon,
          flowCount: row.count,
        }))
      );
    } catch (error) {
      return err(databaseError('the names of a supplier’s buyers could not be read', error));
    }
  };
  const rowsOf = (limit: number): number => Math.min(Math.max(limit, 1), 100);

  return {
    ...flows,
    getFlowSummary: async (cui, direction, includeYearBreakdown = false, options) => {
      const summary = await flows.getFlowSummary(cui, direction, includeYearBreakdown, options);
      if (summary.isErr() || !wanted(options)) return summary;
      const read = await purchases.yearsOf(cui, direction);
      return read.map((found) =>
        withPurchaseYears(summary.value, found?.years ?? [], includeYearBreakdown)
      );
    },
    getTopCounterparties: async (cui, direction, limit, options) => {
      const others = await flows.getTopCounterparties(cui, direction, limit, options);
      if (others.isErr() || direction !== 'in' || !wanted(options)) return others;
      const read = await buyers(cui, limit);
      return read.map((rows) => mergeCounterparties(others.value, rows, rowsOf(limit)));
    },
    getIncomingMoney: async (cui, limit, options) => {
      const money = await flows.getIncomingMoney(cui, limit, options);
      if (money.isErr()) return money;
      if (!wanted(options)) {
        const through = await purchases.through();
        return through.map((day) => ({ ...money.value, directPurchasesThrough: day }));
      }
      const read = await purchases.yearsOf(cui, 'in');
      if (read.isErr()) return err(read.error);
      const found = read.value;
      if (found === null) return money;
      const payers =
        options?.omitTopPayers === true || found.years.length === 0
          ? ok([])
          : await buyers(cui, limit);
      return payers.map((rows) => ({
        ...money.value,
        summary: withPurchaseYears(money.value.summary, found.years, true),
        topPayers: mergeCounterparties(money.value.topPayers, rows, rowsOf(limit)),
        directPurchasesThrough: found.through,
      }));
    },
  };
};
