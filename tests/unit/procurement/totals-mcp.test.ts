/**
 * aggregate_procurement_totals: the same structured answers as GraphQL — null
 * means "not set", and a bad value is an InvalidInput naming its field.
 */
import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { makeTotalsResolvers } from '@/modules/procurement/shell/graphql/totals-schema.js';
import { makeTotalsMcpTools } from '@/modules/procurement/shell/mcp/totals-tools.js';

import type { MoneyTotalsPort } from '@/modules/procurement/core/money-totals.js';

const port: MoneyTotalsPort = {
  activeBuild: () => Promise.resolve(ok('17')),
  caFloor: () => Promise.resolve(ok(null)),
  labels: () => Promise.resolve(ok([])),
  supplierRef: () => Promise.resolve(ok(null)),
  aggregate: () => Promise.resolve(ok([])),
};
const [tool] = makeTotalsMcpTools(port);
const parse = (args: unknown) =>
  z
    .object(tool?.inputShape ?? {})
    .strict()
    .safeParse(args);

describe('aggregate_procurement_totals', () => {
  it('accepts null as "not set", as GraphQL does', async () => {
    const args = {
      requests: [{ id: 'a', filters: { procurementKinds: ['direct_acquisition'], from: null } }],
    };
    expect(parse(args).success).toBe(true);
    const out = await tool?.handler(args);
    expect(out).toMatchObject({ ok: true, meta: { factBuild: '17', disclosureKey: 'off' } });
  });

  it('a cleared company without a supplier mapping has the same neutral note on both surfaces', async () => {
    const args = {
      requests: [
        { id: 'a', filters: { procurementKinds: ['contract_award'], supplierCode: '810316' } },
      ],
    };
    const clearance = { clearedSupplierCodes: () => Promise.resolve(ok(new Set(['810316']))) };
    let reads = 0;
    for (const labelled of [true, false]) {
      const source: MoneyTotalsPort = {
        ...port,
        labels: () =>
          Promise.resolve(
            ok(
              labelled
                ? [
                    {
                      labelSet: 'exclusion',
                      key: 'withheld_d6',
                      labelRo: 'Furnizor neafișat',
                      labelEn: 'Supplier withheld',
                      meaningRo: 'Furnizori care nu sunt firme; nu îi afișăm.',
                      meaningEn: 'Suppliers that are not companies; we do not show them.',
                    },
                  ]
                : []
            )
          ),
        aggregate: () => {
          reads++;
          return Promise.resolve(ok([]));
        },
      };
      const api = makeTotalsResolvers(source, undefined, clearance);
      const data = await api.Query.procurementTotals(undefined, args, {});
      const [mcp] = makeTotalsMcpTools(source, undefined, clearance);
      const out = await mcp?.handler(args);
      expect(out).toMatchObject({ ok: true, items: data });
      expect(data[0]?.notes).toEqual([
        {
          key: 'withheld_d6',
          labelRo: labelled ? 'Furnizor neafișat' : 'withheld_d6',
          labelEn: labelled ? 'Supplier withheld' : 'withheld_d6',
          meaningRo: labelled
            ? 'Filtrul de furnizor nu a putut fi folosit. Motivul nu este precizat.'
            : null,
          meaningEn: labelled
            ? 'The supplier filter could not be served. The reason is unspecified.'
            : null,
        },
      ]);
      expect(data[0]?.filtersApplied.supplierCode).toBeNull();
      expect(JSON.stringify(out)).not.toContain('810316');
    }
    expect(reads).toBe(0);
  });

  it('answers a bad value as a structured InvalidInput naming the field', async () => {
    const args = {
      requests: [
        { id: 'a', filters: { procurementKinds: ['direct_acquisition'], statuses: ['bogus'] } },
      ],
    };
    expect(parse(args).success).toBe(true);
    expect(await tool?.handler(args)).toMatchObject({
      ok: false,
      errorType: 'InvalidInput',
      error: "unknown statuses 'bogus'",
    });
  });
});
