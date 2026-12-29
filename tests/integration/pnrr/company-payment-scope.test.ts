import { makeExecutableSchema } from '@graphql-tools/schema';
import { graphql } from 'graphql';
import { describe, expect, it } from 'vitest';

import { makePnrrResolvers } from '@/modules/pnrr/shell/graphql/resolvers.js';
import { pnrrTypeDefs } from '@/modules/pnrr/shell/graphql/typedefs.js';
import { makePnrrMcpTools } from '@/modules/pnrr/shell/mcp/tools.js';
import { makePnrrRepo } from '@/modules/pnrr/shell/repo/pnrr-repo.js';
import { createContributorRegistry } from '@/modules/shared/core/usecases/registry.js';
import { createMcpHttpDispatcher } from '@/modules/shared/index.js';
import { scalarResolvers } from '@/modules/shared/shell/graphql/scalars.js';
import { baseTypeDefs } from '@/modules/shared/shell/graphql/typedefs.js';
import { createKernelMcpServer } from '@/modules/shared/shell/mcp/server.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

import type { PnrrPayment, PnrrPaymentAggRow } from '@/modules/pnrr/core/types.js';

const BENEFICIARY = { beneficiaryCui: { eq: '4321' } };
const BENEFICIARY_ALIAS = { beneficiaryCui: { eq: 'RO 43-21' } };
const PAYMENT_TABLE = '"pnrr"."api_payments"';
const YEAR = { year: { eq: 2025 } };
const YEAR_START = '2025-01-01';
const YEAR_END = '2025-12-31';
const PAYMENT_DATE = '2025-05-04';

type Filter = Readonly<Record<string, unknown>>;

interface PaymentQueries {
  pnrrCurrentRelease: () => Promise<{ releaseId: string }>;
  pnrrPayments: (
    parent: null,
    args: {
      filter: Filter;
      first: number;
      after?: string;
      assertReleaseId?: string;
    }
  ) => Promise<{
    edges: { node: PnrrPayment; cursor: string }[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  }>;
  pnrrPaymentAggregate: (
    parent: null,
    args: { filter: Filter; groupBy: 'year'; assertReleaseId?: string }
  ) => Promise<readonly PnrrPaymentAggRow[]>;
}

const paymentRow = (paymentKey: string, paymentDate: string | null) => ({
  payment_key: paymentKey,
  payment_date: paymentDate,
  beneficiary_cui: '4321',
  beneficiary_name: 'Beneficiar de test',
  component_code: 'C2',
  measure_fenix: null,
  measure_raw: null,
  amount_lei: '0',
  amount_eur: null,
  payment_direction: 'zero_adjustment',
  county_name: null,
  county_siruta: null,
  locality_name: null,
  caen_division: null,
  financing_source: null,
  source_system: 'pnrr_ords',
  retrieved_at: '2025-06-01T00:00:00Z',
});

const makeFixture = () => {
  const captured: CapturedQuery[] = [];
  let generation = 'legacy-payment-fixture-1';
  const db = makeCapturingDb(captured, {
    respond(sql, parameters) {
      // The historical ORDS release path uses the most recent validated promotion.
      if (sql.includes("to_regclass('etl.pnrr_releases')")) return [{ available: false }];
      if (sql.includes('etl.pnrr_projection_v2_runs')) {
        return [
          {
            run_id: generation,
            status: 'succeeded',
            source_snapshot_at: '2025-06-01T00:00:00Z',
            finished_at: '2025-06-01T01:00:00Z',
          },
        ];
      }
      if (sql.includes('etl.sync_policy')) return [];
      if (sql.includes(PAYMENT_TABLE) && sql.includes('group by')) {
        return [
          {
            key: '2025',
            cnt: '1',
            total_lei: '0',
            total_eur: null,
            lei_cnt: '1',
            eur_cnt: '0',
            gross_lei: null,
            reversal_lei: null,
            zero_cnt: '1',
          },
        ];
      }
      if (sql.includes(PAYMENT_TABLE)) {
        const rows = [
          paymentRow('payment-3', PAYMENT_DATE),
          paymentRow('payment-2', PAYMENT_DATE),
          paymentRow('payment-1', null),
        ];
        const anchor = rows.findIndex((row) => parameters.includes(row.payment_key));
        return rows.slice(anchor + 1, anchor + 1 + Number(parameters.at(-1)));
      }
      throw new Error('Unscripted PNRR statement');
    },
  });
  const repo = makePnrrRepo(db);
  const resolvers = makePnrrResolvers({
    repo,
    registry: createContributorRegistry(),
  });
  const query = resolvers['Query'] as PaymentQueries;
  const tool = makePnrrMcpTools({
    repo,
    clientBaseUrl: 'https://transparenta.eu',
  }).find((entry) => entry.name === 'aggregate_pnrr_payments');
  if (tool === undefined) throw new Error('Missing aggregate_pnrr_payments tool');
  return {
    query,
    schema: () =>
      makeExecutableSchema({
        typeDefs: [baseTypeDefs, pnrrTypeDefs],
        resolvers: { ...scalarResolvers, ...resolvers },
      }),
    async dispatch(filter: Filter) {
      const dispatcher = createMcpHttpDispatcher(() => createKernelMcpServer([tool]));
      try {
        const response = await dispatcher.dispatch({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: tool.name, arguments: { filter, groupBy: 'year' } },
        });
        expect(response?.error).toBeUndefined();
        return (response?.result as { structuredContent?: unknown }).structuredContent;
      } finally {
        await dispatcher.close();
      }
    },
    payments: () => captured.filter((entry) => entry.sql.includes(PAYMENT_TABLE)),
    callAggregate: (filter: Filter, assertReleaseId?: string) =>
      tool.handler({
        filter,
        groupBy: 'year',
        ...(assertReleaseId !== undefined && { assertReleaseId }),
      }),
    replaceRelease: () => {
      generation = 'legacy-payment-fixture-2';
    },
  };
};

describe('PNRR payment scope across MCP, GraphQL and compiled SQL', () => {
  it.each([
    ['integer year', YEAR, ['"p"."payment_date" between']],
    ['numeric-string year', { year: { eq: '2025' } }, ['"p"."payment_date" between']],
    [
      'explicit date interval',
      { paymentDate: { between: { from: YEAR_START, to: YEAR_END } } },
      ['"p"."payment_date" >=', '"p"."payment_date" <='],
    ],
  ])(
    'keeps the supported %s bounded and preserves separate zero/null currency totals',
    async (_label, time, datePredicates) => {
      const { callAggregate, payments } = makeFixture();
      const result = await callAggregate({ ...BENEFICIARY_ALIAS, ...time });
      expect(result).toMatchObject({
        ok: true,
        items: [
          {
            key: '2025',
            totalLei: '0',
            totalEur: null,
            zeroAdjustmentCount: 1,
          },
        ],
      });
      expect(payments()).toHaveLength(1);
      expect(payments()[0]?.sql).toContain('"p"."beneficiary_cui"');
      for (const predicate of datePredicates) {
        expect(payments()[0]?.sql).toContain(predicate);
      }
      expect(payments()[0]?.sql).not.toContain('year_virtual');
      expect(payments()[0]?.parameters).toEqual(
        expect.arrayContaining(['4321', YEAR_START, YEAR_END, 500])
      );
    }
  );

  it.each(
    [
      { in: [2025] },
      { gte: 2025 },
      { eq: 2025, in: [2024] },
      { eq: 2025.5 },
      { eq: null },
      [],
      2025,
    ].map((year) => ({ year }))
  )(
    'fails before reading facts for unsupported year %j alongside a valid beneficiary',
    async ({ year }) => {
      const { callAggregate, payments } = makeFixture();
      expect(await callAggregate({ ...BENEFICIARY, year })).toMatchObject({
        ok: false,
        errorType: 'InvalidInput',
      });
      expect(payments()).toEqual([]);
    }
  );

  it.each([null, {}])(
    'treats a neutral year value (%j) like omission without allowing unbounded reads',
    async (year) => {
      const { query, callAggregate, payments } = makeFixture();
      const withBeneficiary = { ...BENEFICIARY, year };
      const omitted = await query.pnrrPaymentAggregate(null, {
        filter: BENEFICIARY,
        groupBy: 'year',
      });
      expect(
        await query.pnrrPaymentAggregate(null, {
          filter: withBeneficiary,
          groupBy: 'year',
        })
      ).toEqual(omitted);
      expect(await callAggregate(withBeneficiary)).toMatchObject({
        ok: true,
        items: omitted,
      });
      const bounded = payments();
      expect(bounded).toHaveLength(3);
      expect(bounded).toEqual(bounded.map(() => bounded[0]));
      expect(bounded[0]?.parameters).toEqual(['4321', 500]);
      expect(await callAggregate({ year })).toMatchObject({
        ok: false,
        errorType: 'InvalidInput',
      });
      await expect(query.pnrrPayments(null, { filter: { year }, first: 1 })).rejects.toMatchObject({
        extensions: { code: 'INVALID_INPUT' },
      });
      expect(payments()).toHaveLength(3);
    }
  );

  it.each([false, true])(
    'resumes a GraphQL payment cursor with an equivalent filter (explicit release pin: %s)',
    async (pinned) => {
      const { query, payments } = makeFixture();
      const pin = pinned ? { assertReleaseId: (await query.pnrrCurrentRelease()).releaseId } : {};
      const page = await query.pnrrPayments(null, {
        filter: BENEFICIARY,
        first: 1,
        ...pin,
      });
      const after = page.pageInfo.endCursor;
      expect(after).toBeTypeOf('string');
      if (after === null) throw new Error('Missing page cursor');
      expect(page.edges.map(({ node }) => node.paymentKey)).toEqual(['payment-3']);
      expect(page.pageInfo.hasNextPage).toBe(true);
      expect(page.edges[0]?.cursor).toBe(after);

      const next = await query.pnrrPayments(null, {
        filter: { ...BENEFICIARY_ALIAS, year: null },
        first: 1,
        after,
        ...pin,
      });
      expect(next.edges.map(({ node }) => node.paymentKey)).toEqual(['payment-2']);
      expect(payments()[1]?.sql).toContain('p.payment_date desc nulls last');
      expect(payments()[1]?.parameters).toEqual(
        expect.arrayContaining(['4321', PAYMENT_DATE, 'payment-3', 2])
      );

      await expect(
        query.pnrrPayments(null, {
          filter: { ...BENEFICIARY, ...YEAR },
          first: 1,
          after,
          ...pin,
        })
      ).rejects.toThrow('cursor/filter mismatch');
      expect(payments()).toHaveLength(2);
    }
  );

  it('refuses stale release pins and keeps pinned and unpinned cursors separate', async () => {
    const { query, callAggregate, payments, replaceRelease } = makeFixture();
    const current = (await query.pnrrCurrentRelease()).releaseId;
    const args = { filter: BENEFICIARY, first: 1 };
    const page = await query.pnrrPayments(null, {
      ...args,
      assertReleaseId: current,
    });
    const after = page.pageInfo.endCursor;
    if (after === null) throw new Error('Missing pinned page cursor');
    await expect(query.pnrrPayments(null, { ...args, after })).rejects.toThrow(
      'cursor/filter mismatch'
    );

    replaceRelease();
    const replacement = (await query.pnrrCurrentRelease()).releaseId;
    expect(replacement).not.toBe(current);
    await expect(
      query.pnrrPayments(null, { ...args, after, assertReleaseId: current })
    ).rejects.toMatchObject({
      extensions: {
        code: 'RELEASE_MISMATCH',
        expectedReleaseId: current,
        currentReleaseId: replacement,
      },
    });
    await expect(
      query.pnrrPayments(null, {
        ...args,
        after,
        assertReleaseId: replacement,
      })
    ).rejects.toThrow('cursor/filter mismatch');
    expect(await callAggregate(YEAR, current)).toMatchObject({
      ok: false,
      errorCode: 'RELEASE_MISMATCH',
    });
    expect(payments()).toHaveLength(1);
  });
});

describe('payment wire contracts', () => {
  it('executes GraphQL pagination through tied dates and the null tail, without crossing releases', async () => {
    const { schema, query, payments } = makeFixture();
    const executable = schema();
    const source = `query Page($filter:PnrrPaymentsFilter, $after:String, $pin:ID) {
     pnrrPayments(filter:$filter, first:1, after:$after, assertReleaseId:$pin) {
       edges { cursor node { paymentKey paymentDate } }
       pageInfo { endCursor hasNextPage }
     }
   }`;
    const page = (filter: Filter, after?: string, pin?: string) =>
      graphql({
        schema: executable,
        source,
        variableValues: {
          filter,
          ...(after !== undefined && { after }),
          ...(pin !== undefined && { pin }),
        },
      });
    let after: string | undefined;
    for (const key of ['payment-3', 'payment-2', 'payment-1']) {
      const response = await page(
        after === undefined ? BENEFICIARY : { ...BENEFICIARY_ALIAS, year: null, paymentDate: null },
        after
      );
      expect(response.errors).toBeUndefined();
      const value = response.data?.['pnrrPayments'] as Awaited<
        ReturnType<PaymentQueries['pnrrPayments']>
      >;
      expect(value.edges.map(({ node }) => node.paymentKey)).toEqual([key]);
      expect(value.edges[0]?.node.paymentDate).toBe(key === 'payment-1' ? null : PAYMENT_DATE);
      expect(value.pageInfo.hasNextPage).toBe(key !== 'payment-1');
      after = value.edges[0]?.cursor;
      expect(after).toBeTypeOf('string');
      if (key === 'payment-3') {
        const changed = await page(
          BENEFICIARY,
          after,
          (await query.pnrrCurrentRelease()).releaseId
        );
        expect(changed.errors?.[0]?.message).toContain('cursor/filter mismatch');
        expect(payments()).toHaveLength(1);
      }
    }
    expect(payments()).toHaveLength(3);
    const malformed = await page({ ...BENEFICIARY, year: { in: [2025] } });
    expect(malformed.errors?.[0]?.message).toContain('PnrrPaymentsYearFilter');
    expect(payments()).toHaveLength(3);
  });
  it.each(
    [
      '2025',
      [],
      { between: null },
      { between: { start: YEAR_START } },
      { between: { from: YEAR_START, until: YEAR_END } },
    ].map((paymentDate) => ({ paymentDate }))
  )('refuses malformed date %j before any payment facts', async ({ paymentDate }) => {
    const { dispatch, payments } = makeFixture();
    expect(await dispatch({ ...BENEFICIARY, paymentDate })).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });
    expect(payments()).toHaveLength(0);
  });
  it.each([
    { paymentDate: { between: { from: '2025-02-29' } } },
    { paymentDate: { between: { to: '2025-04-31' } } },
    { paymentDate: { between: { to: '0000-01-01' } } },
    { paymentDate: { between: { from: null, to: YEAR_END } } },
    { paymentDate: { between: { from: YEAR_END, to: YEAR_START } } },
    { year: { eq: '0x7e9' } },
    { beneficiaryCui: null },
    { beneficiaryCui: {} },
    { beneficiaryCui: { eq: '82001', in: '4321' } },
    { beneficiaryCui: { eq: '82001', in: null } },
    { beneficiaryCui: { eq: false } },
    { beneficiaryCui: { eq: [] } },
    { beneficiaryCui: { eq: null } },
    { beneficiaryCui: { eq: 'J42/7/2020' } },
    { beneficiaryCui: { eq: 'Puntea 42 SRL' } },
    { beneficiaryCui: { in: ['82001', 'Puntea 42 SRL'] } },
    { beneficiaryCui: '82001' },
    { beneficiaryCUI: { eq: '82001' } },
    { contractorCui: { eq: '82001' } },
    { snapshotDate: { between: { from: YEAR_START } } },
    { year: { gte: 2025 } },
    { measureFenix: null },
    { exclude: null },
  ])('refuses invalid boundaries %j before SQL', async (extra) => {
    const { dispatch, payments } = makeFixture();
    expect(await dispatch({ ...BENEFICIARY, ...YEAR, ...extra })).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });
    expect(payments()).toHaveLength(0);
  });
  it.each(['2024-02-29', '2025-03-31'])('allows same-day range %s', async (date) => {
    const { dispatch, payments } = makeFixture();
    expect(await dispatch({ paymentDate: { between: { from: date, to: date } } })).toMatchObject({
      ok: true,
    });
    expect(payments()[0]?.parameters).toEqual([date, date, 500]);
  });
  it('distinguishes a reported zero from no EUR reporting in MCP and GraphQL', async () => {
    const { dispatch, schema, payments } = makeFixture();
    const counts = { count: 1, leiCount: 1, eurCount: 0, totalLei: '0', totalEur: null };
    expect(await dispatch(YEAR)).toMatchObject({ ok: true, items: [counts] });
    const result = await graphql({
      schema: schema(),
      source: `{
     pnrrPaymentAggregate(groupBy:year,filter:{year:{eq:2025}}){count leiCount eurCount totalLei totalEur}
    }`,
    });
    expect(result.errors).toBeUndefined();
    expect(result.data).toMatchObject({ pnrrPaymentAggregate: [counts] });
    for (const q of payments()) {
      expect(q.sql).toContain('count(p.amount_lei)');
      expect(q.sql).toContain('count(p.amount_eur)');
    }
  });
  it.each([null, {}, { between: {} }])(
    'keeps neutral dates %j bounded by a real driver',
    async (paymentDate) => {
      const { dispatch, payments } = makeFixture();
      expect(await dispatch({ ...BENEFICIARY, paymentDate })).toMatchObject({ ok: true });
      expect(payments()[0]?.parameters).toEqual(['4321', 500]);
      expect(await dispatch({ paymentDate })).toMatchObject({
        ok: false,
        errorCode: 'INVALID_INPUT',
      });
      expect(payments()).toHaveLength(1);
    }
  );
  it.each([{ from: YEAR_START }, { to: YEAR_END }, { from: YEAR_START, to: YEAR_END }])(
    'binds date endpoints %j through the SDK',
    async (between) => {
      const { dispatch, payments } = makeFixture();
      expect(await dispatch({ paymentDate: { between } })).toMatchObject({ ok: true });
      expect(payments()[0]?.parameters).toEqual([...Object.values(between), 500]);
    }
  );
  it('keeps a confirmed release ID with the aggregate but never invents one', async () => {
    const { callAggregate, query } = makeFixture();
    const pin = (await query.pnrrCurrentRelease()).releaseId;
    expect((await callAggregate(YEAR)).query).not.toHaveProperty('releaseId');
    expect((await callAggregate(YEAR, pin)).query).toMatchObject({ releaseId: pin });
  });
  it.each(['82001', 'RO 82-001', 'C.I.F. 82.001', 82001])(
    'binds one complete fiscal ID for %s',
    async (cui) => {
      const { dispatch, payments } = makeFixture();
      const answer = await dispatch({ beneficiaryCui: { eq: cui }, ...YEAR });
      expect(answer).toMatchObject({ ok: true });
      expect(payments()[0]?.parameters).toContain('82001');
    }
  );
  it('keeps an empty beneficiary list distinct from the whole year', async () => {
    const { dispatch, payments } = makeFixture();
    await dispatch({ ...YEAR, beneficiaryCui: { in: [] } });
    expect(payments()[0]?.sql.toLowerCase()).toContain('false');
  });
  it('keeps the virtual year guard at the SDK boundary', async () => {
    const { dispatch, payments } = makeFixture();
    expect(await dispatch({ ...BENEFICIARY, year: { in: [2025] } })).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });
    expect(payments()).toHaveLength(0);
    expect(await dispatch(YEAR)).toMatchObject({ ok: true });
    expect(payments()[0]?.parameters).toEqual([YEAR_START, YEAR_END, 500]);
  });
});
