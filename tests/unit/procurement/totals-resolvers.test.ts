/**
 * `procurementTotals`: off unless enabled (ServiceUnavailable, no read), and
 * a refused request names its field in the GraphQL extensions.
 */
import { GraphQLError, Kind, parse, print, type ObjectTypeExtensionNode } from 'graphql';
import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import {
  makeTotalsResolvers,
  totalsTypeDefs,
} from '@/modules/procurement/shell/graphql/totals-schema.js';

import type { MoneyTotalsPort } from '@/modules/procurement/core/money-totals.js';

const call = (port: MoneyTotalsPort | undefined, requests: unknown, context: unknown = {}) =>
  makeTotalsResolvers(port)
    .Query.procurementTotals(undefined, { requests: requests as never }, context)
    .catch((error: unknown) => error);

/** A request context whose reply records the headers set on it. */
const replyContext = () => {
  const headers: Record<string, string> = {};
  return {
    headers,
    context: {
      reply: {
        header: (name: string, value: string) => {
          headers[name] = value;
        },
      },
    },
  };
};

describe('procurementTotals resolver', () => {
  it('answers ServiceUnavailable when totals v2 is off', async () => {
    const failure = await call(undefined, [
      { id: 'a', filters: { procurementKinds: ['contract_award'] } },
    ]);
    expect(failure).toBeInstanceOf(GraphQLError);
    expect((failure as GraphQLError).extensions).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('names the refused field', async () => {
    const port: MoneyTotalsPort = {
      activeBuild: () => Promise.resolve(ok('17')),
      caFloor: () => Promise.resolve(ok(null)),
      labels: () => Promise.resolve(ok([])),
      supplierRef: () => Promise.resolve(ok(null)),
      aggregate: () => Promise.resolve(ok([])),
    };
    const failure = await call(port, [{ id: 'a', filters: { procurementKinds: [] } }]);
    expect((failure as GraphQLError).extensions).toMatchObject({
      code: 'INVALID_INPUT',
      field: 'procurementKinds',
    });
  });
});

describe('PROC-DG0B: a supplier-filtered total is never cacheable', () => {
  const port: MoneyTotalsPort = {
    activeBuild: () => Promise.resolve(ok('17')),
    caFloor: () => Promise.resolve(ok(null)),
    labels: () => Promise.resolve(ok([])),
    supplierRef: () => Promise.resolve(ok('ref')),
    aggregate: () => Promise.resolve(ok([])),
  };

  it('marks no-store with a supplierCode filter, and only then', async () => {
    const filtered = replyContext();
    await call(
      port,
      [{ id: 'a', filters: { procurementKinds: ['contract_award'], supplierCode: '123' } }],
      filtered.context
    );
    expect(filtered.headers['cache-control']).toBe('no-store');
    const plain = replyContext();
    await call(
      port,
      [{ id: 'a', filters: { procurementKinds: ['contract_award'] } }],
      plain.context
    );
    expect(plain.headers['cache-control']).toBeUndefined();
  });
});

describe('procurementTotals schema', () => {
  it('is nullable at the root, so an error never nulls sibling fields', () => {
    const doc = parse(totalsTypeDefs);
    const query = doc.definitions.find(
      (d): d is ObjectTypeExtensionNode =>
        d.kind === Kind.OBJECT_TYPE_EXTENSION && d.name.value === 'Query'
    );
    const field = query?.fields?.find((f) => f.name.value === 'procurementTotals');
    // Exactly [ProcurementTotal!]: a nullable list of non-null totals.
    expect(field === undefined ? null : print(field.type)).toBe('[ProcurementTotal!]');
  });
});
