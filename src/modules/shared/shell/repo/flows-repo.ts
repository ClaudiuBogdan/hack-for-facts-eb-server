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
import { summaryOfYears } from '../../core/flow-totals.js';
import { buildNextCursor, decodeCursor, type CursorPage } from '../../core/pagination.js';
import {
  UNALLOCATED_FLOW_TYPES,
  isWithheldOrganizationIdentifier,
  type Counterparty,
  type CounterpartyNetwork,
  type FlowAggregateGroup,
  type FlowDirection,
  type FlowSummary,
  type FlowYearBreakdown,
  type PnrrPaymentEvidence,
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

interface FlowsLog {
  warn(obj: unknown, msg?: string): void;
}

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

/**
 * How many records one payment flow stands for, beyond itself: `attrs.record_count` of the loader, a
 * whole number from 1 on. Without it, or with anything else there, the flow is one record.
 */
const VALID_COUNT = sql`f.attrs->>'record_count' ~ '^[1-9][0-9]{0,8}$'`;
const FURTHER_RECORDS = sql`case when ${VALID_COUNT}
                                 then (f.attrs->>'record_count')::int - 1 else 0 end`;

// The two PNRR projections use different sources and reference formats.
// Classify only the payment rows already visited for record_count. Never
// project the references themselves or infer a release from their format.
const PAYMENT_BASIS = sql`case
  when bool_or(f.source_id = 'pnrr') and bool_or(f.source_id = 'pnrr_payment_groups') then 'mixed'
  when bool_and((
    f.source_id = 'pnrr_payment_groups' and starts_with(f.source_ref, 'pnrr_payment_group:')
    and octet_length(f.source_ref) = octet_length('pnrr_payment_group:') + 32
    and right(f.source_ref, 32) !~ '[^0-9a-f]'
    and f.amount_ron is not null and ${VALID_COUNT}
  ) is true) then 'nonzero_grouped_lines'
  when bool_and((
    f.source_id = 'pnrr' and starts_with(f.source_ref, 'pnrr_payment:')
    and octet_length(f.source_ref) > octet_length('pnrr_payment:')
    and f.amount_ron <> 0 and not (f.attrs ? 'record_count')
  ) is true) then 'nonzero_payment_references'
  else 'unknown' end`;

/**
 * A party's flows on one side, one row per year and kind: the one read every summary is added up from.
 * A dated payment flow counts as the records it stands for. A missing amount covers none of
 * them. Payment flows are read a second time in the same statement, and only where the party has any: their
 * `attrs` are in no index, and a payee can have hundreds of thousands of flows of other kinds.
 * `materialized` keeps the grouping apart, so the planner can run it with parallel workers.
 */
const yearRowsOf = async (
  db: Db,
  direction: FlowDirection,
  cui: string,
  excluded: readonly string[],
  paymentEvidence = false
): Promise<readonly FlowYearBreakdown[]> => {
  const party = sql.ref(cuiColumnFor(direction));
  const { rows } = await sql<{
    flow_year: number | null;
    flow_type: string;
    flow_rows: string;
    payment_basis: PnrrPaymentEvidence['countBasis'] | null;
    count: string;
    known: string;
    total: string;
  }>`
    with g as materialized (
      select flow_year, flow_type, count(*) as n, count(amount_ron) as known,
             sum(amount_ron) as total
        from flows.money_flows
       where ${party} = ${cui} and flow_type not in (${sql.join(excluded)})
       group by flow_year, flow_type
    )
    select g.flow_year, g.flow_type, g.n as flow_rows, r.payment_basis,
           (g.n + coalesce(r.further, 0))::bigint as count,
           (g.known + coalesce(r.further, 0) - coalesce(r.missing, 0))::bigint as known,
           coalesce(g.total, 0) as total
      from g
      left join lateral (
        select sum(${FURTHER_RECORDS}) as further,
               sum(${FURTHER_RECORDS}) filter (where f.amount_ron is null) as missing,
               ${paymentEvidence ? PAYMENT_BASIS : sql`null::text`} as payment_basis
          from flows.money_flows f
         where g.flow_type = 'pnrr_payment' and f.${party} = ${cui}
           and f.flow_type = 'pnrr_payment' and f.flow_year = g.flow_year
      ) r on true`.execute(db);
  return rows.map((row) => ({
    year: row.flow_year,
    flowType: row.flow_type,
    ...(paymentEvidence &&
      row.flow_type === 'pnrr_payment' && {
        pnrrPayment: {
          flowRows: Number(row.flow_rows),
          countBasis: row.payment_basis ?? 'unknown',
        },
      }),
    count: Number(row.count),
    knownAmountCount: Number(row.known),
    totalAmountRon: row.total,
  }));
};

const COMMITMENT_FLOW = 'pnrr_commitment';
/** The source of the commitments taken from a release's project list. */
const COMMITMENT_LIST_SOURCE = 'pnrr_release_projects';

/**
 * The publisher's own day of the project list a payee's commitments were taken from. Their rows do not
 * hold it: the loader closes its receipt in the transaction that writes them, and the last one that
 * wrote, or found nothing to write, names their release. The active release can be newer than the
 * rows, so it is not asked. Null while a commitment of the payee comes from another source, and
 * after the loader put the rows of that source back.
 */
const commitmentsDayOf = async (db: Db, payee: string): Promise<string | null> => {
  const { rows } = await sql<{ day: string | null }>`
    select to_char(l.as_of at time zone 'UTC', 'YYYY-MM-DD') as day
      from (
        select n.notes ->> 'mode' as mode, n.notes ->> 'release' as release_id
          from etl.load_runs r
          cross join lateral (
            select case when pg_input_is_valid(r.notes, 'jsonb') then r.notes::jsonb end as notes
          ) n
         where r.source_id = ${COMMITMENT_LIST_SOURCE} and r.status = 'succeeded'
           and n.notes ->> 'outcome' in ('ok', 'nothing')
         order by r.finished_at desc nulls last, r.run_id desc
         limit 1
      ) run
      join etl.pnrr_release_lanes l on l.release_id = run.release_id and l.lane = 'mipe_projects'
     where run.mode <> 'switch-back'
       and not exists (
         select 1 from flows.money_flows f
          where f.payee_cui = ${payee} and f.flow_type = ${COMMITMENT_FLOW}
            and f.source_id <> ${COMMITMENT_LIST_SOURCE}
       )`.execute(db);
  return rows[0]?.day ?? null;
};

/** The day alone fails to none, with a line in the log: the sums beside it are whole without it. */
const commitmentsDayOrNone = async (
  db: Db,
  payee: string,
  log: FlowsLog
): Promise<string | null> => {
  try {
    return await commitmentsDayOf(db, payee);
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : null;
    log.warn({ code }, "The day of the PNRR commitments' list could not be read");
    return null;
  }
};

const readFlows = (db: Db, log: FlowsLog): FlowsRepo => ({
  async getFlowSummary(
    cui: string,
    direction: FlowDirection,
    includeYearBreakdown = false,
    options: FlowReadOptions = {}
  ): Promise<Result<FlowSummary, ApiError>> {
    try {
      const rows = await yearRowsOf(
        db,
        direction,
        cui,
        leftOut(options),
        includeYearBreakdown && direction === 'in'
      );
      return ok(summaryOfYears(direction, rows, includeYearBreakdown));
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
   *  1. the payee's flows by year and kind, as in getFlowSummary (`yearRowsOf`);
   *  2. getTopCounterparties' read for direction 'in', with payer code and flow type as tiebreak.
   * With `commitmentsDay` the day of the commitments' list comes last, a read of its own: a load that
   * ends between the sums and the day leaves the new day beside the earlier sums, once.
   * Each is a plain aggregate the planner can run with parallel workers, and each keeps the
   * pool's statement timeout to itself. Two snapshots, as the pair has.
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
        const rows = await yearRowsOf(conn, 'in', cui, excluded, true);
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

        // After the sums, and only for a payee that has commitments.
        const commitmentsAsOf =
          options.commitmentsDay !== true
            ? undefined
            : rows.some((row) => row.flowType === COMMITMENT_FLOW)
              ? await commitmentsDayOrNone(conn, cui, log)
              : null;

        return ok({
          summary: summaryOfYears('in', rows, true),
          topPayers: payers.map((r) => ({
            cui: r.cui,
            name: canonicalName.get(r.cui) ?? r.name,
            flowType: r.flow_type,
            totalAmountRon: r.total,
            flowCount: Number(r.count),
          })),
          directPurchasesThrough: null,
          ...(commitmentsAsOf !== undefined && { commitmentsAsOf }),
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
export const makeFlowsRepo = (db: Db, log: FlowsLog = console): FlowsRepo =>
  withPartyCodeRefusal(readFlows(db, log));
