/** Amounts that the server computes are numbers, and answer with their exact value. */
import { ok } from 'neverthrow';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildRedesignApp } from '@/app/build-redesign-app.js';
import { maskGraphqlResponse, noteAmount } from '@/common/privacy/amounts.js';
import { CNP_PLACEHOLDER, maskCnpJson } from '@/common/privacy/cnp.js';
import { legacyDecimal } from '@/modules/budget/core/legacy-analytics/decimal.js';
import { makeBudgetGroupedResolvers } from '@/modules/budget/shell/graphql/legacy/grouped-resolvers.js';
import { budgetGroupedTypeDefs } from '@/modules/budget/shell/graphql/legacy/grouped-typedefs.js';
import { budgetLegacyTypeDefs } from '@/modules/budget/shell/graphql/legacy/typedefs.js';
import { companyAnalysisTypeDefs } from '@/modules/companies/shell/graphql/analytics-typedefs.js';
import { companiesTypeDefs } from '@/modules/companies/shell/graphql/typedefs.js';

import { noNaturalPersonForms } from '../fixtures/natural-person-forms.js';

import type { FastifyInstance } from 'fastify';

// Synthetic digits.
const digits = '1800101401237';
const whole = `${digits}.00`;
const text = `mențiune ${digits}`;
const masked = `mențiune ${CNP_PLACEHOLDER}`;

/** A classification of the budget: its amount is a sum over many records. */
const classification = (amount: number) => ({
  functional_code: '68.50.03',
  functional_name: text,
  economic_code: null,
  economic_name: null,
  amount: legacyDecimal(amount),
  count: 1,
});
const fraction = Number(`123.${digits}`);
const pageInfo = { totalCount: 2, hasNextPage: false, hasPreviousPage: false };
const classifications = {
  pageInfo,
  nodes: [classification(Number(digits)), classification(fraction)],
};
const budget = makeBudgetGroupedResolvers({
  grouped: {
    entities: () => Promise.resolve(ok({ nodes: [], pageInfo })),
    classifications: () => Promise.resolve(ok(classifications)),
  },
  classificationAnalytics: () => Promise.resolve(ok(classifications)),
  naturalPersonForms: noNaturalPersonForms,
  factors: { yearly: () => Promise.resolve(ok(null)) },
  population: { scopedPopulation: () => Promise.resolve(ok(null)) },
});

describe('amounts in a GraphQL answer', () => {
  let app: FastifyInstance;
  const ask = async (query: string) =>
    (await app.inject({ method: 'POST', url: '/api/v1/graphql', payload: { query } })).json<{
      data: Record<string, unknown>;
      errors?: unknown;
    }>();

  beforeAll(async () => {
    ({ app } = await buildRedesignApp({
      logLevel: 'silent',
      modules: [],
      kernelConfig: {
        prodDatabaseUrl: 'postgres://unused:unused@127.0.0.1:1/unused',
        meiliHost: '',
        meiliApiKey: '',
        opensearchUrl: '',
        loadHiddenNames: () => Promise.resolve([]),
      },
      graphqlSlices: [
        { source: 'companies', typeDefs: `${companiesTypeDefs}\n\n${companyAnalysisTypeDefs}` },
        { source: 'budget', typeDefs: `${budgetLegacyTypeDefs}\n${budgetGroupedTypeDefs}` },
        {
          source: 'probe',
          typeDefs: `
            type ProbeRow { amount: Float later: Float sum: String note: String code: CUI extra: JSON }
            extend type Query { probe: ProbeRow! probePurchase: MoneyFlow! probeFailure: String }
          `,
        },
      ],
      graphqlResolvers: {
        Query: {
          ...(budget['Query'] as object),
          executionAnalytics: () => [{ data: [{ y: fraction }, { y: 15.75 }, { y: -fraction }] }],
          companyAnalysisStats: () => ({ metrics: [{ sum: whole }, { sum: text }, { sum: null }] }),
          probe: () => ({
            amount: Number(digits),
            sum: whole,
            later: () => Promise.resolve(fraction),
            note: String(fraction),
            code: digits,
            extra: { sum: whole, ratio: fraction },
          }),
          probePurchase: () => ({ amountRon: whole, amountEur: '15.75', title: whole }),
          probeFailure: () => {
            throw new Error(text);
          },
        },
      },
    }));
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  it('keeps the sums that the server computes', async () => {
    const { data } = await ask(`{
      budget: aggregatedLineItems(filter: { account_category: ch, report_period: { type: YEAR, selection: { dates: ["2024"] } } }) {
        rows: nodes { ...F }
      }
      companyAnalysisStats { metrics { sum } }
    } fragment F on AggregatedLineItem { eur: amount amount: functional_name }`);
    expect(data).toEqual({
      budget: {
        rows: [
          { eur: Number(digits), amount: masked },
          { eur: fraction, amount: masked },
        ],
      },
      companyAnalysisStats: { metrics: [{ sum: whole }, { sum: masked }, { sum: null }] },
    });
  });

  it('keeps the decimals of a computed number', async () => {
    const { data } = await ask('{ executionAnalytics(inputs: []) { data { y } } probe { later } }');
    expect(data).toEqual({
      executionAnalytics: [{ data: [{ y: fraction }, { y: 15.75 }, { y: -fraction }] }],
      probe: { later: fraction },
    });
  });

  it('leaves the amount of one purchase as it was, and every other field', async () => {
    const answer = await ask(`{
      executionAnalytics(inputs: []) { data { y } }
      probe { amount sum y: note code extra }
      probePurchase { amountRon amountEur title }
      probeFailure
    }`);
    const hidden = `${CNP_PLACEHOLDER}.00`;
    expect(answer).toMatchObject({
      data: {
        executionAnalytics: [{ data: [{ y: fraction }, { y: 15.75 }, { y: -fraction }] }],
        probe: {
          amount: CNP_PLACEHOLDER,
          sum: hidden,
          y: `123.${CNP_PLACEHOLDER}`,
          code: CNP_PLACEHOLDER,
          extra: { sum: hidden, ratio: CNP_PLACEHOLDER },
        },
        probePurchase: { amountRon: hidden, amountEur: '15.75', title: hidden },
        probeFailure: null,
      },
      errors: [{ message: masked }],
    });
  });
});

describe('the numbers noted for one reply', () => {
  const amount = fraction;
  const path = ['budget', 'rows', 0, 'amount'];

  it('are not used when the value, the shape or the encoding of the body differs', () => {
    const reply = {};
    for (const body of [
      JSON.stringify({ data: { budget: { rows: [{ amount: Number(digits) }] } } }),
      JSON.stringify({ data: { budget: null }, errors: [{ message: text }] }),
      JSON.stringify({ data: { other: amount } }),
      `{"data":{"budget":{"rows":[{"amount":${String(amount)}}]}},"other":1e2}`,
      '{',
    ]) {
      noteAmount(reply, path, amount);
      expect(maskGraphqlResponse(body, reply)).toEqual(maskCnpJson(body));
    }
  });

  it('are used once, and leave a body of numbers alone byte for byte', () => {
    for (const value of [amount, whole]) {
      const reply = {};
      const body = JSON.stringify({ data: { budget: { rows: [{ amount: value }] } } });
      noteAmount(reply, path, value);
      expect(maskGraphqlResponse(body, reply)).toEqual({ text: body, count: 0 });
      expect(maskGraphqlResponse(body, reply)).toEqual(maskCnpJson(body));
    }
  });

  it('are numbers only', () => {
    for (const value of [text, `${whole} lei`, ` ${whole}`, `${digits}.${digits}`, null, {}]) {
      const reply = {};
      const body = JSON.stringify({ data: { budget: { rows: [{ amount: value }] } } });
      noteAmount(reply, path, value);
      expect(maskGraphqlResponse(body, reply)).toEqual(maskCnpJson(body));
    }
  });
});
