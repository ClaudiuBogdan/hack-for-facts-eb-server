import { CompiledQuery } from 'kysely';
import { describe, expect, it } from 'vitest';

import { makeDaV3AnalysisSource } from '@/modules/procurement/shell/repo/da-v3-analysis-source.js';
import { supplierNamesByCode } from '@/modules/procurement/shell/repo/da-v3-sql.js';
import { createProdDb } from '@/modules/shared/shell/db/pool.js';

import { noNaturalPersonForms } from '../../fixtures/natural-person-forms.js';

interface Statement {
  text: string;
  name?: string;
  values: readonly unknown[];
}

// Use the real dialect and replace only the pool checkout.
const capture = (failure?: string) => {
  const { db, pool } = createProdDb({ connectionString: 'postgres:///test' });
  const calls: Statement[] = [];
  const releases: boolean[] = [];
  const client = {
    query: async (query: string | Statement, values: readonly unknown[]) => {
      const call = typeof query === 'string' ? { text: query, values } : query;
      calls.push(call);
      if (failure !== undefined && call.text.includes('v.code_shown')) {
        throw Object.assign(new Error('statement failed'), { code: failure });
      }
      return { rows: call.text.includes('as names_readable') ? [{ names_readable: true }] : [] };
    },
    release: (destroy: boolean) => releases.push(destroy),
  };
  Object.assign(pool, { connect: () => Promise.resolve(client) });
  return { db, calls, releases };
};

describe('supplier statements', () => {
  it('uses a stable, distinct name for each lookup and the snapshot access probe', async () => {
    const { db, calls } = capture();
    try {
      const source = makeDaV3AnalysisSource(db, noNaturalPersonForms);
      for (const codes of [['1'], ['2', '3'], ['4'], ['5', '6']]) {
        (await source.clearedSupplierCodes(codes))._unsafeUnwrap();
        await supplierNamesByCode(db, codes);
      }
      const named = calls.filter((call) => call.name !== undefined);
      expect(named.map((call) => call.name)).toEqual([
        'da_snapshot_access',
        'supplier_code',
        'supplier_name',
        'da_snapshot_access',
        'supplier_codes',
        'supplier_names',
        'da_snapshot_access',
        'supplier_code',
        'supplier_name',
        'da_snapshot_access',
        'supplier_codes',
        'supplier_names',
      ]);
      for (const name of new Set(named.map((call) => call.name))) {
        expect(
          new Set(named.filter((call) => call.name === name).map((call) => call.text)).size
        ).toBe(1);
      }
      const lookups = named.filter((call) => call.text.includes('v.code_shown'));
      expect(lookups.map((call) => call.values)).toEqual([
        ['1'],
        ['1'],
        [['2', '3']],
        [['2', '3']],
        ['4'],
        ['4'],
        [['5', '6']],
        [['5', '6']],
      ]);
      for (const lookup of lookups) {
        expect(
          lookup.text.endsWith(Array.isArray(lookup.values[0]) ? '= any($1::text[])' : '= $1::text')
        ).toBe(true);
      }
    } finally {
      await db.destroy();
    }
  });

  it('passes unrelated SQL and near matches unchanged', async () => {
    const { db, calls } = capture();
    try {
      await supplierNamesByCode(db, ['1']);
      const lookup = calls.find((call) => call.text.includes('v.code_shown'))!;
      const other = [lookup.text + ' ', 'select $1::text'];
      for (const text of other) await db.executeQuery(CompiledQuery.raw(text, ['2']));
      expect(lookup.name).toBe('supplier_name');
      expect(calls.slice(-2)).toEqual(other.map((text) => ({ text, values: ['2'] })));
    } finally {
      await db.destroy();
    }
  });

  it.each([
    ['success', false],
    ['57014', false],
    ['42501', false],
    ['0A000', true],
  ] as const)(
    'releases the connection after %s with discard set to %s',
    async (outcome, discard) => {
      const { db, calls, releases } = capture(outcome === 'success' ? undefined : outcome);
      try {
        const read = db.transaction().execute((trx) => supplierNamesByCode(trx, ['1']));
        if (outcome === 'success') await read;
        else await expect(read).rejects.toMatchObject({ code: outcome });
        expect(calls.filter((call) => call.text.includes('v.code_shown'))).toHaveLength(1);
        expect(calls.at(-1)?.text).toBe(outcome === 'success' ? 'commit' : 'rollback');
        expect(releases).toEqual([discard]);
      } finally {
        await db.destroy();
      }
    }
  );
});
