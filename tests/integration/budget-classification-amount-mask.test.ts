import fastifyLib from 'fastify';
import mercuriusPlugin from 'mercurius';
import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { registerCnpMask } from '@/app/cnp-mask.js';
import { maskBudgetGraphqlResponse, noteBudgetAmount } from '@/common/privacy/budget-amounts.js';
import { CNP_PLACEHOLDER, maskCnpJson } from '@/common/privacy/cnp.js';
import { legacyDecimal } from '@/modules/budget/core/legacy-analytics/decimal.js';
import { makeBudgetGroupedResolvers } from '@/modules/budget/shell/graphql/legacy/grouped-resolvers.js';

import { noNaturalPersonForms } from '../fixtures/natural-person-forms.js';

// Synthetic digits from the existing CNP-mask fixture. Test both a fractional collision and a whole amount.
const digits = '1800101401237';
const amounts = [Number(`123.${digits}`), Number(digits), -15.75, 0] as const;
const text = `mențiune ${digits}`;

describe('CNP masking of the public budget classification response', () => {
  it('preserves verified Float values at their resolved paths and masks other fields and errors', async () => {
    const app = fastifyLib();
    try {
      registerCnpMask(app);
      const pageInfo = { totalCount: amounts.length, hasNextPage: false, hasPreviousPage: false };
      const page = {
        pageInfo,
        nodes: amounts.map((n) => ({
          functional_code: '68.50.03',
          functional_name: text,
          economic_code: '10.03.03',
          economic_name: 'Contribuții',
          amount: legacyDecimal(n),
          count: 1,
        })),
      };
      const resolvers = makeBudgetGroupedResolvers({
        grouped: {
          entities: () => Promise.resolve(ok({ nodes: [], pageInfo })),
          classifications: () => Promise.resolve(ok(page)),
        },
        classificationAnalytics: () => Promise.resolve(ok(page)),
        naturalPersonForms: noNaturalPersonForms,
        factors: { yearly: () => Promise.resolve(ok(null)) },
        population: { scopedPopulation: () => Promise.resolve(ok(null)) },
      });
      // Exercise Mercurius's real reply, response aliases, list indexes and final serialized body.
      await app.register(mercuriusPlugin, {
        path: '/api/v1/graphql',
        schema: `
        type Query { aggregatedLineItems: Page!, entityAnalytics: String, other: Float!, note: String! , failure: String }
        type Page { nodes: [AggregatedLineItem!]! }
        type AggregatedLineItem { amount: Float!, functional_name: String! }
      `,
        resolvers: {
          ...resolvers,
          Query: {
            ...(resolvers['Query'] as object),
            other: () => amounts[0],
            note: () => text,
            failure: () => {
              throw new Error(text);
            },
          },
        },
      });
      const run = (query: string) =>
        app.inject({ method: 'POST', url: '/api/v1/graphql', payload: { query } });
      const response = await run(
        '{ budget: aggregatedLineItems { rows: nodes { ...F } } amount: other note failure } fragment F on AggregatedLineItem { eur: amount amount: functional_name }'
      );
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        data: {
          budget: { rows: amounts.map((eur) => ({ eur, amount: `mențiune ${CNP_PLACEHOLDER}` })) },
          amount: CNP_PLACEHOLDER,
          note: `mențiune ${CNP_PLACEHOLDER}`,
          failure: null,
        },
        errors: [{ message: `mențiune ${CNP_PLACEHOLDER}` }],
      });
      expect((await run('{ amount: other }')).json()).toEqual({
        data: { amount: CNP_PLACEHOLDER },
      });
    } finally {
      await app.close();
    }
  });

  it('falls back to the ordinary mask when the actual value, shape or encoding differs', () => {
    const reply = {};
    for (const body of [
      JSON.stringify({ data: { budget: { rows: [{ amount: amounts[1] }] } } }),
      JSON.stringify({ data: { budget: null }, errors: [{ message: text }] }),
      JSON.stringify({ data: { other: amounts[0] } }),
      `{"data":{"budget":{"rows":[{"amount":${String(amounts[0])}}]}},"other":1e2}`,
      '{',
    ]) {
      noteBudgetAmount(reply, ['budget', 'rows', 0, 'amount'], amounts[0]);
      expect(maskBudgetGraphqlResponse(body, reply)).toEqual(maskCnpJson(body));
    }
  });
});

it('returns the original bytes for a purely financial collision and consumes the evidence', () => {
  const reply = {};
  const body = JSON.stringify({ data: { budget: { rows: [{ amount: amounts[0] }] } } });
  noteBudgetAmount(reply, ['budget', 'rows', 0, 'amount'], amounts[0]);
  expect(maskBudgetGraphqlResponse(body, reply)).toEqual({ text: body, count: 0 });
  expect(maskBudgetGraphqlResponse(body, reply)).toEqual(maskCnpJson(body));
});
