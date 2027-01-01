import { ok, err } from 'neverthrow';
import { describe, it, expect } from 'vitest';

import { compareBudgetLines } from '@/modules/budget/core/compare-lines.js';
import { makeBudgetMcpTools } from '@/modules/budget/shell/mcp/tools.js';
import { makeBudgetRepo } from '@/modules/budget/shell/repo/budget-repo.js';
import { invalidInput, kernelToolInputSchema } from '@/modules/shared/index.js';

import { everyCodeIsPublic } from '../../fixtures/budget-codes.js';
import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';
import examples from '../../fixtures/mcp-eval/expense-changes.json' with { type: 'json' };

import type { BudgetDiscoveryRepo, BudgetRepo } from '@/modules/budget/core/ports.js';
import type { ComparisonGroup } from '@/modules/budget/core/types.js';

const row = (
  code: string,
  amount: string,
  extra: Partial<ComparisonGroup> = {}
): ComparisonGroup => ({
  functionalCode: null,
  functionalName: null,
  economicCode: code,
  economicName: 'Category ' + code,
  amount,
  lineCount: 1,
  firstEndMonth: 12,
  lastEndMonth: 12,
  uncertainLabel: false,
  ...extra,
});
const start = { entityCui: '91002111', year: 2023 };
const finish = { entityCui: '91002111', year: 2024 };
const args = { from: start, to: finish, groupBy: 'economic' };
const make = (repo: Partial<BudgetRepo>) =>
  makeBudgetMcpTools({
    repo: repo as BudgetRepo,
    discovery: {} as BudgetDiscoveryRepo,
    clientBaseUrl: 'https://fixture.invalid',
  }).find((t) => t.name === 'compare_budget_lines')!;
describe('classification differences', () => {
  it('compares before ranking even where the largest difference is outside both top hundreds', () => {
    const stable = Array.from({ length: 105 }, (_, i) => row(String(100 + i), '5000'));
    const from = [...stable, row('11', '0'), row('12', '70'), row('13', '23000')];
    const to = [...stable, row('11', '950'), row('12', '-12.31'), row('14', '1300')];
    const all = compareBudgetLines(from, to, 'economic', 'absolute', 1);
    expect(all).toMatchObject({
      items: [
        { economicCode: '11', fromRon: '0', toRon: '950', changeRon: '950', changePct: null },
      ],
      meta: {
        more: true,
        comparedGroups: 107,
        fromOnly: { count: 1 },
        toOnly: { count: 1 },
        allGroupsPaired: false,
        matchedChangeRon: '867.69',
      },
    });
    expect(compareBudgetLines(from, to, 'economic', 'decrease', 2).items).toMatchObject([
      { economicCode: '12', changeRon: '-82.31', changePct: '-117.59' },
    ]);
    expect(compareBudgetLines(to, from, 'economic', 'increase', 1).items[0]).toMatchObject({
      changeRon: '82.31',
      changePct: null,
    });
  });
  it('bounds extra examples and separates changed labels and empty selections', () => {
    const base = [
      row('77', '1'),
      row('12', '3', { economicName: 'Old name' }),
      row('13', '0', { economicCode: null }),
    ];
    const later = [
      row('12', '5'),
      row('40', '12'),
      row('50', '11'),
      row('60', '5'),
      row('70', '0'),
    ];
    const { meta } = compareBudgetLines(base, later, 'economic', 'absolute', 1);
    expect(meta).toMatchObject({
      reason: 'no_matching_codes',
      uncertainLabels: 1,
      withoutCodeFrom: 1,
      withoutCodeTo: 0,
      fromOnly: { count: 1, examples: [{ economicCode: '77', amountRon: '1' }] },
      toOnly: {
        count: 4,
        examples: [{ economicCode: '40' }, { economicCode: '50' }, { economicCode: '60' }],
      },
    });
    const empty = compareBudgetLines([], later, 'economic', 'absolute', 2);
    expect(empty.meta).not.toHaveProperty('fromOnly');
    expect(empty.meta).not.toHaveProperty('toOnly');
  });

  it('distinguishes all matched increases and decreases from one visible item', () => {
    const first = [row('10', '100'), row('20', '100'), row('30', '100')];
    const last = [row('10', '160'), row('20', '130'), row('30', '20')];
    const expected = {
      positiveChangesRon: '90',
      negativeChangesRon: '-80',
      unpairedFromRon: null,
      unpairedToRon: null,
    };
    const result = compareBudgetLines(first, last, 'economic', 'increase', 1);
    expect(result.items.map((x) => x.changeRon)).toEqual(['60']);
    expect(result.meta).toMatchObject({ matchedChangeRon: '10', reconciliation: expected });
    expect(compareBudgetLines(first, last, 'economic', 'decrease', 1).meta.reconciliation).toEqual(
      expected
    );
    expect(
      compareBudgetLines(first, last.slice(0, 2), 'economic', 'absolute', 1).meta
    ).toMatchObject({
      matchedChangeRon: '90',
      reconciliation: {
        positiveChangesRon: '90',
        negativeChangesRon: '0',
        unpairedFromRon: '100',
        unpairedToRon: null,
      },
    });
  });
  it('returns zero for observed unmatched stock and distinguishes missing and conflicting labels', () => {
    const before = [row('10', '50'), row('20', '-5'), row('11', '5')];
    const after = [
      row('10', '0'),
      row('20', '34', { economicName: 'Other' }),
      row('12', '70', { economicCode: null }),
    ];
    expect(compareBudgetLines(before, after, 'economic', 'absolute', 1).meta).toMatchObject({
      matchedChangeRon: '-50',
      reconciliation: {
        positiveChangesRon: '0',
        negativeChangesRon: '-50',
        unpairedFromRon: '0',
        unpairedToRon: '104',
      },
    });
  });
  it('withholds the breakdown for repeated keys, missing endpoints and incompatible cutoffs', () => {
    const a = row('10', '2'),
      b = row('10', '1');
    for (const [first, last] of [
      [
        [a, b],
        [a, b],
      ],
      [[a], [a, b]],
      [[a], [row('30', '1')]],
      [[a], [{ ...b, lastEndMonth: 0 }]],
      [
        [a, row('23', '2')],
        [b, row('23', '3', { firstEndMonth: 13 })],
      ],
      [[a], [{ ...b, firstEndMonth: 9, lastEndMonth: 9 }]],
    ] as const) {
      const result = compareBudgetLines(first, last, 'economic', 'absolute', 1);
      expect(result.meta.reconciliation).toBeNull();
      expect(result.meta.matchedChangeRon).toBeNull();
    }
  });

  it.each(examples)(
    'reconciles all paired groups in the $id exercise',
    async ({ entityCui, expected }) => {
      const groups = (later: boolean) => {
        const end = entityCui === '8300151' && !later ? 9 : 12;
        const at = (code: string, amount: number, name = code) =>
          row(code, String(amount), { economicName: name, firstEndMonth: end, lastEndMonth: end });
        return [
          at('10.01', later ? 1650 : 1000),
          at('20.01', later ? 1200 : 800),
          at('30.01', later ? 400 : 1300),
          at('40.01', later ? 170 : 270),
          ...Array.from({ length: 26 }, (_, i) =>
            at('70.' + String(i + 1), later ? (i % 2 === 0 ? 60 : 140) : 100)
          ),
          at('81.01', later ? 620 : 500, later ? 'B' : 'A'),
          later ? at('82.01', 310) : at('80.01', 200),
        ];
      };
      const tool = make({
        readClassificationPair: async () => ok({ from: groups(false), to: groups(true) }),
      });
      const result = await tool.handler({
        ...args,
        from: { entityCui, year: 2022 },
        to: { entityCui, year: 2023 },
        order: 'increase',
        limit: 1,
      });
      expect(result).toMatchObject({
        ok: true,
        meta: {
          from: { totalRon: expected.fromTotal },
          to: { totalRon: expected.toTotal },
          matchedChangeRon: expected.matchedChangeRon,
          reconciliation: expected.reconciliation,
        },
      });
      expect(result.items).toHaveLength(expected.reconciliation === null ? 0 : 1);
      if (expected.largestIncrease !== undefined)
        expect(result.items?.[0]).toMatchObject(expected.largestIncrease);
    }
  );

  it('retains bani and negative corrections across partial and unpaired observations', () => {
    const before = [row('10', '1.35'), row('20', '-0.18'), row('30', '-0.02')];
    const after = [row('10', '0.35'), row('20', '-0.10'), row('90', '0.01')];
    expect(compareBudgetLines(before, after, 'economic', 'absolute', 1).meta).toMatchObject({
      matchedChangeRon: '-0.92',
      reconciliation: {
        positiveChangesRon: '0.08',
        negativeChangesRon: '-1',
        unpairedFromRon: '-0.02',
        unpairedToRon: '0.01',
      },
    });
    for (const invalid of [
      { ...before[0]!, firstEndMonth: 0 },
      { ...after[0]!, lastEndMonth: 13 },
    ]) {
      for (const [a, b] of [
        [[invalid], after],
        [before, [invalid]],
      ] as const)
        expect(compareBudgetLines(a, b, 'economic', 'absolute', 1).meta).toMatchObject({
          reason: 'unknown_cutoff',
          reconciliation: null,
        });
    }
  });

  it('rejects duplicate codes on either side before joining or counting them', () => {
    const a = row('10', '1'),
      b = row('10', '2');
    for (const [left, right] of [
      [[a, b], [a]],
      [[a], [a, b]],
    ] as const) {
      const result = compareBudgetLines(left, right, 'economic', 'absolute', 1);
      expect(result.meta).toMatchObject({
        reason: 'duplicate_codes',
        comparedGroups: 0,
        matchedChangeRon: null,
        reconciliation: null,
      });
      expect(result.items).toEqual([]);
    }
  });
  it('does not let other observations mask a reversed endpoint interval', () => {
    const june = { firstEndMonth: 6, lastEndMonth: 6 };
    const valid = row('11', '7', june);
    const invalid = row('22', '2', { firstEndMonth: 10, lastEndMonth: 6 });
    const result = compareBudgetLines([invalid, valid], [valid], 'economic', 'absolute', 1);
    expect(result.meta).toMatchObject({ reason: 'unknown_cutoff', reconciliation: null });
  });

  it('partitions each side without counting a changed label twice', () => {
    const before = [row('70', '1'), row('71', '5'), row('72', '12')];
    const after = [row('70', '2'), row('71', '1500', { economicName: 'Renamed' }), row('73', '0')];
    const { meta } = compareBudgetLines(before, after, 'economic', 'absolute', 1);
    expect(meta).toMatchObject({
      comparedGroups: 1,
      uncertainLabels: 1,
      withoutCodeFrom: 0,
      withoutCodeTo: 0,
      fromOnly: { count: 1, examples: [{ economicCode: '72', amountRon: '12' }] },
      toOnly: { count: 1, examples: [{ economicCode: '73', amountRon: '0' }] },
    });
  });
  it('avoids float round trips, retains zero and includes a cutoff tie indicator', () => {
    const before = [row('38', '9007199254740993.41'), row('20', '1.01')];
    const after = [row('20', '0.00'), row('38', '9007199254740994.42')];
    expect(compareBudgetLines(before, after, 'economic', 'absolute', 1)).toMatchObject({
      items: [{ economicCode: '20', changeRon: '-1.01', changePct: '-100.00' }],
      meta: {
        allGroupsPaired: true,
        matchedChangeRon: '0',
        tiedAtLimit: true,
        from: { totalRon: '9007199254740994.42' },
      },
    });
  });
  it('keeps unclassified, missing or conflicting labels out of the matched set', () => {
    const a = [
      row('1', '1', { economicCode: null }),
      row('2', '50'),
      row('3', '0', { uncertainLabel: true }),
      row('4', '70', { economicName: null }),
    ];
    const b = [a[0]!, row('2', '10', { economicName: 'Renamed' }), row('3', '200'), row('4', '10')];
    expect(compareBudgetLines(a, b, 'economic', 'absolute', 5)).toMatchObject({
      items: [],
      meta: {
        uncertainLabels: 3,
        reason: 'no_matching_codes',
        matchedChangeRon: null,
        comparedGroups: 0,
      },
    });
  });
  it('uses the entire pair, never just one of the codes', () => {
    const line = (f: string, n: string) => row('20', n, { functionalCode: f, functionalName: 'A' });
    expect(
      compareBudgetLines(
        [line('61', '70'), line('66', '8')],
        [line('66', '10'), line('63', '840')],
        'pair',
        'absolute',
        4
      )
    ).toMatchObject({
      items: [{ functionalCode: '66', changeRon: '2' }],
      meta: { fromOnly: { count: 1 }, toOnly: { count: 1 } },
    });
  });
  it('distinguishes no matching rows from positive, zero and partial observations', () => {
    expect(compareBudgetLines([], [row('20', '0')], 'economic', 'absolute', 5)).toMatchObject({
      items: [],
      meta: {
        reason: 'missing_rows',
        matchedChangeRon: null,
        from: { totalRon: null },
        to: { totalRon: '0' },
      },
    });
    const nov = row('20', '8', { firstEndMonth: 11, lastEndMonth: 11 });
    const dec = row('20', '10');
    expect(compareBudgetLines([nov], [dec], 'economic', 'absolute', 5).meta.reason).toBe(
      'different_cutoffs'
    );
    expect(
      compareBudgetLines([nov], [{ ...dec, firstEndMonth: 1 }], 'economic', 'absolute', 5).meta
        .reason
    ).toBe('mixed_cutoffs');
    expect(
      compareBudgetLines([nov], [{ ...dec, lastEndMonth: 0 }], 'economic', 'absolute', 5).meta
        .reason
    ).toBe('unknown_cutoff');
    expect(compareBudgetLines([nov], [nov], 'economic', 'absolute', 5)).toMatchObject({
      items: [{ changeRon: '0' }],
      meta: { reason: null, from: { latestEndMonth: 11 } },
    });
  });
  it('returns no invented ranking on a one-sided refusal', async () => {
    const tool = make({
      readClassificationPair: async () => err(invalidInput('completeness guard exceeded')),
    });
    const response = await tool.handler(args);
    expect(response).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(response).not.toHaveProperty('items');
  });
  it.each([
    { from: finish },
    { from: { ...start, entityCui: '123' } },
    { from: { ...start, entityCui: 'Sector 4' } },
    { from: { ...start, entityCui: '99999999999' } },
    { from: { ...start, creditor: '100' } },
    { currency: 'EUR' },
    { minAmount: '10' },
    { groupBy: 'total' },
    { limit: 26 },
    { economicCodes: [] },
    { functionalCodes: ['65'], functionalPrefix: '65' },
  ])('does not silently reinterpret unsupported input: %j', async (changes) => {
    let calls = 0;
    const tool = make({
      readClassificationPair: async () => {
        calls++;
        return ok({ from: [], to: [] });
      },
    });
    expect(await tool.handler({ ...args, ...changes })).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });
    expect(calls).toBe(0);
  });
  it('carries the same effective scope into each read and each supporting link', async () => {
    const calls: CapturedQuery[] = [];
    const repo = makeBudgetRepo(makeCapturingDb(calls, { respond: everyCodeIsPublic }));
    const tool = make(repo);
    const request = {
      ...args,
      to: { ...finish, entityCui: 'RO 91002111' },
      functionalPrefix: '65',
      excludeTransfers: true,
      economicCodes: ['20.01'],
    };
    expect(kernelToolInputSchema(tool).safeParse(request).success).toBe(true);
    const result = await tool.handler(request);
    expect(result).toMatchObject({
      ok: true,
      meta: { reason: 'missing_rows', linkScope: 'underlying_lines' },
    });
    const reads = calls.filter((c) => c.sql.includes('execution_line_items'));
    expect(reads).toHaveLength(2);
    for (const [index, entry] of reads.entries()) {
      expect(entry.parameters).toEqual(
        expect.arrayContaining(['91002111', 2023 + index, '65%', '20.01', 10_001])
      );
      expect(entry.sql).toContain('group by "eli"."economic_code"');
      const url = new URL(String(result.meta?.[index === 0 ? 'fromLink' : 'toLink']));
      expect(url.searchParams.get('filter')).toContain(String(2023 + index));
      expect(url.searchParams.get('filter')).toContain('"functional_prefixes":["65"]');
      expect(url.searchParams.get('filter')).toContain('51.01');
      expect(url.searchParams.get('filter')).toContain('"economic_codes":["20.01"]');
    }
  });
});
