/**
 * Shared Kernel — Flows repo (foundation §4.3, §14.6).
 *
 * The ONLY repo that reads `flows.money_flows`. Authoritative for the unified
 * entity-360 flow summary / counterparty network / cross-source totals (the
 * grain gate, §14.6) — source-native top-N/HHI stays in source modules.
 * No read returns a kind whose amounts the source does not allocate (`UNALLOCATED_FLOW_TYPES`), nor a
 * direct purchase: those come from the reviewed release (`withDirectPurchases`).
 *
 * Money amounts are returned as strings (numeric → string), never floats.
 * Bigint ids are strings. List uses the kernel cursor envelope keyed on
 * (flow_date, flow_id); the `fhash` binds the cursor to the active filter set.
 */

import { sql, type Kysely } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  organizationIdentifierIsServable,
  organizationRowIsPublic,
} from './organization-privacy.js';
import { DIRECT_PURCHASE_FLOW } from '../../core/direct-purchases.js';
import { databaseError, invalidInput, type ApiError } from '../../core/errors.js';
import { filterHash } from '../../core/filters/derive.js';
import { oneKindTotal } from '../../core/flow-totals.js';
import { buildNextCursor, decodeCursor, type CursorPage } from '../../core/pagination.js';
import {
  UNALLOCATED_FLOW_TYPES,
  isWithheldOrganizationIdentifier,
  type Counterparty,
  type CounterpartyNetwork,
  type FlowAggregateGroup,
  type FlowDirection,
  type FlowSummary,
  type FlowTypeBreakdown,
  type FlowYearBreakdown,
  type IncomingMoney,
  type MoneyFlow,
  type NetworkEdge,
  type NetworkNode,
} from '../../core/types.js';
import { withheldIdentifier } from '../../core/usecases/entity-360.js';
import { isPlaceholderName } from '../../core/usecases/organization-labels.js';

import type { FlowListOptions, FlowReadOptions, FlowsRepo } from '../../core/ports.js';
import type { ProdDatabase } from '../db/types.js';

type Db = Kysely<ProdDatabase>;

const cuiColumnFor = (direction: FlowDirection): 'payer_cui' | 'payee_cui' =>
  direction === 'in' ? 'payee_cui' : 'payer_cui';

/**
 * The kernel's served-identifier rule on a party column (PRJ-NY8D): a party
 * code is returned only when it has at most `MAX_SERVED_CUI_DIGITS` characters.
 * The test is on the column's text, so a code written longer with a prefix is
 * left out too; a flow with no code on that side passes. Applied in SQL, before
 * any ranking, limit or page cut, so a row that is left out never takes a place.
 */
const servedCode = (column: 'payer_cui' | 'payee_cui') => organizationIdentifierIsServable(column);

/**
 * A party read asked FOR a longer code gets the kernel's typed refusal before
 * any statement (the same answer whether or not a row exists). `makeFlowsRepo`
 * applies it to itself. A decorator that reads for the queried code before the
 * repository does is wrapped in it again, so the refusal still comes first.
 */
export const withPartyCodeRefusal = (flows: FlowsRepo): FlowsRepo => ({
  ...flows,
  getTopCounterparties: async (cui, direction, limit, options) =>
    isWithheldOrganizationIdentifier(cui)
      ? err(withheldIdentifier())
      : flows.getTopCounterparties(cui, direction, limit, options),
  getIncomingMoney: async (cui, limit, options) =>
    isWithheldOrganizationIdentifier(cui)
      ? err(withheldIdentifier())
      : flows.getIncomingMoney(cui, limit, options),
  listFlows: async (cui, options) =>
    isWithheldOrganizationIdentifier(cui)
      ? err(withheldIdentifier())
      : flows.listFlows(cui, options),
  getCounterpartyNetwork: async (rootCui, depth, nodeLimit, options) =>
    isWithheldOrganizationIdentifier(rootCui)
      ? err(withheldIdentifier())
      : flows.getCounterpartyNetwork(rootCui, depth, nodeLimit, options),
});

/** Stable filter hash for a flow list query (binds the cursor — §14.3). */
const flowFhash = (cui: string, o: FlowListOptions): string =>
  filterHash(
    JSON.stringify({
      cui,
      dir: o.direction,
      ft: o.flowType ?? null,
      // Only when set: a cursor issued before exclusions existed keeps its hash.
      ...(o.excludeFlowTypes !== undefined &&
        o.excludeFlowTypes.length > 0 && { ex: o.excludeFlowTypes }),
      yf: o.yearFrom ?? null,
      yt: o.yearTo ?? null,
    })
  );

/**
 * M2: the flows-side counterparty name is whatever the source contract spelled
 * (diacritics dropped, `RO`+CUI prefixes, old abbreviations). The canonical
 * `core.organizations.name` replaces it when the counterparty CUI is a known org
 * (any kind — many payers are public entities); the flows-side name stays the
 * fallback. Public rows only, as every identity read of the kernel. Bounded by the
 * ≤100 top-N, so it is one small extra lookup.
 */
export const canonicalNames = async (
  db: Db,
  cuis: readonly string[]
): Promise<ReadonlyMap<string, string>> => {
  const names = new Map<string, string>();
  if (cuis.length === 0) return names;
  const orgs = await db
    .selectFrom('core.organizations')
    .select(['cui', 'name'])
    .where('cui', 'in', [...cuis])
    .where(organizationRowIsPublic('privacy_class'))
    .execute();
  // 23,093 `kind='unknown'` rows are minted placeholders whose name IS the
  // CUI (measured 2026-08-25) — overlaying one DEGRADES a real flows-side
  // name into a bare number. Same predicate as the kernel labels path.
  // A placeholder counterparty whose flows-side name is ALSO null serves
  // name:null (cui rides in its own field) — honest "name unknown", never
  // the CUI masquerading as a name.
  for (const o of orgs)
    if (o.cui !== null && !isPlaceholderName(o.name, o.cui)) names.set(o.cui, o.name);
  return names;
};

/** One row of the incoming-money totals statement; `part` says which answer it belongs to. */
interface IncomingMoneyRow {
  /** 1 summary, 2 per flow type, 3 per (year, flow type). */
  readonly part: number;
  readonly flow_year: number | null;
  readonly flow_type: string | null;
  readonly count: string;
  readonly known: string | null;
  /** Null for the summary: it spans flow types, whose sums are never added. */
  readonly total: string | null;
  readonly min_year: number | null;
  readonly max_year: number | null;
}

/** One top (payer, flow type) of the payers statement (it keeps only payers with a code). */
interface IncomingPayerRow {
  readonly cui: string;
  readonly flow_type: string;
  readonly name: string | null;
  readonly total: string;
  readonly count: string;
}

/**
 * The kinds a read leaves out: always those without allocated amounts and the direct purchases of
 * this table, and those its caller names.
 */
const leftOut = (options: Pick<FlowReadOptions, 'excludeFlowTypes'>): string[] => [
  ...new Set([
    ...UNALLOCATED_FLOW_TYPES,
    DIRECT_PURCHASE_FLOW,
    ...(options.excludeFlowTypes ?? []),
  ]),
];

const readFlows = (db: Db): FlowsRepo => ({
  async getFlowSummary(
    cui: string,
    direction: FlowDirection,
    includeYearBreakdown = false,
    options: FlowReadOptions = {}
  ): Promise<Result<FlowSummary, ApiError>> {
    const col = cuiColumnFor(direction);
    const excluded = leftOut(options);
    try {
      // The per-(year, flow_type) breakdown is an EXTRA aggregate over money_flows;
      // only run it when a caller needs it (Company.publicMoney). The entity-360 hot
      // path exposes only byFlowType, so it leaves this off and gets an empty byYear.
      const yearBreakdownQuery = includeYearBreakdown
        ? db
            .selectFrom('flows.money_flows')
            .select([
              'flow_year',
              'flow_type',
              sql<string>`count(*)`.as('count'),
              sql<string>`count(amount_ron)`.as('known_amount_count'),
              sql<string>`coalesce(sum(amount_ron), 0)`.as('total'),
            ])
            .where(col, '=', cui)
            .where('flow_type', 'not in', excluded)
            .groupBy(['flow_year', 'flow_type'])
            .orderBy(sql`flow_year desc nulls last`)
            .orderBy(sql`sum(amount_ron) desc nulls last`)
            .execute()
        : Promise.resolve([]);

      const [summary, breakdown, yearBreakdown] = await Promise.all([
        db
          .selectFrom('flows.money_flows')
          .select([
            sql<string>`count(*)`.as('count'),
            sql<string>`count(amount_ron)`.as('known_amount_count'),
            sql<number | null>`min(flow_year)`.as('min_year'),
            sql<number | null>`max(flow_year)`.as('max_year'),
          ])
          .where(col, '=', cui)
          .where('flow_type', 'not in', excluded)
          .executeTakeFirst(),
        db
          .selectFrom('flows.money_flows')
          .select([
            'flow_type',
            sql<string>`count(*)`.as('count'),
            sql<string>`count(amount_ron)`.as('known_amount_count'),
            sql<string>`coalesce(sum(amount_ron), 0)`.as('total'),
          ])
          .where(col, '=', cui)
          .where('flow_type', 'not in', excluded)
          .groupBy('flow_type')
          .execute(),
        yearBreakdownQuery,
      ]);

      const byFlowType: FlowTypeBreakdown[] = breakdown.map((r) => ({
        flowType: r.flow_type,
        count: Number(r.count),
        knownAmountCount: Number(r.known_amount_count),
        totalAmountRon: r.total,
      }));

      const byYear: FlowYearBreakdown[] = yearBreakdown.map((r) => ({
        year: r.flow_year,
        flowType: r.flow_type,
        count: Number(r.count),
        knownAmountCount: Number(r.known_amount_count),
        totalAmountRon: r.total,
      }));

      return ok({
        direction,
        count: Number(summary?.count ?? 0),
        knownAmountCount: Number(summary?.known_amount_count ?? 0),
        totalAmountRon: oneKindTotal(byFlowType),
        minYear: summary?.min_year ?? null,
        maxYear: summary?.max_year ?? null,
        byFlowType,
        byYear,
      });
    } catch (error) {
      return err(databaseError('getFlowSummary failed', error));
    }
  },

  async getTopCounterparties(
    cui: string,
    direction: FlowDirection,
    limit: number,
    options: FlowReadOptions = {}
  ): Promise<Result<readonly Counterparty[], ApiError>> {
    const excluded = leftOut(options);
    const self = cuiColumnFor(direction);
    const cp = self === 'payee_cui' ? 'payer_cui' : 'payee_cui';
    const cpName = cp === 'payer_cui' ? 'payer_name' : 'payee_name';
    const cappedLimit = Math.min(Math.max(limit, 1), 100);
    try {
      const rows = await db
        .selectFrom('flows.money_flows')
        .select([
          sql.ref(cp).as('cp_cui'),
          'flow_type',
          sql<string | null>`max(${sql.ref(cpName)})`.as('cp_name'),
          sql<string>`coalesce(sum(amount_ron), 0)`.as('total'),
          sql<string>`count(*)`.as('flow_count'),
        ])
        .where(self, '=', cui)
        .where(cp, 'is not', null)
        .where(servedCode(cp))
        .where('flow_type', 'not in', excluded)
        .groupBy([cp, 'flow_type'])
        .orderBy(sql`sum(amount_ron) desc nulls last`)
        .limit(cappedLimit)
        .execute();

      const canonicalName = await canonicalNames(
        db,
        rows.map((r) => r.cp_cui).filter((c): c is string => c !== null)
      );

      return ok(
        rows.map((r) => ({
          cui: r.cp_cui as string,
          name: canonicalName.get(r.cp_cui as string) ?? r.cp_name,
          flowType: r.flow_type,
          totalAmountRon: r.total,
          flowCount: Number(r.flow_count),
        }))
      );
    } catch (error) {
      return err(databaseError('getTopCounterparties failed', error));
    }
  },

  /**
   * Company.publicMoney: two statements, one after the other on ONE held pool connection,
   * and the canonical-name lookup after them on the same connection:
   *  1. the payee's flows grouped by (flow_year, flow_type), as getFlowSummary's per-year
   *     read does; the summary and the per-type rows are rolled up from those groups in the
   *     same statement (numeric partial sums add exactly, counts add, min/max of the group
   *     years are those of the rows; the summary has no sum, it spans flow types);
   *  2. getTopCounterparties' read for direction 'in', with payer code and flow type as tiebreak.
   * Each is a plain aggregate the planner can run with parallel workers, and each keeps the
   * pool's statement timeout to itself, as the pair's statements did. Two snapshots, as the
   * pair had.
   */
  async getIncomingMoney(
    cui: string,
    limit: number,
    options: FlowReadOptions = {}
  ): Promise<Result<IncomingMoney, ApiError>> {
    const excluded = leftOut(options);
    const cappedLimit = Math.min(Math.max(limit, 1), 100);
    const payeeFlows = sql`payee_cui = ${cui} and flow_type not in (${sql.join(excluded)})`;
    try {
      return await db.connection().execute(async (conn) => {
        const { rows } = await sql<IncomingMoneyRow>`
          with a as (
            select flow_year, flow_type, count(*) as n, count(amount_ron) as known,
                   sum(amount_ron) as total
              from flows.money_flows
             where ${payeeFlows}
             group by flow_year, flow_type
          )
          select * from (
            select 1 as part, null::int as flow_year, null::text as flow_type,
                   coalesce(sum(n), 0)::bigint as count, coalesce(sum(known), 0)::bigint as known,
                   null::numeric as total, null::numeric as sort_total,
                   min(flow_year) as min_year, max(flow_year) as max_year
              from a
            union all
            select 2, null, flow_type, sum(n)::bigint, sum(known)::bigint,
                   coalesce(sum(total), 0), sum(total), null, null
              from a group by flow_type
            union all
            select 3, flow_year, flow_type, n, known, coalesce(total, 0), total, null, null
              from a
          ) r
          order by part, flow_year desc nulls last, sort_total desc nulls last, flow_type
        `.execute(conn);
        const payers =
          options.omitTopPayers === true
            ? []
            : (
                await sql<IncomingPayerRow>`
          select payer_cui as cui, flow_type, max(payer_name) as name,
                 coalesce(sum(amount_ron), 0) as total, count(*) as count
            from flows.money_flows
           where ${payeeFlows} and payer_cui is not null and ${servedCode('payer_cui')}
           group by payer_cui, flow_type
           order by sum(amount_ron) desc nulls last, payer_cui, flow_type limit ${cappedLimit}
        `.execute(conn)
              ).rows;
        const canonicalName = await canonicalNames(
          conn,
          payers.map((r) => r.cui)
        );

        const part = (n: number) => rows.filter((r) => r.part === n);
        const summary = part(1)[0];
        const byFlowType = part(2).map((r): FlowTypeBreakdown => ({
          flowType: r.flow_type ?? '',
          count: Number(r.count),
          knownAmountCount: Number(r.known ?? 0),
          totalAmountRon: r.total ?? '0',
        }));
        return ok({
          summary: {
            direction: 'in',
            count: Number(summary?.count ?? 0),
            knownAmountCount: Number(summary?.known ?? 0),
            totalAmountRon: oneKindTotal(byFlowType),
            minYear: summary?.min_year ?? null,
            maxYear: summary?.max_year ?? null,
            byFlowType,
            byYear: part(3).map((r): FlowYearBreakdown => ({
              year: r.flow_year,
              flowType: r.flow_type ?? '',
              count: Number(r.count),
              knownAmountCount: Number(r.known ?? 0),
              totalAmountRon: r.total ?? '0',
            })),
          },
          topPayers: payers.map((r) => ({
            cui: r.cui,
            name: canonicalName.get(r.cui) ?? r.name,
            flowType: r.flow_type,
            totalAmountRon: r.total,
            flowCount: Number(r.count),
          })),
          directPurchasesThrough: null,
        });
      });
    } catch (error) {
      return err(databaseError('getIncomingMoney failed', error));
    }
  },

  async listFlows(
    cui: string,
    options: FlowListOptions
  ): Promise<Result<CursorPage<MoneyFlow>, ApiError>> {
    const col = cuiColumnFor(options.direction);
    const limit = Math.min(Math.max(options.limit, 1), 500);
    const fhash = flowFhash(cui, options);

    // Decode + validate the cursor against the active filter set at this
    // boundary (rejects filter-mismatched cursors — §14.3).
    let cursorKeys: readonly string[] | undefined;
    if (options.cursor !== undefined) {
      const decoded = decodeCursor(options.cursor, { sort: 'flow_date', dir: 'desc', fhash });
      if (decoded.isErr()) return err(decoded.error);
      cursorKeys = decoded.value.keys;
    }

    try {
      // A flow with a longer code on EITHER side is left out whole: its title and
      // names are not served beside a blanked code.
      let query = db
        .selectFrom('flows.money_flows')
        .where(col, '=', cui)
        .where(servedCode('payer_cui'))
        .where(servedCode('payee_cui'));
      if (options.flowType !== undefined) query = query.where('flow_type', '=', options.flowType);
      const excluded = leftOut(options);
      query = query.where('flow_type', 'not in', excluded);
      if (options.yearFrom !== undefined) query = query.where('flow_year', '>=', options.yearFrom);
      if (options.yearTo !== undefined) query = query.where('flow_year', '<=', options.yearTo);

      // Keyset on (flow_date desc nulls last, flow_id desc). flow_id is bigint:
      // compare as ::bigint (NOT lexicographic text). The next-cursor encoder
      // coalesces a null last-date to a sentinel, so cDate is always a real date
      // here for the non-null page; the trailing null-date rows are reached only
      // after the non-null pages are exhausted.
      if (cursorKeys?.length === 2) {
        const cDate = cursorKeys[0] ?? '';
        const cId = cursorKeys[1] ?? '';
        if (cDate === '' || !/^\d+$/u.test(cId)) {
          return err(invalidInput('malformed cursor; restart pagination', 'cursor'));
        }
        query = query.where(
          sql<boolean>`(flow_date < ${cDate}::date or (flow_date = ${cDate}::date and flow_id < ${cId}::bigint))`
        );
      }

      const rows = await query
        .select([
          'flow_id',
          'flow_type',
          'source_id',
          'source_ref',
          'payer_cui',
          'payer_name',
          'payer_org_id',
          'payee_cui',
          'payee_name',
          'payee_org_id',
          'amount_ron',
          'amount_eur',
          'currency',
          'flow_date',
          'flow_year',
          'title',
          'classification_system',
          'classification_code',
          'county_name',
        ])
        .orderBy(sql`flow_date desc nulls last`)
        .orderBy('flow_id', 'desc')
        .limit(limit + 1)
        .execute();

      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;

      const items: MoneyFlow[] = page.map((r) => ({
        flowId: r.flow_id,
        flowType: r.flow_type,
        sourceId: r.source_id,
        sourceRef: r.source_ref,
        payerCui: r.payer_cui,
        payerName: r.payer_name,
        payerOrgId: r.payer_org_id,
        payeeCui: r.payee_cui,
        payeeName: r.payee_name,
        payeeOrgId: r.payee_org_id,
        amountRon: r.amount_ron,
        amountEur: r.amount_eur,
        currency: r.currency,
        flowDate: r.flow_date,
        flowYear: r.flow_year,
        title: r.title,
        classificationSystem: r.classification_system,
        classificationCode: r.classification_code,
        countyName: r.county_name,
      }));

      let next: string | null = null;
      if (hasMore) {
        const last = page[page.length - 1];
        if (last !== undefined) {
          next = buildNextCursor({
            sort: 'flow_date',
            dir: 'desc',
            fhash,
            lastKeys: [last.flow_date ?? '1900-01-01', last.flow_id],
          });
        }
      }

      return ok({ items, next });
    } catch (error) {
      return err(databaseError('listFlows failed', error));
    }
  },

  async getCounterpartyNetwork(
    rootCui: string,
    depth: number,
    nodeLimit: number,
    options: FlowReadOptions = {}
  ): Promise<Result<CounterpartyNetwork, ApiError>> {
    const excluded = leftOut(options);
    const effectiveDepth = Math.min(Math.max(depth, 1), 2);
    const effectiveNodeLimit = Math.min(Math.max(nodeLimit, 1), 50);

    // Each side ranks and limits inside its own subquery: an ORDER BY or LIMIT of
    // one side written after the UNION is not a statement Postgres accepts.
    const directRows = async (cui: string, perSide: number) => {
      const paid = db
        .selectFrom('flows.money_flows')
        .select([
          'payee_cui as cp_cui',
          sql<string | null>`max(payee_name)`.as('cp_name'),
          sql<string>`'out'`.as('direction'),
          sql<string>`coalesce(sum(amount_ron), 0)`.as('total'),
          sql<string>`count(*)`.as('flow_count'),
        ])
        .where('payer_cui', '=', cui)
        .where('payee_cui', 'is not', null)
        .where(servedCode('payee_cui'))
        .where('flow_type', 'not in', excluded)
        .groupBy('payee_cui')
        .orderBy(sql`sum(amount_ron) desc nulls last`)
        .limit(perSide);
      const received = db
        .selectFrom('flows.money_flows')
        .select([
          'payer_cui as cp_cui',
          sql<string | null>`max(payer_name)`.as('cp_name'),
          sql<string>`'in'`.as('direction'),
          sql<string>`coalesce(sum(amount_ron), 0)`.as('total'),
          sql<string>`count(*)`.as('flow_count'),
        ])
        .where('payee_cui', '=', cui)
        .where('payer_cui', 'is not', null)
        .where(servedCode('payer_cui'))
        .where('flow_type', 'not in', excluded)
        .groupBy('payer_cui')
        .orderBy(sql`sum(amount_ron) desc nulls last`)
        .limit(perSide);
      return db
        .selectFrom(paid.as('paid'))
        .selectAll()
        .unionAll(db.selectFrom(received.as('received')).selectAll())
        .execute();
    };

    try {
      const nodes = new Map<string, NetworkNode>();
      const edges: NetworkEdge[] = [];

      const rootOrg = await db
        .selectFrom('core.organizations')
        .select(['name'])
        .where('cui', '=', rootCui)
        .where(organizationRowIsPublic('privacy_class'))
        .limit(1)
        .executeTakeFirst();
      nodes.set(rootCui, {
        cui: rootCui,
        name: rootOrg?.name ?? rootCui,
        totalIn: '0',
        totalOut: '0',
      });

      const addEdge = (from: string, to: string, amount: string, count: number): void => {
        edges.push({ payerCui: from, payeeCui: to, totalAmount: amount, flowCount: count });
      };

      for (const row of await directRows(rootCui, effectiveNodeLimit)) {
        const cpCui = row.cp_cui;
        if (cpCui === null) continue;
        if (!nodes.has(cpCui)) {
          nodes.set(cpCui, {
            cui: cpCui,
            name: row.cp_name ?? cpCui,
            totalIn: '0',
            totalOut: '0',
          });
        }
        if (row.direction === 'out') addEdge(rootCui, cpCui, row.total, Number(row.flow_count));
        else addEdge(cpCui, rootCui, row.total, Number(row.flow_count));
      }

      if (effectiveDepth >= 2) {
        const depth1 = [...nodes.keys()].filter((c) => c !== rootCui);
        for (const d1 of depth1) {
          if (nodes.size >= effectiveNodeLimit) break;
          const perNode = Math.min(5, effectiveNodeLimit - nodes.size);
          for (const row of await directRows(d1, perNode)) {
            if (nodes.size >= effectiveNodeLimit) break;
            const cpCui = row.cp_cui;
            if (cpCui === null) continue;
            if (!nodes.has(cpCui)) {
              nodes.set(cpCui, {
                cui: cpCui,
                name: row.cp_name ?? cpCui,
                totalIn: '0',
                totalOut: '0',
              });
            }
            if (row.direction === 'out') addEdge(d1, cpCui, row.total, Number(row.flow_count));
            else addEdge(cpCui, d1, row.total, Number(row.flow_count));
          }
        }
      }

      return ok({ rootCui, depth: effectiveDepth, nodes: [...nodes.values()], edges });
    } catch (error) {
      return err(databaseError('getCounterpartyNetwork failed', error));
    }
  },

  async aggregateFlows(
    groupBy: 'year' | 'flow_type' | 'county' | 'cpv',
    filters: { flowType?: string; yearFrom?: number; yearTo?: number }
  ): Promise<Result<readonly FlowAggregateGroup[], ApiError>> {
    const groupExpr =
      groupBy === 'year'
        ? sql<string>`flow_year::text`
        : groupBy === 'flow_type'
          ? sql<string>`flow_type`
          : groupBy === 'county'
            ? sql<string>`county_name`
            : sql<string>`left(classification_code, 4)`;

    try {
      let query = db.selectFrom('flows.money_flows').where('flow_type', 'not in', leftOut({}));
      if (filters.flowType !== undefined) query = query.where('flow_type', '=', filters.flowType);
      if (filters.yearFrom !== undefined) query = query.where('flow_year', '>=', filters.yearFrom);
      if (filters.yearTo !== undefined) query = query.where('flow_year', '<=', filters.yearTo);
      if (groupBy === 'cpv') {
        query = query
          .where('classification_system', '=', 'cpv')
          .where('classification_code', 'is not', null);
      }

      const rows = await query
        .select([
          groupExpr.as('group_key'),
          sql<string>`count(*)`.as('count'),
          sql<string>`coalesce(sum(amount_ron), 0)`.as('total'),
        ])
        .where(sql<boolean>`${groupExpr} is not null`)
        .groupBy(groupExpr)
        .orderBy(sql`sum(amount_ron) desc nulls last`)
        .limit(500)
        .execute();

      return ok(
        rows.map((r) => ({
          key: r.group_key,
          count: Number(r.count),
          totalAmountRon: r.total,
        }))
      );
    } catch (error) {
      return err(databaseError('aggregateFlows failed', error));
    }
  },
});

/** The flows repository, with the identifier refusal ahead of every party read. */
export const makeFlowsRepo = (db: Db): FlowsRepo => withPartyCodeRefusal(readFlows(db));
