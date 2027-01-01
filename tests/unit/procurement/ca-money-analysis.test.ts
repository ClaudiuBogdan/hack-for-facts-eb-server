/**
 * The analysis API's contract grain from the money build (PROC-KB0Z slice a): the scope
 * compiles to the totals' filters, recordCount is the record population, money and
 * withValueCount follow the totals rule (`exclusionOf`), D6 decides supplier scopes as totals
 * do, and the shapes not served yet abstain rather than fail a request.
 */
import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import {
  analysisBreakdown,
  analysisConcentration,
  analysisFacets,
  analysisRecords,
  analysisSeries,
  analysisShare,
  analysisStats,
} from '@/modules/procurement/core/analysis-usecases.js';
import {
  CA_MONEY_JOINT_NOTE,
  CA_MONEY_VALUE_NOTE,
  caMoneyBreakdown,
  caMoneyBuildId,
  caMoneySeries,
  caMoneyStats,
  caMoneyVerdict,
  compileCaMoneyScope,
  recordShapesOf,
  type CaMoneyCoverage,
  type CaMoneyKeyRow,
  type CaMoneyPort,
  type CaMoneyQuery,
  type CaMoneyRow,
} from '@/modules/procurement/core/ca-money-analysis.js';
import {
  moneyTotals,
  type AggregateFilters,
  type MoneyTotalsPort,
  type ValueKind,
} from '@/modules/procurement/core/money-totals.js';
import { clearsSupplierCode, namingFromView } from '@/modules/procurement/core/supplier-naming.js';
import { makeCaMoneyAnalysisSource } from '@/modules/procurement/shell/repo/ca-money-analysis-source.js';
import { makeDaRoutingAnalysisRepo } from '@/modules/procurement/shell/repo/da-routing-analysis-repo.js';
import {
  serviceUnavailable,
  type ApiError,
  type PublicSupplierCodes,
  type SupplierDisclosurePort,
} from '@/modules/shared/index.js';

import { fakeAnalysisRepo, generation, statsRead as fakeStats, verdict } from './analysis-fakes.js';
import example from '../../fixtures/mcp-eval/award-turnover.json' with { type: 'json' };

import type { AnalysisScope } from '@/modules/procurement/core/analysis-scope.js';

/** The one sentence of a refusal to repeat; the cause is the log's `reason` only. */
const REPUBLISHED = 'this answer could not be confirmed; repeat the request';

const row = (over: Partial<CaMoneyRow> = {}): CaMoneyRow => ({
  valueKind: 'awarded',
  status: 'awarded',
  additive: true,
  dated: true,
  inRange: true,
  hasAmount: true,
  jointWin: false,
  vatBasis: 'unknown',
  currency: 'RON',
  unverifiedHead: false,
  listValue: false,
  withheldSupplier: false,
  count: 10n,
  sumBani: 100_000n,
  nativeSumMinor: 100_000n,
  contractKind: 'ordinary',
  month: '2025-03',
  ...over,
});

const keyRow = (over: Partial<CaMoneyKeyRow> = {}): CaMoneyKeyRow => ({
  key: '45',
  keyClass: 'value',
  rows: 10n,
  withValue: 8n,
  sumBani: 80_000n,
  undated: 0n,
  undatedWithValue: 0n,
  undatedBani: 0n,
  jointWithValue: 0n,
  jointBani: 0n,
  minMonth: '2025-01',
  maxMonth: '2025-06',
  ...over,
});

const compiled = (scope: AnalysisScope): CaMoneyQuery => compileCaMoneyScope(scope)._unsafeUnwrap();

const PUBLIC_CODE = '14837428';

describe('the contract grain scope', () => {
  it('selects purchases by default, ceilings only when asked, and intersects recordKind', () => {
    const kinds = (scope: AnalysisScope) =>
      recordShapesOf(scope).map((s) => `${s.contractKind}/${s.valueKind}`);
    expect(kinds({})).toEqual(['ordinary/awarded', 'call_off/awarded']);
    expect(kinds({ recordKind: 'contract_award' })).toEqual([
      'ordinary/awarded',
      'call_off/awarded',
    ]);
    expect(
      kinds({ recordKind: 'framework_agreement', frameworkRole: 'framework_ceiling' })
    ).toEqual(['framework_agreement/framework_ceiling']);
    // A framework agreement is never a purchase: the default selects none of them.
    expect(kinds({ recordKind: 'framework_agreement' })).toEqual([]);
    expect(kinds({ frameworkRole: 'standalone' })).toEqual(['ordinary/awarded']);
    expect(kinds({ frameworkRole: 'call_off' })).toEqual(['call_off/awarded']);
    expect(kinds({ frameworkRole: 'all' })).toEqual([
      'ordinary/awarded',
      'call_off/awarded',
      'framework_agreement/framework_ceiling',
    ]);
  });

  it('compiles to the totals filters: whole months, CPV trimmed to its level, parties', () => {
    const query = compiled({
      authorityCui: '4305857',
      supplierCui: '14837428',
      cpvGroup: '45200000',
      from: '2024-02',
      to: '2025-02',
    });
    expect(query.filters).toMatchObject({
      procurementKinds: ['contract_award'],
      contractKinds: ['ordinary', 'call_off'],
      from: '2024-02-01',
      to: '2025-02-28',
      buyerCode: '4305857',
      supplierCode: '14837428',
      cpvPrefix: '452',
    });
    expect(query.valueKinds).toEqual(['awarded']);
    expect(query.bounded).toBe(true);
    expect(compiled({ year: 2024 }).filters).toMatchObject({
      from: '2024-01-01',
      to: '2024-12-31',
    });
    expect(compiled({ cpvCode: '44110000' }).filters.cpvPrefix).toBe('44110000');
  });

  it('refuses the scope fields it cannot apply yet', () => {
    for (const scope of [
      { buyerRegion: 'RO11' },
      { buyerSiruta: '54975' },
      { status: 'awarded' },
      { q: 'drumuri' },
      { valueMin: 10 },
      { supplierCounty: 'CJ' },
    ] as AnalysisScope[]) {
      const result = compileCaMoneyScope(scope);
      expect(result._unsafeUnwrapErr().type).toBe('InvalidInput');
    }
    // Slice b: the buyer's county and the procedure type are applied.
    const scoped = compiled({ buyerCounty: 'CJ', procedureType: 'Licitatie deschisa' });
    expect(scoped.filters.countyCode).toBe('CJ');
    expect(scoped.procedureType).toBe('Licitatie deschisa');
    // PROC-DG0B review: one code form for D6, the names view and the build's supplier map.
    expect(compiled({ supplierCui: '0014837428' }).filters.supplierCode).toBe('14837428');
  });
});

describe('contract grain figures', () => {
  const rows: CaMoneyRow[] = [
    row(), // 10 counted, 1,000 lei
    row({ status: 'identity_review', additive: false, count: 2n, sumBani: 20_000n }),
    row({ additive: false, count: 1n, sumBani: 5_000n, month: '2025-04' }),
    row({ hasAmount: false, count: 3n, sumBani: 0n }),
    row({ dated: false, inRange: false, month: null, count: 4n, sumBani: 40_000n }),
    row({ jointWin: true, count: 5n, sumBani: 50_000n, month: '2025-05' }),
    // Not a shape of the default scope: never counted.
    row({ contractKind: 'framework_agreement', valueKind: 'framework_ceiling', count: 99n }),
  ];

  it('counts the population and sums what totals count (no window, no supplier)', () => {
    const stats = caMoneyStats(rows, compiled({}));
    expect(stats.rows).toBe('25');
    // Counted: 10 + 4 undated (no window applies) + 5 joint (no supplier scope).
    expect(stats.withValue).toBe('19');
    expect(stats.valueAwardedSum).toBe('1900.00');
    expect(stats.undatedCount).toBe('4');
    expect(stats.undatedValueRon).toBe('400.00');
    expect(stats.minMonth).toBe('2025-03');
    expect(stats.maxMonth).toBe('2025-05');
    expect(stats.valueWithheldAssociationSum).toBeNull();
  });

  it('a window counts dated facts only, the undated ones beside it', () => {
    const stats = caMoneyStats(rows, compiled({ from: '2025-01', to: '2025-12' }));
    expect(stats.rows).toBe('21');
    expect(stats.withValue).toBe('15');
    expect(stats.valueAwardedSum).toBe('1500.00');
    expect(stats.undatedCount).toBe('4');
    expect(stats.undatedValueRon).toBe('400.00');
  });

  it('a supplier scope leaves joint wins out of money and counts them in recordCount', () => {
    const stats = caMoneyStats(rows, compiled({ supplierCui: '14837428' }));
    expect(stats.rows).toBe('25');
    expect(stats.withValue).toBe('14');
    expect(stats.valueAwardedSum).toBe('1400.00');
    expect(stats.valueWithheldAssociationSum).toBe('500.00');
  });

  it('a scope with no counted fact has no money, not zero money', () => {
    const stats = caMoneyStats([row({ status: 'identity_review', additive: false })], compiled({}));
    expect(stats.rows).toBe('10');
    expect(stats.withValue).toBe('0');
    expect(stats.valueAwardedSum).toBeNull();
  });

  it('a series buckets by month, the undated bucket last and valueless', () => {
    const series = caMoneySeries(rows, compiled({}), 'recordCount');
    expect(series.map((r) => [r.month, r.value])).toEqual([
      ['2025-03', '15'],
      ['2025-04', '1'],
      ['2025-05', '5'],
      [null, '0'],
    ]);
    const money = caMoneySeries(rows, compiled({}), 'valueAwardedSum');
    expect(money.map((r) => r.value)).toEqual(['1000.00', '0.00', '500.00', null]);
    expect(money.at(-1)?.recordCount).toBe('4');
  });

  it('measures coverage into a verdict and names the build by build and floor', () => {
    const coverage: CaMoneyCoverage = {
      total: '1000',
      dated: '999',
      counted: '980',
      valued: '980',
      withCpv: '1000',
      withGeo: '600',
      moneyBani: '100',
      moneyDatedBani: '100',
      moneyGeoBani: '50',
    };
    const verdict = caMoneyVerdict(coverage);
    expect(verdict.classes).toEqual({ spend: 'allow', time: 'allow', geo: 'degraded' });
    expect(verdict.coverage.date).toBe(0.999);
    expect(caMoneyBuildId('2', '2021-01-01')).toBe('220210101');
    expect(caMoneyBuildId('2', '2018-01-01')).not.toBe(caMoneyBuildId('2', '2021-01-01'));
  });
});

describe('contract grain figures against procurementTotals (one fixture)', () => {
  const rows: CaMoneyRow[] = [
    row(),
    row({ status: 'identity_review', additive: false, count: 2n, sumBani: 20_000n }),
    row({ additive: false, count: 1n, sumBani: 5_000n }),
    row({ hasAmount: false, count: 3n, sumBani: 0n }),
    row({ dated: false, inRange: false, month: null, count: 4n, sumBani: 40_000n }),
    row({ jointWin: true, count: 5n, sumBani: 50_000n, month: '2025-05' }),
  ];
  const totalsPort = (asked: readonly CaMoneyRow[]): MoneyTotalsPort => ({
    activeBuild: () => Promise.resolve(ok('2')),
    caFloor: () => Promise.resolve(ok(null)),
    labels: () => Promise.resolve(ok([])),
    supplierRef: () => Promise.resolve(ok('r1')),
    aggregate: (_build, filters) =>
      Promise.resolve(
        ok(
          // The shell's WHERE drops dated facts outside a range; this fixture is all 2025.
          asked.filter(
            (r) => filters.from === null || !r.dated || r.month?.startsWith('2025') === true
          )
        )
      ),
  });
  const totalsOf = async (supplierCode: string | null, from: string | null, to: string | null) =>
    (
      await moneyTotals(
        totalsPort(rows),
        [
          {
            id: 't',
            filters: {
              procurementKinds: ['contract_award'],
              contractKinds: ['ordinary', 'call_off'],
              supplierCode,
              from,
              to,
            },
            valueKinds: ['awarded'],
          },
        ],
        undefined,
        {
          // The names view clears the fixture's supplier (PROC-DG0B).
          clearedSupplierCodes: (codes) => Promise.resolve(ok(new Set(codes))),
        }
      )
    )._unsafeUnwrap()[0];

  for (const supplier of [null, PUBLIC_CODE]) {
    it(`no window${supplier === null ? '' : ', a supplier'}: recordCount is the population, money is totals’`, async () => {
      const t = await totalsOf(supplier, null, null);
      const stats = caMoneyStats(
        rows,
        compiled(supplier === null ? {} : { supplierCui: supplier })
      );
      expect(stats.rows).toBe(t?.population[0]?.count);
      expect(stats.withValue).toBe(t?.totals[0]?.recordCount);
      expect(stats.valueAwardedSum).toBe(t?.totals[0]?.sumLei);
      const joint =
        t?.exclusions.find((e) => e.key === 'association_unattributed')?.valueLei ?? null;
      expect(stats.valueWithheldAssociationSum).toBe(joint);
    });
  }

  it('a window: recordCount plus undatedInScope is the population; money is totals’', async () => {
    const t = await totalsOf(null, '2025-01-01', '2025-12-31');
    const stats = caMoneyStats(rows, compiled({ year: 2025 }));
    expect((BigInt(stats.rows) + BigInt(stats.undatedCount)).toString()).toBe(
      t?.population[0]?.count
    );
    expect(stats.withValue).toBe(t?.totals[0]?.recordCount);
    expect(stats.valueAwardedSum).toBe(t?.totals[0]?.sumLei);
  });
});

// ── the source and the usecases over a fake money build ─────────────────────

const PUBLIC = '14837428';
const AS_OF = '2026-11-28T10:00:00.000000Z';

const codes = (asOf: string, list: readonly string[] = [PUBLIC]): PublicSupplierCodes =>
  Object.assign(new Set(list), { asOf });

const d6Port = (keys: string[] = [AS_OF]): SupplierDisclosurePort & { calls: number } => {
  const port = {
    enforced: true,
    calls: 0,
    publicSupplierCodes: () => {
      const asOf = keys[Math.min(port.calls, keys.length - 1)] ?? AS_OF;
      port.calls += 1;
      return Promise.resolve(ok(codes(asOf)));
    },
    privacyAsOf: () => Promise.resolve(ok(AS_OF)),
  };
  return port;
};

interface FakePort {
  readonly port: CaMoneyPort;
  readonly reads: {
    filters: AggregateFilters;
    ref: string | null;
    kinds: readonly ValueKind[];
    floor: string;
    dimension?: string;
    procedureType?: string | null;
  }[];
}

const fakePort = (
  options: {
    build?: Result<string | null, ApiError>;
    floor?: string | null;
    refs?: Record<string, string>;
    rows?: readonly CaMoneyRow[];
    keyRows?: readonly CaMoneyKeyRow[];
  } = {}
): FakePort => {
  const reads: FakePort['reads'] = [];
  return {
    reads,
    port: {
      activeBuild: () => Promise.resolve(options.build ?? ok('2')),
      caFloor: () => Promise.resolve(ok(options.floor ?? null)),
      supplierRef: (_build, code) => Promise.resolve(ok(options.refs?.[code] ?? null)),
      contractRows: (_build, query, ref, floor) => {
        reads.push({
          filters: query.filters,
          ref,
          kinds: query.valueKinds,
          floor,
          procedureType: query.procedureType,
        });
        return Promise.resolve(ok(options.rows ?? [row()]));
      },
      contractBreakdown: (_build, query, ref, floor, dimension) => {
        reads.push({ filters: query.filters, ref, kinds: query.valueKinds, floor, dimension });
        return Promise.resolve(ok(options.keyRows ?? [keyRow()]));
      },
      contractRecords: () => Promise.resolve(ok({ total: 0, facts: [] })),
      contractCoverage: () =>
        Promise.resolve(
          ok({
            total: '100',
            dated: '100',
            counted: '100',
            valued: '100',
            withCpv: '100',
            withGeo: '100',
            moneyBani: '1',
            moneyDatedBani: '1',
            moneyGeoBani: '1',
          })
        ),
    },
  };
};

const deps = (port: CaMoneyPort, d6: SupplierDisclosurePort = d6Port()) => {
  // Legacy procurement retired: no base generation; only the contract grain is routed.
  const base = fakeAnalysisRepo({ generation: null });
  return {
    analysisRepo: makeDaRoutingAnalysisRepo(
      base.repo,
      undefined,
      undefined,
      makeCaMoneyAnalysisSource(port, d6)
    ),
  };
};

const daGen = {
  buildId: '1763435400123456',
  publishedAt: null,
  matrixHash: null,
  quality: {},
  capabilities: { frameworkRole: false, supplierGeography: false, directAcquisitionV3: true },
};
const withDa = (
  port: CaMoneyPort,
  names: ReadonlyMap<string, { kind: string; name: string | null }>,
  options: {
    withNames?: boolean;
    viewless?: boolean;
    d6?: SupplierDisclosurePort;
    /** Runs when a look-up of the current release has ended, before any figure reads. */
    afterLookUp?: () => void;
  } = {}
) => {
  const asked: { build: string; codes: readonly string[] }[] = [];
  const notIn = () => Promise.resolve(err(serviceUnavailable('not in this test')));
  const d6 = options.d6 ?? d6Port();
  // Rows read from the names view (PROC-DG0B: only a view row can clear a code).
  const viewNames = new Map(
    [...names].map(([code, naming]) => [code, { source: 'view', ...naming }])
  );
  const lookup = (build: string, codes: readonly string[]) => {
    asked.push({ build, codes });
    return Promise.resolve(ok(viewNames as never));
  };
  const clearedSupplierCodes = (codes: readonly string[]) =>
    Promise.resolve(
      ok(
        new Set(
          options.viewless === true
            ? []
            : codes.filter((code) => clearsSupplierCode(viewNames.get(code) as never))
        )
      )
    );
  const namesPort = {
    namesOf: lookup,
    clearedCodesOf: (build: string, codes: readonly string[]) => {
      expect(build).toBe(daGen.buildId);
      return clearedSupplierCodes(codes);
    },
    clearedNamesOf: (build: string, codes: readonly string[]) =>
      options.viewless === true ? Promise.resolve(ok(null)) : lookup(build, codes),
  };
  return {
    asked,
    deps: {
      supplierDisclosure: d6,
      daSupplierNames: namesPort,
      supplierClearance: { clearedSupplierCodes },
      analysisRepo: makeDaRoutingAnalysisRepo(
        fakeAnalysisRepo({ generation: null }).repo,
        {
          generation: async () => {
            await new Promise((resolve) => setImmediate(resolve));
            options.afterLookUp?.();
            return ok(daGen);
          },
          statsFor: notIn,
          seriesFor: notIn,
          distinctSeriesFor: notIn,
          breakdownFor: notIn,
          concentrationFor: notIn,
          recordsFor: notIn,
          namesOf: notIn,
          clearedNamesOf: notIn,
          clearedCodesOf: notIn,
          clearedSupplierCodes: notIn,
        },
        undefined,
        makeCaMoneyAnalysisSource(
          port,
          d6,
          undefined,
          options.withNames === false ? undefined : namesPort
        )
      ),
    },
  };
};

describe('contract money shares on the routed source', () => {
  const ordinary = row({ count: 1n, sumBani: 125000n });
  const order = row({ contractKind: 'call_off', count: 1n, sumBani: 85924n });
  const ceiling = row({
    contractKind: 'framework_agreement',
    valueKind: 'framework_ceiling',
    count: 1n,
    sumBani: 2400001n,
  });
  const scope: AnalysisScope = { grain: 'contract', year: 2025 };
  const source = (facts: readonly CaMoneyRow[] = [ordinary, order, ceiling]) => {
    const base = fakePort().port;
    const port: CaMoneyPort = {
      ...base,
      contractRows: async (_build, query) =>
        ok(
          facts.filter((f) =>
            query.shapes.some(
              (s) => s.contractKind === f.contractKind && s.valueKind === f.valueKind
            )
          )
        ),
    };
    return deps(port);
  };
  it.each([
    { orderBani: 0n, hasAmount: true, expected: '0.0000' },
    { orderBani: 0n, hasAmount: false, expected: null },
  ])(
    'keeps observed zero separate from an unpriced order ($hasAmount)',
    async ({ orderBani, hasAmount, expected }) => {
      const r = await analysisShare(
        source([ordinary, { ...order, sumBani: orderBani, hasAmount }]),
        {
          numerator: { ...scope, frameworkRole: 'call_off' },
          denominator: scope,
        }
      );
      expect(r._unsafeUnwrap()).toMatchObject({
        share: expected,
        answerability: expected === null ? 'abstained' : 'served',
        numerator: { recordCount: '1', valueAwardedSum: hasAmount ? '0.00' : null },
        denominator: { valueAwardedSum: '1250.00' },
      });
    }
  );
  it('preserves a zero denominator but does not claim a percentage', async () => {
    const r = await analysisShare(source([{ ...order, sumBani: 0n }]), {
      numerator: { ...scope, frameworkRole: 'call_off' },
      denominator: scope,
    });
    expect(r._unsafeUnwrap()).toMatchObject({
      share: null,
      answerability: 'abstained',
      denominator: { valueAwardedSum: '0.00' },
      caveats: expect.arrayContaining([expect.stringContaining('zero')]),
    });
  });
  it('withholds a mixed ratio even if no ceiling is observed or the order is absent', async () => {
    const r = await analysisShare(source([ordinary]), {
      numerator: { ...scope, frameworkRole: 'call_off' },
      denominator: { ...scope, frameworkRole: 'all' },
    });
    expect(r._unsafeUnwrap()).toMatchObject({
      share: null,
      answerability: 'abstained',
      numerator: { recordCount: '0', valueAwardedSum: null },
      denominator: { recordCount: '1', valueAwardedSum: null, valueCeilingSum: null },
      caveats: expect.arrayContaining([expect.stringContaining('ceilings')]),
    });
  });
  // Independent expected sets for the five roles crossed with three record kinds.
  // O = ordinary award, C = call-off, F = framework ceiling. Only O is in CPV 30.
  it.each([false, true])(
    'checks all 450 share comparisons with a legacy base present = %s',
    async (active) => {
      const base = fakeAnalysisRepo({
        generation: active
          ? generation(undefined, { frameworkRole: false, supplierGeography: false })
          : null,
      });
      const port: CaMoneyPort = {
        ...fakePort().port,
        contractRows: async (_build, query) =>
          ok(query.filters.cpvPrefix === null ? [ordinary, order, ceiling] : [ordinary]),
      };
      const d = {
        analysisRepo: makeDaRoutingAnalysisRepo(
          base.repo,
          undefined,
          undefined,
          makeCaMoneyAnalysisSource(port, d6Port())
        ),
      };
      const roles = [undefined, 'standalone', 'call_off', 'framework_ceiling', 'all'] as const;
      const kinds = [undefined, 'contract_award', 'framework_agreement'] as const;
      const inputs = roles.flatMap((role) =>
        kinds.map((kind) => ({
          ...scope,
          ...(role === undefined ? {} : { frameworkRole: role }),
          ...(kind === undefined ? {} : { recordKind: kind }),
        }))
      );
      const sets = ['OC', 'OC', '', 'O', 'O', '', 'C', 'C', '', 'F', '', 'F', 'OCF', 'OC', 'F'];
      const bani = (s: string) =>
        (s.includes('O') ? 125000n : 0n) +
        (s.includes('C') ? 85924n : 0n) +
        (s.includes('F') ? 2400001n : 0n);
      for (const [i, n] of inputs.entries())
        for (const [j, dn] of inputs.entries())
          for (const byCpv of [false, true]) {
            const inner = sets[i]!;
            const outer = sets[j]!;
            const label = JSON.stringify([n, dn, byCpv]);
            const result = await analysisShare(d, {
              numerator: byCpv ? { ...n, cpvDivision: '30' } : n,
              denominator: dn,
            });
            const invalid =
              inner === '' ||
              outer === '' ||
              ['O', 'C', 'F'].some((x) => inner.includes(x) && !outer.includes(x)) ||
              (!byCpv && inner === outer);
            if (invalid) {
              expect(result._unsafeUnwrapErr().type, label).toBe('InvalidInput');
              continue;
            }
            const answer = result._unsafeUnwrap();
            if (outer === 'OCF' || (byCpv && !inner.includes('O'))) {
              expect(answer.share, label).toBeNull();
              expect(answer.answerability, label).toBe('abstained');
              continue;
            }
            // Half-up, four decimal places, independently of the server's Decimal division.
            const numerator = bani(byCpv ? 'O' : inner);
            const denominator = bani(outer);
            const scaled = (numerator * 10000n + denominator / 2n) / denominator;
            const digits = String(scaled).padStart(5, '0');
            expect(answer.share, label).toBe(digits.slice(0, -4) + '.' + digits.slice(-4));
          }
    }
  );

  it('counts orders inside the purchase default even without an active legacy generation', async () => {
    const r = await analysisShare(source(), {
      numerator: { ...scope, frameworkRole: 'call_off' },
      denominator: scope,
    });
    expect(r._unsafeUnwrap()).toMatchObject({
      share: '0.4074',
      numerator: { valueAwardedSum: '859.24' },
      denominator: { valueAwardedSum: '2109.24' },
    });
  });
  it('withholds overlapping money even in the stats operands, while preserving counts', async () => {
    const r = await analysisShare(source(), {
      numerator: { ...scope, frameworkRole: 'call_off' },
      denominator: { ...scope, frameworkRole: 'all' },
    });
    expect(r._unsafeUnwrap()).toMatchObject({
      share: null,
      answerability: 'abstained',
      numerator: { valueAwardedSum: '859.24' },
      denominator: {
        recordCount: '3',
        withValueCount: '3',
        valueAwardedSum: null,
        valueCeilingSum: null,
        avgValueAwarded: null,
        meta: { valueBasis: null },
      },
    });
  });
  it('labels ceiling-only operands even when the fraction equals one', async () => {
    const only = { ...scope, frameworkRole: 'framework_ceiling' } as const;
    const r = await analysisShare(source(), {
      numerator: { ...only, cpvDivision: '30' },
      denominator: only,
    });
    // Different declared scopes can have the same observed records.
    expect(r._unsafeUnwrap()).toMatchObject({
      share: '1.0000',
      numerator: {
        valueAwardedSum: null,
        valueCeilingSum: '24000.01',
        meta: { valueBasis: 'ceiling' },
      },
      denominator: {
        valueAwardedSum: null,
        valueCeilingSum: '24000.01',
        meta: { valueBasis: 'ceiling' },
      },
    });
  });
  it.each([
    { recordKind: 'contract_award' },
    { frameworkRole: 'all', recordKind: 'contract_award' },
    { frameworkRole: 'all' },
    { frameworkRole: 'call_off', recordKind: 'framework_agreement' },
    { frameworkRole: 'framework_ceiling' },
  ] as const)(
    'rejects a redundant, broader, disjoint or contradictory population %o before aggregate reads',
    async (filter) => {
      const f = fakePort();
      const r = await analysisShare(deps(f.port), {
        numerator: { ...scope, ...filter },
        denominator: scope,
      });
      expect(r._unsafeUnwrapErr().type).toBe('InvalidInput');
      expect(f.reads).toHaveLength(0);
    }
  );
});

describe('the money-build contract source', () => {
  it('answers contract stats from the money build with its own build id, D6 key and basis', async () => {
    const fake = fakePort();
    const result = await analysisStats(deps(fake.port), { scope: { grain: 'contract' } });
    const block = result._unsafeUnwrap().blocks[0];
    expect(block?.grain).toBe('contract');
    expect(block?.recordCount).toBe('10');
    expect(block?.valueAwardedSum).toBe('1000.00');
    expect(block?.meta.buildId).toBe('220210101');
    // The floor its figures count from, so a client never parses the build id.
    expect(block?.meta.caAwardDayFrom).toBe('2021-01-01');
    expect(block?.meta.disclosureKey).toBe(AS_OF);
    expect(block?.meta.dateBasis).toMatch(/^award_day/u);
    expect(block?.meta.caveats).toContain(CA_MONEY_VALUE_NOTE);
    expect(fake.reads[0]?.floor).toBe('2021-01-01');
    // A pin of the contract grain's own build is accepted; any other is refused.
    const pinned = await analysisStats(deps(fake.port), {
      scope: { grain: 'contract' },
      build: '220210101',
    });
    expect(pinned.isOk()).toBe(true);
  });

  it('reads the build’s recorded floor, and a new floor is a new build id', async () => {
    const fake = fakePort({ floor: '2018-01-01' });
    const block = (
      await analysisStats(deps(fake.port), { scope: { grain: 'contract' } })
    )._unsafeUnwrap().blocks[0];
    expect(block?.meta.buildId).toBe('220180101');
    expect(fake.reads[0]?.floor).toBe('2018-01-01');
  });

  it('a supplier not public now, or without an id in the build, abstains and reads nothing', async () => {
    const notPublic = fakePort({ refs: { '999999': 'r9' } });
    const a = (
      await analysisStats(deps(notPublic.port), {
        scope: { grain: 'contract', supplierCui: '999999' },
      })
    )._unsafeUnwrap().blocks[0];
    expect(a?.meta.answerability).toBe('abstained');
    expect(a?.recordCount).toBeNull();
    expect(a?.meta.caveats.some((c) => c.includes('withheld, not zero'))).toBe(true);
    expect(notPublic.reads).toEqual([]);

    const noRef = fakePort();
    const b = (
      await analysisStats(deps(noRef.port), { scope: { grain: 'contract', supplierCui: PUBLIC } })
    )._unsafeUnwrap().blocks[0];
    expect(b?.meta.answerability).toBe('abstained');
    expect(noRef.reads).toEqual([]);
    for (const read of [
      analysisSeries(deps(noRef.port), {
        scope: { grain: 'contract', supplierCui: PUBLIC },
        bucket: 'year',
        measure: 'recordCount',
      }),
      analysisBreakdown(deps(noRef.port), {
        scope: { grain: 'contract', supplierCui: PUBLIC },
        dimension: 'authority',
      }),
    ]) {
      expect((await read)._unsafeUnwrap()[0]?.meta.answerability).toBe('abstained');
    }
    expect(noRef.reads).toEqual([]);

    const publicRef = fakePort({ refs: { [PUBLIC]: 'r1' } });
    const named = withDa(publicRef.port, new Map([[PUBLIC, { kind: 'company', name: 'X' }]]));
    const c = await analysisStats(named.deps, {
      scope: { grain: 'contract', supplierCui: PUBLIC },
    });
    const block = c._unsafeUnwrap().blocks[0];
    expect(block?.recordCount).toBe('10');
    expect(block?.meta.caveats).toContain(CA_MONEY_JOINT_NOTE);
    expect(publicRef.reads[0]?.ref).toBe('r1');
    expect(named.asked).toEqual([]);
  });

  it('refuses an answer whose D6 publication moved during the request', async () => {
    const fake = fakePort({ refs: { [PUBLIC]: 'r1' } });
    // generation, pre-read, then the fresh check sees a newer publication.
    const moved = d6Port([AS_OF, AS_OF, '2026-11-28T11:00:00.000000Z']);
    const result = await analysisStats(deps(fake.port, moved), {
      scope: { grain: 'contract', supplierCui: PUBLIC },
    });
    expect(result._unsafeUnwrapErr()).toEqual({
      type: 'ServiceUnavailable',
      message: REPUBLISHED,
      reason: 'supplier_list_moved',
    });
  });

  it('refuses a build it did not issue, with a code of its own for the log', async () => {
    const source = makeCaMoneyAnalysisSource(fakePort().port, d6Port());
    const gen = (await source.generation())._unsafeUnwrap();
    if (gen === null) throw new Error('the fixture has a build');
    const read = await source.statsFor(
      { grain: 'contract', table: 'fact' } as never,
      { grain: 'contract' },
      { ...gen, buildId: '999' }
    );
    expect(read._unsafeUnwrapErr()).toEqual({
      type: 'ServiceUnavailable',
      message: REPUBLISHED,
      reason: 'money_build_moved',
    });
  });

  it('serves the anchor series measures and abstains on distinct counts', async () => {
    const fake = fakePort({ rows: [row(), row({ month: '2025-04', count: 3n })] });
    const series = (
      await analysisSeries(deps(fake.port), {
        scope: { grain: 'contract', recordKind: 'contract_award' },
        bucket: 'month',
        measure: 'recordCount',
      })
    )._unsafeUnwrap()[0];
    expect(series?.points.map((p) => [p.bucket, p.value])).toEqual([
      ['2025-03', '10'],
      ['2025-04', '3'],
    ]);
    const years = (
      await analysisSeries(deps(fake.port), {
        scope: { grain: 'contract' },
        bucket: 'year',
        measure: 'recordCount',
      })
    )._unsafeUnwrap()[0];
    expect(years?.points.map((p) => [p.bucket, p.value])).toEqual([['2025', '13']]);
    const distinct = (
      await analysisSeries(deps(fake.port), {
        scope: { grain: 'contract' },
        bucket: 'year',
        measure: 'distinctSuppliers',
      })
    )._unsafeUnwrap()[0];
    expect(distinct?.meta.answerability).toBe('abstained');
  });

  it('carries the floor its figures count from, the one in the build id, whatever the release publishes', async () => {
    for (const floor of [null, '2019-07-01', '2022-01-01']) {
      const fake = fakePort({ floor });
      const block = (
        await analysisStats(deps(fake.port), { scope: { grain: 'contract' } })
      )._unsafeUnwrap().blocks[0];
      expect(block?.meta.caAwardDayFrom?.replace(/-/gu, '')).toBe(block?.meta.buildId.slice(-8));
      expect(fake.reads[0]?.floor).toBe(block?.meta.caAwardDayFrom);
    }
  });

  it('abstains on breakdowns and concentration instead of failing the request', async () => {
    const fake = fakePort();
    const d = deps(fake.port);
    const breakdown = (
      await analysisBreakdown(d, { scope: { grain: 'contract' }, dimension: 'status' })
    )._unsafeUnwrap()[0];
    expect(breakdown?.meta.answerability).toBe('abstained');
    expect(breakdown?.meta.reason).toBe('GENERATION_LACKS_CAPABILITY');
    const concentration = (
      await analysisConcentration(d, { scope: { grain: 'contract' } })
    )._unsafeUnwrap()[0];
    expect(concentration?.meta.answerability).toBe('abstained');
    expect(fake.reads).toEqual([]);
  });

  it('a scope whose record kinds select nothing reads nothing', async () => {
    const fake = fakePort();
    const block = (
      await analysisStats(deps(fake.port), {
        scope: { grain: 'contract', recordKind: 'framework_agreement' },
      })
    )._unsafeUnwrap().blocks[0];
    expect(block?.recordCount).toBe('0');
    expect(fake.reads).toEqual([]);
  });

  it('refuses a scope field it cannot apply, naming it', async () => {
    const result = await analysisStats(deps(fakePort().port), {
      scope: { grain: 'contract', buyerRegion: 'Centru' },
    });
    const error = result._unsafeUnwrapErr();
    expect(error.type).toBe('InvalidInput');
    expect(error.message).toMatch(/buyer region/u);
  });

  it('an unreadable money build abstains the contract grain before any read', async () => {
    const fake = fakePort({ build: err(serviceUnavailable('down')) });
    const base = fakeAnalysisRepo();
    const d = {
      analysisRepo: makeDaRoutingAnalysisRepo(
        base.repo,
        undefined,
        undefined,
        makeCaMoneyAnalysisSource(fake.port, d6Port())
      ),
    };
    const blocks = (await analysisStats(d, { scope: {} }))._unsafeUnwrap().blocks;
    const contract = blocks.find((b) => b.grain === 'contract');
    expect(contract?.meta.answerability).toBe('abstained');
    expect(contract?.recordCount).toBeNull();
    expect(fake.reads).toEqual([]);
    // The other grains still answer from the base, with no contract floor.
    expect(blocks.find((b) => b.grain === 'procedure')?.meta.answerability).not.toBe('abstained');
    expect(blocks.find((b) => b.grain === 'procedure')?.meta.caAwardDayFrom).toBeNull();
    expect(base.calls.filter((call) => call.grain === 'contract')).toEqual([]);
  });
});

describe('the money-build contract source, review round 1', () => {
  it('echoes a withheld supplier as withheld, and re-checks D6 on an answer it did not read', async () => {
    const fake = fakePort();
    const d6 = d6Port();
    const d = { ...deps(fake.port, d6), supplierDisclosure: d6 };
    const block = (
      await analysisStats(d, { scope: { grain: 'contract', supplierCui: '999999' } })
    )._unsafeUnwrap().blocks[0];
    expect(block?.meta.canonicalScope).toContain('withheld');
    expect(block?.meta.canonicalScope).not.toContain('999999');

    // A public code without an id in the build reads nothing, and is still re-checked.
    const moved = d6Port([AS_OF, AS_OF, '2026-11-28T11:00:00.000000Z']);
    const raced = await analysisStats(deps(fakePort().port, moved), {
      scope: { grain: 'contract', supplierCui: PUBLIC },
    });
    expect(raced._unsafeUnwrapErr().type).toBe('ServiceUnavailable');
  });

  it('withholds a supplier scope the names view does not clear, as rankings do', async () => {
    const fake = fakePort({ refs: { [PUBLIC]: 'r1' } });
    for (const names of [new Map([[PUBLIC, { kind: 'hidden', name: null }]]), new Map()]) {
      const { deps: d } = withDa(fake.port, names);
      const block = (
        await analysisStats(d, { scope: { grain: 'contract', supplierCui: PUBLIC } })
      )._unsafeUnwrap().blocks[0];
      expect(block?.meta.answerability).toBe('abstained');
    }
    // Without the names gate at all: withheld too (fail closed).
    const none = (
      await analysisStats(deps(fake.port), { scope: { grain: 'contract', supplierCui: PUBLIC } })
    )._unsafeUnwrap().blocks[0];
    expect(none?.meta.answerability).toBe('abstained');
    expect(fake.reads).toEqual([]);
  });

  it('serves a public supplier’s joint-win money as totals quote it', async () => {
    const fake = fakePort({
      refs: { [PUBLIC]: 'r1' },
      rows: [row(), row({ jointWin: true, count: 5n, sumBani: 50_000n })],
    });
    const named = withDa(fake.port, new Map([[PUBLIC, { kind: 'company', name: 'X' }]]));
    const block = (
      await analysisStats(named.deps, { scope: { grain: 'contract', supplierCui: PUBLIC } })
    )._unsafeUnwrap().blocks[0];
    expect(block?.valueAwardedSum).toBe('1000.00');
    expect(block?.valueWithheldAssociationSum).toBe('500.00');
    expect(block?.recordCount).toBe('15');
  });

  it('abstains on unserved shapes even with a scope field stats would refuse', async () => {
    const fake = fakePort();
    const d = deps(fake.port);
    const breakdown = (
      await analysisBreakdown(d, {
        scope: { grain: 'contract', buyerRegion: 'Centru' },
        dimension: 'status',
      })
    )._unsafeUnwrap()[0];
    expect(breakdown?.meta.answerability).toBe('abstained');
    const distinct = (
      await analysisSeries(d, {
        scope: { grain: 'contract', buyerRegion: 'Centru' },
        bucket: 'year',
        measure: 'distinctAuthorities',
      })
    )._unsafeUnwrap()[0];
    expect(distinct?.meta.answerability).toBe('abstained');
    // Records are served (PROC-KB0Z, 30 Nov): a scope the stats refuse, they refuse.
    const records = await analysisRecords(d, {
      scope: { grain: 'contract', buyerRegion: 'Centru' },
    });
    expect(records._unsafeUnwrapErr().type).toBe('InvalidInput');
    expect(fake.reads).toEqual([]);
  });

  it('decides record kinds and supplier places by its own rules, not the base build’s', async () => {
    // A live base build without framework_role and with supplier geography served.
    const base = fakeAnalysisRepo({
      generation: generation(undefined, { frameworkRole: false, supplierGeography: true }),
    });
    const fake = fakePort({ rows: [row({ contractKind: 'call_off' })] });
    const d = {
      analysisRepo: makeDaRoutingAnalysisRepo(
        base.repo,
        undefined,
        undefined,
        makeCaMoneyAnalysisSource(fake.port, d6Port())
      ),
    };
    const callOffs = await analysisStats(d, {
      scope: { grain: 'contract', frameworkRole: 'call_off' },
    });
    expect(callOffs._unsafeUnwrap().blocks[0]?.recordCount).toBe('10');
    expect(fake.reads[0]?.filters.contractKinds).toEqual(['call_off']);
    const placed = await analysisStats(d, { scope: { grain: 'contract', supplierCounty: 'CJ' } });
    expect(placed._unsafeUnwrapErr().message).toMatch(/supplier geography/u);
  });

  it('a build whose coverage cannot be read, or whose id cannot be pinned, abstains', async () => {
    // A live base build answers the other grains; the contract grain's own source fails.
    const withBase = (port: CaMoneyPort) => ({
      analysisRepo: makeDaRoutingAnalysisRepo(
        fakeAnalysisRepo().repo,
        undefined,
        undefined,
        makeCaMoneyAnalysisSource(port, d6Port())
      ),
    });
    const unreadable = fakePort();
    const noCoverage: CaMoneyPort = {
      ...unreadable.port,
      contractCoverage: () => Promise.resolve(err(serviceUnavailable('denied'))),
    };
    const a = (
      await analysisStats(withBase(noCoverage), { scope: { grain: 'contract' } })
    )._unsafeUnwrap().blocks[0];
    expect(a?.meta.answerability).toBe('abstained');
    expect(unreadable.reads).toEqual([]);

    const huge = fakePort({ build: ok('123456789012') });
    const b = (
      await analysisStats(withBase(huge.port), { scope: { grain: 'contract' } })
    )._unsafeUnwrap().blocks[0];
    expect(b?.meta.answerability).toBe('abstained');
    expect(huge.reads).toEqual([]);
  });
});

describe('contract breakdowns from the money build (slice b)', () => {
  const keys = (over: Partial<CaMoneyKeyRow>[]): CaMoneyKeyRow[] => over.map((o) => keyRow(o));

  it('folds suppliers by today’s D6 before ranking, with withheld, joint and unknown buckets', () => {
    const rows = keys([
      { key: '111', keyClass: 'public', rows: 5n, withValue: 5n, sumBani: 500_000n },
      { key: '222', keyClass: 'public', rows: 9n, withValue: 9n, sumBani: 900_000n },
      // No longer public today: folded into withheld before ranking, never ranked by code.
      { key: '333', keyClass: 'public', rows: 7n, withValue: 7n, sumBani: 990_000n },
      // Not an organization identifier: folded too.
      { key: '1234567890123', keyClass: 'public', rows: 1n, withValue: 1n, sumBani: 100n },
      { key: null, keyClass: 'withheld', rows: 2n, withValue: 2n, sumBani: 20_000n },
      { key: null, keyClass: 'joint', rows: 3n, withValue: 3n, sumBani: 30_000n },
      { key: null, keyClass: 'none', rows: 1n, withValue: 0n, sumBani: 0n },
    ]);
    const read = caMoneyBreakdown(rows, compiled({}), 2, 'value', (code) =>
      ['111', '222'].includes(code)
    );
    expect(read.rankedBy).toBe('value');
    // Firms ranked within topN; withheld and joint always their own buckets after them.
    expect(read.buckets.map((b) => [b.kind, b.key, b.recordCount, b.valueAwardedSum])).toEqual([
      ['top', '222', '9', '9000.00'],
      ['top', '111', '5', '5000.00'],
      ['top', 'joint', '3', '300.00'],
      ['top', 'withheld', '10', '10101.00'],
      ['other', null, '0', '0.00'],
      ['unknown', null, '1', '0.00'],
    ]);
    // Buckets and totals reconcile by construction.
    expect(read.totals.rows).toBe('28');
    expect(read.totals.withValue).toBe('27');
    expect(read.totals.valueAwardedSum).toBe('24401.00');
    expect(read.buckets.some((b) => b.key === '333')).toBe(false);
    // A reserved group ranked below topN is never folded into other.
    const one = caMoneyBreakdown(rows, compiled({}), 1, 'value', (code) =>
      ['111', '222'].includes(code)
    );
    expect(one.buckets.map((b) => [b.kind, b.key, b.recordCount])).toEqual([
      ['top', '222', '9'],
      ['top', 'joint', '3'],
      ['top', 'withheld', '10'],
      ['other', null, '5'],
      ['unknown', null, '1'],
    ]);
  });

  it('ranks by records when nothing in scope has a counted value', () => {
    const read = caMoneyBreakdown(
      keys([
        { key: 'B', rows: 1n, withValue: 0n, sumBani: 0n },
        { key: 'A', rows: 3n, withValue: 0n, sumBani: 0n },
      ]),
      compiled({}),
      10,
      'value',
      null
    );
    expect(read.rankedBy).toBe('count');
    expect(read.buckets[0]?.key).toBe('A');
    expect(read.totals.valueAwardedSum).toBeNull();
  });

  it('names supplier buckets through the DA names gate and labels withheld and joint', async () => {
    const fake = fakePort({
      keyRows: keys([
        { key: PUBLIC, keyClass: 'public', rows: 5n, withValue: 5n, sumBani: 500_000n },
        { key: null, keyClass: 'withheld', rows: 2n, withValue: 2n, sumBani: 20_000n },
        { key: null, keyClass: 'joint', rows: 3n, withValue: 3n, sumBani: 30_000n },
      ]),
    });
    const { deps: d, asked } = withDa(
      fake.port,
      new Map([[PUBLIC, { kind: 'company', name: 'FIRMA SA' }]])
    );
    const block = (
      await analysisBreakdown(d, { scope: { grain: 'contract' }, dimension: 'supplier', topN: 10 })
    )._unsafeUnwrap()[0];
    expect(block?.meta.answerability).toBe('served');
    expect(
      block?.buckets
        .filter((b) => b.kind === 'top')
        .map((b) => [b.key, b.displayKind, b.displayName])
    ).toEqual([
      [PUBLIC, 'company', 'FIRMA SA'],
      ['joint', 'joint', null],
      ['withheld', 'withheld', null],
    ]);
    expect(asked).toEqual([{ build: daGen.buildId, codes: [PUBLIC] }]);
    expect(block?.meta.caveats.some((c) => c.startsWith('supplier buckets'))).toBe(true);
    expect(fake.reads[0]?.dimension).toBe('supplier');
  });

  it('folds a code the names gate may not show into withheld before the cut, whatever topN', async () => {
    const fake = fakePort({
      keyRows: keys([
        { key: PUBLIC, keyClass: 'public', rows: 9n, withValue: 9n, sumBani: 900_000n },
        { key: '222', keyClass: 'public', rows: 5n, withValue: 5n, sumBani: 500_000n },
      ]),
    });
    const publicBoth: SupplierDisclosurePort = {
      enforced: true,
      publicSupplierCodes: () => Promise.resolve(ok(codes(AS_OF, [PUBLIC, '222']))),
      privacyAsOf: () => Promise.resolve(ok(AS_OF)),
    };
    for (const topN of [1, 2]) {
      const { deps: d, asked } = withDa(
        fake.port,
        new Map([
          [PUBLIC, { kind: 'company', name: 'FIRMA SA' }],
          ['222', { kind: 'hidden', name: null }],
        ]),
        { d6: publicBoth }
      );
      const block = (
        await analysisBreakdown(d, { scope: { grain: 'contract' }, dimension: 'supplier', topN })
      )._unsafeUnwrap()[0];
      expect(block?.meta.answerability).toBe('served');
      expect(block?.buckets.some((b) => b.key === '222')).toBe(false);
      if (topN === 2) {
        expect(block?.buckets.find((b) => b.key === 'withheld')?.recordCount).toBe('5');
      }
      // Every candidate code is checked before ranking, not only the ranked ones.
      expect(asked[0]?.codes).toEqual([PUBLIC, '222']);
    }
  });

  it('PROC-DG0B: folds a code with no names-view row into withheld before the cut', async () => {
    const fake = fakePort({
      keyRows: keys([
        { key: PUBLIC, keyClass: 'public', rows: 9n, withValue: 9n, sumBani: 900_000n },
        { key: '222', keyClass: 'public', rows: 5n, withValue: 5n, sumBani: 500_000n },
        { key: '333', keyClass: 'public', rows: 4n, withValue: 4n, sumBani: 400_000n },
      ]),
    });
    const publicAll: SupplierDisclosurePort = {
      enforced: true,
      publicSupplierCodes: () => Promise.resolve(ok(codes(AS_OF, [PUBLIC, '222', '333']))),
      privacyAsOf: () => Promise.resolve(ok(AS_OF)),
    };
    const { deps: d } = withDa(
      fake.port,
      new Map([
        [PUBLIC, { kind: 'company', name: 'FIRMA SA' }],
        // The view read answered no row for 222 (not named yet); 333 is not in the answer at all.
        ['222', namingFromView(undefined)],
      ]),
      { d6: publicAll }
    );
    const block = (
      await analysisBreakdown(d, { scope: { grain: 'contract' }, dimension: 'supplier', topN: 3 })
    )._unsafeUnwrap()[0];
    expect(block?.meta.answerability).toBe('served');
    expect(block?.buckets.some((b) => b.key === '222' || b.key === '333')).toBe(false);
    expect(block?.buckets.find((b) => b.key === 'withheld')?.recordCount).toBe('9');
  });

  it('PROC-DG0B: a supplier scope with no names-view row abstains and reads nothing', async () => {
    const fake = fakePort({ refs: { [PUBLIC]: 'r1' } });
    const { deps: d } = withDa(fake.port, new Map([[PUBLIC, namingFromView(undefined)]]));
    const stats = (
      await analysisStats(d, { scope: { grain: 'contract', supplierCui: PUBLIC } })
    )._unsafeUnwrap().blocks[0];
    expect(stats?.meta.answerability).toBe('abstained');
    expect(stats?.recordCount).toBeNull();
    expect(stats?.meta.canonicalScope).toContain('supplierCui=withheld');
    expect(stats?.meta.canonicalScope).not.toContain(PUBLIC);
    expect(fake.reads).toEqual([]);
  });

  it('abstains a supplier breakdown when the names gate cannot be read', async () => {
    const fake = fakePort();
    const { deps: d } = withDa(fake.port, new Map(), { withNames: false });
    const block = (
      await analysisBreakdown(d, { scope: { grain: 'contract' }, dimension: 'supplier' })
    )._unsafeUnwrap()[0];
    expect(block?.meta.answerability).toBe('abstained');
    expect(block?.meta.caveats).toContain(
      'this supplier breakdown could not be read; try again later'
    );
    expect(block?.buckets).toEqual([]);
    expect(fake.reads).toEqual([]);
    // The names view not readable (no registry fallback for contract rankings): abstains too.
    const viewless = withDa(fakePort().port, new Map(), { viewless: true });
    const noView = (
      await analysisBreakdown(viewless.deps, {
        scope: { grain: 'contract' },
        dimension: 'supplier',
      })
    )._unsafeUnwrap()[0];
    expect(noView?.meta.answerability).toBe('abstained');
    expect(noView?.meta.caveats).toContain(
      'this supplier breakdown could not be read; try again later'
    );
    expect(noView?.buckets).toEqual([]);
    // A breakdown that shows no supplier code is unaffected.
    const cpv = (
      await analysisBreakdown(d, { scope: { grain: 'contract' }, dimension: 'cpvDivision' })
    )._unsafeUnwrap()[0];
    expect(cpv?.meta.answerability).toBe('served');
  });

  it('refuses a supplier ranking whose D6 publication moved during the request', async () => {
    const fake = fakePort({
      keyRows: keys([
        { key: PUBLIC, keyClass: 'public', rows: 5n, withValue: 5n, sumBani: 500_000n },
      ]),
    });
    // generation, the read, then the fresh check after naming sees a newer publication.
    const moved = d6Port([AS_OF, AS_OF, '2026-11-28T11:00:00.000000Z']);
    const { deps: d } = withDa(fake.port, new Map([[PUBLIC, { kind: 'company', name: 'X' }]]), {
      d6: moved,
    });
    const result = await analysisBreakdown(d, {
      scope: { grain: 'contract' },
      dimension: 'supplier',
    });
    expect(result._unsafeUnwrapErr()).toEqual({
      type: 'ServiceUnavailable',
      message: REPUBLISHED,
      reason: 'supplier_list_moved',
    });
  });

  describe('with one look-up of the release shared by two callers', () => {
    const COMPANY_KEYS = keys([
      { key: PUBLIC, keyClass: 'public', rows: 5n, withValue: 5n, sumBani: 500_000n },
    ]);
    const NAMES = new Map([[PUBLIC, { kind: 'company', name: 'ALFA TEST SRL' }]]);
    const rank = (d: ReturnType<typeof withDa>['deps']) =>
      analysisBreakdown(d, { scope: { grain: 'contract' }, dimension: 'supplier' });

    it('refuses a figure of a firm and a ranking when the supplier list is published in between', async () => {
      // The look-up sees the first publication; everything after it sees the next one.
      const moved = d6Port([AS_OF, '2026-11-28T11:00:00.000000Z']);
      const { deps: d } = withDa(
        fakePort({ keyRows: COMPANY_KEYS, refs: { [PUBLIC]: '7' } }).port,
        NAMES,
        { d6: moved }
      );
      const answers = await Promise.all([
        analysisStats(d, { scope: { grain: 'contract', supplierCui: PUBLIC } }),
        rank(d),
      ]);
      for (const answer of answers) {
        expect(answer._unsafeUnwrapErr()).toMatchObject({
          type: 'ServiceUnavailable',
          message: REPUBLISHED,
        });
      }
    });

    it('names no firm in a ranking when the right to the names is taken away in between', async () => {
      let lookUps = 0;
      const options: NonNullable<Parameters<typeof withDa>[2]> = {
        afterLookUp: () => {
          lookUps += 1;
          options.viewless = true;
        },
      };
      const { deps: d } = withDa(fakePort({ keyRows: COMPANY_KEYS }).port, NAMES, options);
      const answers = await Promise.all([rank(d), rank(d)]);
      expect(lookUps).toBe(1);
      for (const answer of answers) {
        expect(JSON.stringify(answer)).not.toContain('ALFA TEST SRL');
        expect(JSON.stringify(answer)).not.toContain(PUBLIC);
      }
      // With the right in place the same ranking names it.
      const named = withDa(fakePort({ keyRows: COMPANY_KEYS }).port, NAMES).deps;
      expect(JSON.stringify(await rank(named))).toContain('ALFA TEST SRL');
    });
  });

  it('re-checks D6 after a facets answer is assembled, whatever block read last', async () => {
    const fake = fakePort({
      keyRows: keys([
        { key: PUBLIC, keyClass: 'public', rows: 5n, withValue: 5n, sumBani: 500_000n },
      ]),
    });
    // generation, the supplier read, its own fresh check: all current (the authority read needs no
    // list); the final check after assembly sees a newer publication.
    const later = d6Port([AS_OF, AS_OF, AS_OF, '2026-11-28T11:00:00.000000Z']);
    const { deps: d } = withDa(fake.port, new Map([[PUBLIC, { kind: 'company', name: 'X' }]]), {
      d6: later,
    });
    const result = await analysisFacets(d, {
      scope: { grain: 'contract' },
      dimensions: ['supplier', 'authority'],
    });
    expect(result._unsafeUnwrapErr()).toEqual({
      type: 'ServiceUnavailable',
      message: REPUBLISHED,
      reason: 'supplier_list_moved',
    });
  });

  it('ranks only keys with a record in scope, by value only when a ranked key has money', () => {
    const read = caMoneyBreakdown(
      keys([
        { key: 'A', rows: 0n, withValue: 0n, sumBani: 0n, undated: 3n },
        { key: 'B', rows: 2n, withValue: 0n, sumBani: 0n },
        { key: null, keyClass: 'none', rows: 4n, withValue: 4n, sumBani: 40_000n },
      ]),
      compiled({ year: 2025 }),
      10,
      'value',
      null
    );
    expect(read.rankedBy).toBe('count');
    expect(read.buckets.filter((b) => b.kind === 'top').map((b) => b.key)).toEqual(['B']);
    expect(read.totals.undatedCount).toBe('3');
  });

  it('abstains on unserved shapes before any legacy refusal', async () => {
    const fake = fakePort();
    const d = deps(fake.port);
    const place = (
      await analysisBreakdown(d, { scope: { grain: 'contract' }, dimension: 'supplierCounty' })
    )._unsafeUnwrap()[0];
    expect(place?.meta.answerability).toBe('abstained');
    const status = (
      await analysisBreakdown(d, {
        scope: { grain: 'contract', supplierCui: PUBLIC, buyerRegion: 'Centru' },
        dimension: 'status',
      })
    )._unsafeUnwrap()[0];
    expect(status?.meta.answerability).toBe('abstained');
    expect(fake.reads).toEqual([]);
  });

  it('serves CPV, procedure, county and authority breakdowns, and applies the procedure scope', async () => {
    const fake = fakePort();
    for (const dimension of ['cpvGroup', 'procedureType', 'buyerCounty', 'authority'] as const) {
      const result = await analysisBreakdown(deps(fake.port), {
        scope:
          dimension === 'buyerCounty'
            ? { grain: 'contract', procedureType: 'Licitatie deschisa' }
            : { grain: 'contract', buyerCounty: 'CJ' },
        dimension,
      });
      if (result.isErr()) throw new Error(`${dimension}: ${result.error.message}`);
      const block = result.value[0];
      expect(block?.meta.answerability, dimension).toBe('served');
      expect(block?.buckets[0]?.key).toBe('45');
    }
    expect(fake.reads.map((r) => r.dimension)).toEqual([
      'cpvGroup',
      'procedureType',
      'buyerCounty',
      'authority',
    ]);
    expect(fake.reads[0]?.filters.countyCode).toBe('CJ');
    expect(fake.reads[2]?.filters.countyCode).toBeNull();
  });
});

describe('national supplier ranking skeletons (PROC-82X4 slice 1)', () => {
  const A = '111';
  const B = '222';
  const C = '333';
  const SCOPE: AnalysisScope = { year: 2025 };
  const RANK_ROWS: CaMoneyKeyRow[] = [
    keyRow({ key: A, keyClass: 'public', rows: 9n, withValue: 9n, sumBani: 900_000n }),
    keyRow({ key: B, keyClass: 'public', rows: 5n, withValue: 5n, sumBani: 500_000n }),
    keyRow({ key: C, keyClass: 'public', rows: 3n, withValue: 3n, sumBani: 300_000n }),
    keyRow({ key: null, keyClass: 'withheld', rows: 2n, withValue: 2n, sumBani: 20_000n }),
  ];

  /** A world whose D6 stamp and names view the test changes between requests. */
  const world = (
    options: {
      stamp?: string;
      shown?: readonly string[];
      d6?: 'enforced' | 'off';
      clock?: { t: number };
      rows?: readonly CaMoneyKeyRow[];
      admission?: { fullReadsMax?: number; fullReadWaitMs?: number; fullReadDeadlineMs?: number };
    } = {}
  ) => {
    const state = {
      stamp: options.stamp ?? AS_OF,
      shown: new Set(options.shown ?? [A, B, C]),
      asked: [] as (readonly string[])[],
      held: null as null | { release: () => void; promise: Promise<void> },
      /** The next names read fails: an Err, or a rejected promise. */
      fail: null as null | 'err' | 'throw',
      /** The registry name and kind the names view shows now (changes with no stamp). */
      naming: 'named' as 'named' | 'masked',
      label: 'FIRMA',
    };
    const fake = fakePort({ keyRows: options.rows ?? RANK_ROWS, refs: { [A]: '7' } });
    const d6: SupplierDisclosurePort = {
      enforced: options.d6 !== 'off',
      // 'unavailable' is D6 enforced but unreadable: an empty public set.
      publicSupplierCodes: () =>
        Promise.resolve(ok(codes(state.stamp, state.stamp === 'unavailable' ? [] : [A, B, C]))),
      privacyAsOf: () => Promise.resolve(ok(state.stamp)),
    };
    const names: CaSupplierNamesPortLike = {
      clearedCodesOf: (_build, asked) =>
        Promise.resolve(ok(new Set(asked.filter((code) => state.shown.has(code))))),
      clearedNamesOf: async (_build, asked) => {
        state.asked.push(asked);
        // The view as it stands when the read starts.
        const { label, naming } = state;
        if (state.held !== null) await state.held.promise;
        const fail = state.fail;
        state.fail = null;
        if (fail === 'throw') throw new Error('connection reset');
        if (fail === 'err') return err(serviceUnavailable('names view read failed'));
        return ok(
          new Map(
            asked.flatMap((code) =>
              state.shown.has(code)
                ? [
                    [
                      code,
                      namingFromView({
                        naming,
                        displayName: `${label} ${code} SA`,
                        codeShown: true,
                      }),
                    ],
                  ]
                : []
            )
          )
        );
      },
    };
    const clock = options.clock ?? { t: 0 };
    const source = makeCaMoneyAnalysisSource(fake.port, d6, undefined, names, {
      now: () => clock.t,
      ...(options.admission ?? {}),
    });
    const rank = async (topN = 2, scope: AnalysisScope = SCOPE) => {
      const gen = (await source.generation())._unsafeUnwrap();
      if (gen === null) throw new Error('no generation');
      return source.breakdownFor(
        {} as never,
        scope,
        { ...gen, namesBuildId: daGen.buildId },
        'supplier',
        topN,
        'value'
      );
    };
    const hold = () => {
      let release: () => void = () => undefined;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      state.held = { release, promise };
    };
    return { state, fake, rank, hold, clock };
  };

  type CaSupplierNamesPortLike = Parameters<typeof makeCaMoneyAnalysisSource>[3] & object;

  const shape = (read: {
    buckets: readonly { kind: string; key: string | null; recordCount: string }[];
  }) => read.buckets.map((b) => [b.kind, b.key, b.recordCount]);

  it('keeps the skeleton, and re-reads only the shown codes fresh on the next request', async () => {
    const w = world();
    const first = (await w.rank())._unsafeUnwrap();
    const second = (await w.rank())._unsafeUnwrap();
    expect(shape(second)).toEqual(shape(first));
    expect(shape(first)).toEqual([
      ['top', A, '9'],
      ['top', B, '5'],
      ['top', 'withheld', '2'],
      ['other', null, '3'],
      ['unknown', null, '0'],
    ]);
    // First: every candidate cleared, one key read. Second: no key read, only the 2 shown codes.
    expect(w.state.asked).toEqual([
      [A, B, C],
      [A, B],
    ]);
    expect(w.fake.reads).toHaveLength(1);
    // Names come from this request's fresh read, never from the kept skeleton.
    expect([...(second.names?.keys() ?? [])].sort()).toEqual([A, B]);
    expect(second.names?.get(A)?.name).toBe(`FIRMA ${A} SA`);
  });

  it('computes again when the D6 / naming stamp moves (a refill or a D6 change), never serving the old skeleton', async () => {
    const w = world();
    (await w.rank())._unsafeUnwrap();
    // The refill stamps data_as_of and C, in the tail, loses its row; the shown A and B still clear,
    // so only the stamp in the key can tell the old skeleton (C in other) is stale.
    w.state.stamp = '2026-11-30T16:00:00.000000Z';
    w.state.shown = new Set([A, B]);
    const after = (await w.rank())._unsafeUnwrap();
    expect(w.state.asked.at(-1)).toEqual([A, B, C]);
    expect(w.fake.reads).toHaveLength(2);
    expect(shape(after)).toEqual([
      ['top', A, '9'],
      ['top', B, '5'],
      ['top', 'withheld', '5'],
      ['other', null, '0'],
      ['unknown', null, '0'],
    ]);
  });

  it('recomputes uncached when a shown code stops clearing with no stamp, folding it into withheld', async () => {
    const w = world();
    (await w.rank())._unsafeUnwrap();
    // A registry refresh hides B, with no stamp.
    w.state.shown = new Set([A, C]);
    const read = (await w.rank())._unsafeUnwrap();
    // Fresh check of the shown codes [A, B] fails on B: a full read and a fresh fold.
    expect(w.state.asked).toEqual([
      [A, B, C],
      [A, B],
      [A, B, C],
    ]);
    expect(w.fake.reads).toHaveLength(2);
    expect(shape(read)).toEqual([
      ['top', A, '9'],
      ['top', C, '3'],
      ['top', 'withheld', '7'],
      ['other', null, '0'],
      ['unknown', null, '0'],
    ]);
    expect(read.buckets.some((b) => b.key === B)).toBe(false);
    // The recompute was not kept: the next request computes and keeps again.
    (await w.rank())._unsafeUnwrap();
    expect(w.state.asked.at(-1)).toEqual([A, B, C]);
  });

  it('runs one computation per key; a request that joins it re-reads its shown codes itself', async () => {
    const w = world();
    w.hold();
    const one = w.rank();
    const two = w.rank();
    // Both requests have started while the first computation is held at its names read.
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(w.state.asked).toEqual([[A, B, C]]);
    expect(w.fake.reads).toHaveLength(1);
    w.state.held?.release();
    w.state.held = null;
    const [r1, r2] = [(await one)._unsafeUnwrap(), (await two)._unsafeUnwrap()];
    expect(shape(r2)).toEqual(shape(r1));
    expect(w.fake.reads).toHaveLength(1);
    expect(w.state.asked).toEqual([
      [A, B, C],
      [A, B],
    ]);
  });

  it('expires a skeleton after 30 minutes, and keeps different scopes and topN apart', async () => {
    const w = world();
    (await w.rank())._unsafeUnwrap();
    w.clock.t = 30 * 60 * 1000 - 1;
    (await w.rank())._unsafeUnwrap();
    expect(w.fake.reads).toHaveLength(1);
    w.clock.t = 30 * 60 * 1000;
    (await w.rank())._unsafeUnwrap();
    expect(w.fake.reads).toHaveLength(2);
    (await w.rank(3))._unsafeUnwrap();
    (await w.rank(2, { year: 2024 }))._unsafeUnwrap();
    expect(w.fake.reads).toHaveLength(4);
  });

  it('keeps at most 64 skeletons, dropping the oldest', async () => {
    const w = world();
    for (let topN = 1; topN <= 65; topN += 1) (await w.rank(topN))._unsafeUnwrap();
    expect(w.fake.reads).toHaveLength(65);
    (await w.rank(65))._unsafeUnwrap();
    expect(w.fake.reads).toHaveLength(65);
    (await w.rank(1))._unsafeUnwrap();
    expect(w.fake.reads).toHaveLength(66);
  });

  it('keeps nothing without a D6 stamp or for a supplier-scoped ranking', async () => {
    const off = world({ d6: 'off' });
    (await off.rank())._unsafeUnwrap();
    (await off.rank())._unsafeUnwrap();
    expect(off.fake.reads).toHaveLength(2);
    const unavailable = world({ stamp: 'unavailable' });
    (await unavailable.rank())._unsafeUnwrap();
    (await unavailable.rank())._unsafeUnwrap();
    expect(unavailable.fake.reads).toHaveLength(2);
    const scoped = world();
    (await scoped.rank(2, { year: 2025, supplierCui: A }))._unsafeUnwrap();
    (await scoped.rank(2, { year: 2025, supplierCui: A }))._unsafeUnwrap();
    expect(scoped.fake.reads).toHaveLength(2);
    expect(scoped.fake.reads.every((r) => r.ref === '7')).toBe(true);
  });

  it('keeps no abstention and no error', async () => {
    const w = world();
    const viewless = makeCaMoneyAnalysisSource(
      w.fake.port,
      {
        enforced: true,
        publicSupplierCodes: () => Promise.resolve(ok(codes(AS_OF, [A, B, C]))),
        privacyAsOf: () => Promise.resolve(ok(AS_OF)),
      },
      undefined,
      {
        clearedNamesOf: () => Promise.resolve(ok(null)),
        clearedCodesOf: () => Promise.resolve(ok(new Set<string>())),
      }
    );
    const gen = (await viewless.generation())._unsafeUnwrap();
    if (gen === null) throw new Error('no generation');
    const g = { ...gen, namesBuildId: daGen.buildId };
    for (let i = 0; i < 2; i += 1) {
      const read = (
        await viewless.breakdownFor({} as never, SCOPE, g, 'supplier', 2, 'value')
      )._unsafeUnwrap();
      expect(read.abstainCaveat).toBeDefined();
      expect(read.buckets).toEqual([]);
    }
    expect(w.fake.reads).toHaveLength(2);
  });

  it('keeps no ranking that shows no firm (its warm read would read no clearance)', async () => {
    const w = world({ shown: [] });
    for (let i = 0; i < 2; i += 1) {
      const read = (await w.rank())._unsafeUnwrap();
      expect(read.buckets.filter((b) => b.kind === 'top').map((b) => b.key)).toEqual(['withheld']);
    }
    expect(w.fake.reads).toHaveLength(2);
  });

  it('drops the least recently used skeleton first', async () => {
    const w = world();
    for (let topN = 1; topN <= 64; topN += 1) (await w.rank(topN))._unsafeUnwrap();
    (await w.rank(1))._unsafeUnwrap(); // a hit: topN 1 is now the most recent
    (await w.rank(65))._unsafeUnwrap(); // drops topN 2, the least recent
    expect(w.fake.reads).toHaveLength(65);
    (await w.rank(1))._unsafeUnwrap();
    expect(w.fake.reads).toHaveLength(65);
    (await w.rank(2))._unsafeUnwrap();
    expect(w.fake.reads).toHaveLength(66);
  });

  it('serves this request’s names on a hit and on a join, never the kept or computing request’s', async () => {
    const w = world();
    (await w.rank())._unsafeUnwrap();
    // A registry refresh renames A and masks it, with no stamp: still cleared, served as read now.
    w.state.label = 'NOU';
    w.state.naming = 'masked';
    const hit = (await w.rank())._unsafeUnwrap();
    expect(hit.names?.get(A)).toMatchObject({ kind: 'person_masked', name: `NOU ${A} SA` });
    // A join: the computing request read 'FIRMA'; the joiner reads its own names after it.
    const j = world();
    j.hold();
    const one = j.rank();
    const two = j.rank();
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    j.state.label = 'ALTA';
    j.state.naming = 'masked';
    j.state.held?.release();
    j.state.held = null;
    expect((await one)._unsafeUnwrap().names?.get(A)).toMatchObject({
      kind: 'company',
      name: `FIRMA ${A} SA`,
    });
    expect((await two)._unsafeUnwrap().names?.get(A)).toMatchObject({
      kind: 'person_masked',
      name: `ALTA ${A} SA`,
    });
  });

  it('keeps no failed computation: an Err or a rejected read, then a retry that computes and keeps', async () => {
    for (const fail of ['err', 'throw'] as const) {
      const w = world();
      w.state.fail = fail;
      const failed = await w.rank();
      expect(failed.isErr()).toBe(true);
      expect(failed._unsafeUnwrapErr().type).toBe(
        fail === 'err' ? 'ServiceUnavailable' : 'Database'
      );
      (await w.rank())._unsafeUnwrap();
      (await w.rank())._unsafeUnwrap();
      // The retry computed (a second key read) and kept: the third request read no keys.
      expect(w.fake.reads).toHaveLength(2);
      expect(w.state.asked.at(-1)).toEqual([A, B]);
    }
  });

  it('refuses a warm read whose D6 / naming publication moves while it confirms', async () => {
    const w = world();
    (await w.rank())._unsafeUnwrap();
    w.hold();
    const pending = w.rank();
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    w.state.stamp = '2026-11-30T16:00:00.000000Z';
    w.state.held?.release();
    w.state.held = null;
    const read = await pending;
    expect(read._unsafeUnwrapErr()).toEqual({
      type: 'ServiceUnavailable',
      message: REPUBLISHED,
      reason: 'supplier_list_moved',
    });
  });

  it('runs at most the admitted full rankings at once, refusing as busy past the wait', async () => {
    const w = world({ admission: { fullReadsMax: 1, fullReadWaitMs: 20 } });
    w.hold();
    const first = w.rank(2);
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    // Another key: no slot frees within the wait.
    const busy = await w.rank(3);
    expect(busy._unsafeUnwrapErr()).toMatchObject({
      type: 'ServiceUnavailable',
      retryAfterSeconds: 5,
    });
    expect(w.fake.reads).toHaveLength(1);
    // A third waits for the slot and runs once the first is done.
    const third = w.rank(4);
    w.state.held?.release();
    w.state.held = null;
    (await first)._unsafeUnwrap();
    (await third)._unsafeUnwrap();
    expect(w.fake.reads).toHaveLength(2);
  });

  it('frees a stalled full ranking’s slot at its deadline, answering it and its joiners a timeout', async () => {
    const w = world({
      admission: { fullReadsMax: 1, fullReadWaitMs: 1000, fullReadDeadlineMs: 20 },
    });
    w.hold();
    const stalled = w.rank(2);
    const joiner = w.rank(2);
    for (const read of [await stalled, await joiner])
      expect(read._unsafeUnwrapErr()).toMatchObject({ type: 'Timeout' });
    // The slot is free again: another key is admitted and answered once the view responds.
    w.state.held?.release();
    w.state.held = null;
    (await w.rank(3))._unsafeUnwrap();
  });

  it('queues at most 8 full rankings; one more is refused as busy at once', async () => {
    const w = world({ admission: { fullReadsMax: 1, fullReadWaitMs: 1000 } });
    w.hold();
    const running = [w.rank(1)];
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    for (let topN = 2; topN <= 9; topN += 1) running.push(w.rank(topN));
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    const started = Date.now();
    const refused = await w.rank(10);
    expect(refused._unsafeUnwrapErr()).toMatchObject({
      type: 'ServiceUnavailable',
      retryAfterSeconds: 5,
    });
    expect(Date.now() - started).toBeLessThan(500);
    w.state.held?.release();
    w.state.held = null;
    for (const read of await Promise.all(running)) expect(read.isOk()).toBe(true);
  });
});

describe('the final names-gate check of a contract supplier answer (PROC-82X4 review)', () => {
  it('refuses the answer when a shown code stops clearing after its block was built', async () => {
    const fake = fakePort({
      keyRows: [
        keyRow({ key: PUBLIC, keyClass: 'public', rows: 5n, withValue: 5n, sumBani: 500_000n }),
      ],
    });
    const { deps: d } = withDa(
      fake.port,
      new Map([[PUBLIC, { kind: 'company', name: 'FIRMA SA' }]])
    );
    const served = await analysisBreakdown(d, {
      scope: { grain: 'contract' },
      dimension: 'supplier',
      topN: 10,
    });
    expect(served.isOk()).toBe(true);
    // The names gate no longer clears the code when the answer is complete (a hide or a revoke).
    const refused = await analysisBreakdown(
      {
        ...d,
        supplierClearance: { clearedSupplierCodes: () => Promise.resolve(ok(new Set<string>())) },
      },
      { scope: { grain: 'contract' }, dimension: 'supplier', topN: 10 }
    );
    expect(refused._unsafeUnwrapErr()).toEqual({
      type: 'ServiceUnavailable',
      message: REPUBLISHED,
      reason: 'republished',
    });
    expect(JSON.stringify(refused._unsafeUnwrapErr())).not.toContain(PUBLIC);
  });

  it('checks D6 last: a supplier D6 removes while the names gate is read is refused', async () => {
    const fake = fakePort({
      keyRows: [
        keyRow({ key: PUBLIC, keyClass: 'public', rows: 5n, withValue: 5n, sumBani: 500_000n }),
      ],
    });
    const state = { listed: [PUBLIC] };
    const d6: SupplierDisclosurePort = {
      enforced: true,
      publicSupplierCodes: () => Promise.resolve(ok(codes(AS_OF, state.listed))),
      privacyAsOf: () => Promise.resolve(ok(AS_OF)),
    };
    const { deps: d } = withDa(
      fake.port,
      new Map([[PUBLIC, { kind: 'company', name: 'FIRMA SA' }]]),
      { d6 }
    );
    const refused = await analysisBreakdown(
      {
        ...d,
        supplierClearance: {
          // The names gate still clears the code; D6 removes it while the gate is read.
          clearedSupplierCodes: (asked: readonly string[]) => {
            state.listed = [];
            return Promise.resolve(ok(new Set(asked)));
          },
        },
      },
      { scope: { grain: 'contract' }, dimension: 'supplier', topN: 10 }
    );
    expect(refused._unsafeUnwrapErr()).toEqual({
      type: 'ServiceUnavailable',
      message: REPUBLISHED,
      reason: 'supplier_list_moved',
    });
    expect(JSON.stringify(refused._unsafeUnwrapErr())).not.toContain(PUBLIC);
  });
});

describe('award evidence for the contract money source', () => {
  const scope = { grain: 'contract', year: 2025 } as const;
  const mixed = { ...scope, frameworkRole: 'all' } as const;
  const ceiling = { ...scope, frameworkRole: 'framework_ceiling' } as const;
  const award = row({ month: '2025-01', count: 1n, sumBani: 235075n });
  const callOff = row({ month: '2025-04', contractKind: 'call_off', count: 2n, sumBani: 100000n });
  const missing = row({
    month: '2025-05',
    contractKind: 'call_off',
    count: 1n,
    sumBani: 0n,
    hasAmount: false,
    currency: 'EUR',
  });
  const framework = row({
    month: '2025-01',
    contractKind: 'framework_agreement',
    valueKind: 'framework_ceiling',
    count: 1n,
    sumBani: 1200000n,
  });
  const facts = [
    award,
    callOff,
    missing,
    framework,
    { ...framework, hasAmount: false, sumBani: 0n },
  ];

  it('uses the same facts once without calling a ceiling plus its orders an award', async () => {
    const fake = fakePort({ rows: facts });
    const block = (await analysisStats(deps(fake.port), { scope: mixed }))._unsafeUnwrap()
      .blocks[0];
    expect(fake.reads).toHaveLength(1);
    expect(block).toMatchObject({
      recordCount: '6',
      withValueCount: '4',
      valueAwardedSum: null,
      valueCeilingSum: null,
      avgValueAwarded: null,
      meta: { valueBasis: null },
      contractAmounts: [
        {
          contractKind: 'ordinary',
          valueKind: 'awarded',
          recordCount: '1',
          withValueCount: '1',
          sumLei: '2350.75',
        },
        {
          contractKind: 'call_off',
          valueKind: 'awarded',
          recordCount: '3',
          withValueCount: '2',
          sumLei: '1000.00',
        },
        {
          contractKind: 'framework_agreement',
          valueKind: 'framework_ceiling',
          recordCount: '2',
          withValueCount: '1',
          sumLei: '12000.00',
        },
      ],
    });
    expect(JSON.stringify(block)).not.toContain('15350.75');
    const only = (await analysisStats(deps(fake.port), { scope: ceiling }))._unsafeUnwrap()
      .blocks[0];
    expect(only).toMatchObject({
      valueCeilingSum: '12000.00',
      valueAwardedSum: null,
      meta: { valueBasis: 'ceiling' },
    });
    expect(only).not.toHaveProperty('contractAmounts');
    const purchases = (
      await analysisStats(deps(fake.port), { scope: { ...mixed, recordKind: 'contract_award' } })
    )._unsafeUnwrap().blocks[0];
    expect(purchases).toMatchObject({ valueAwardedSum: '3350.75', valueCeilingSum: null });
    expect(purchases).not.toHaveProperty('contractAmounts');
  });

  it('keeps the dated supplier amount separate from the ceiling, joint and undated sums', async () => {
    const { supplier, buyer, year, ordinaryRon, callOffRon, jointRon, ceilingRon, undatedRon } =
      example;
    const bani = (value: string) => BigInt(value.replace('.', ''));
    const fact = (value: string, extra: Partial<CaMoneyRow> = {}) =>
      row({
        month: '2024-01',
        count: 1n,
        sumBani: bani(value),
        nativeSumMinor: bani(value),
        ...extra,
      });
    const purchases = [
      fact(ordinaryRon),
      fact(callOffRon, { contractKind: 'call_off' }),
      fact(jointRon, { jointWin: true }),
      fact(undatedRon, { dated: false, inRange: false, month: null }),
    ];
    const read = async (limits: boolean) => {
      const rows = limits
        ? [
            ...purchases,
            fact(ceilingRon, {
              contractKind: 'framework_agreement',
              valueKind: 'framework_ceiling',
            }),
          ]
        : purchases;
      const fake = fakePort({ rows, refs: { [supplier]: 'ref' } });
      const named = withDa(fake.port, new Map([[supplier, { kind: 'company', name: 'Test' }]]), {
        d6: { ...d6Port(), publicSupplierCodes: async () => ok(codes(AS_OF, [supplier])) },
      });
      const block = (
        await analysisStats(named.deps, {
          scope: {
            ...scope,
            year,
            authorityCui: buyer,
            supplierCui: supplier,
            ...(limits && { frameworkRole: 'all' as const }),
          },
        })
      )._unsafeUnwrap().blocks[0];
      expect(fake.reads).toMatchObject([
        { ref: 'ref', filters: { buyerCode: buyer, from: '2024-01-01', to: '2024-12-31' } },
      ]);
      return block;
    };
    expect(await read(true)).toMatchObject({
      contractAmounts: [
        { sumLei: ordinaryRon, unattributedJointLei: jointRon },
        { sumLei: callOffRon },
        { sumLei: ceilingRon },
      ],
      meta: { undatedInScope: { count: '1', valueRon: null } },
    });
    const a = await read(false);
    expect(a).toMatchObject({
      valueAwardedSum: example.expected.individualRon,
      valueWithheldAssociationSum: jointRon,
      meta: { undatedInScope: { count: '1', valueRon: undatedRon } },
    });
    expect(bani(a!.valueAwardedSum!) * 100n).toBe(
      bani(example.turnoverRon) * BigInt(example.expected.percent)
    );
  });

  it('distinguishes an empty population from a disjoint contract kind and role', async () => {
    const d = deps(fakePort({ rows: [] }).port);
    const empty = (await analysisStats(d, { scope: mixed }))._unsafeUnwrap().blocks[0];
    expect(empty?.recordCount).toBe('0');
    expect(empty?.contractAmounts?.map((x) => x.sumLei)).toEqual([null, null, null]);
    const disjoint = (
      await analysisStats(d, { scope: { ...scope, recordKind: 'framework_agreement' } })
    )._unsafeUnwrap().blocks[0];
    expect(disjoint?.meta.caveats).toContainEqual(expect.stringContaining('no records in common'));
    expect(disjoint?.recordCount).toBe('0');
  });
  it('keeps joint awards out of supplier figures and withholds the entire breakdown on a blocked read', async () => {
    const fake = fakePort({
      rows: [{ ...award, sumBani: 0n }, { ...callOff, count: 1n, jointWin: true }, framework],
      refs: { [PUBLIC]: 'r1' },
    });
    const blocked = await analysisStats(deps(fake.port), {
      scope: { ...mixed, supplierCui: '999999' },
    });
    const prior = blocked._unsafeUnwrap().blocks[0];
    expect(prior?.meta.answerability).toBe('abstained');
    expect(prior).not.toHaveProperty('contractAmounts');
    expect(fake.reads).toHaveLength(0);
    const named = withDa(fake.port, new Map([[PUBLIC, { kind: 'company', name: 'X' }]]));
    const output = (
      await analysisStats(named.deps, { scope: { ...mixed, supplierCui: PUBLIC } })
    )._unsafeUnwrap().blocks[0];
    expect(output).toMatchObject({
      recordCount: '3',
      withValueCount: '2',
      valueWithheldAssociationSum: null,
      contractAmounts: [
        { sumLei: '0.00', unattributedJointLei: null },
        { sumLei: null, withValueCount: '0', unattributedJointLei: '1000.00' },
        { sumLei: '12000.00', unattributedJointLei: null },
      ],
    });
  });

  it('does not disclose mixed undated money or mix monetary series', async () => {
    const fake = fakePort({
      rows: [...facts, { ...award, month: null, dated: false, inRange: false }],
    });
    const context = deps(fake.port);
    const stats = (await analysisStats(context, { scope: mixed }))._unsafeUnwrap().blocks[0];
    expect(stats?.meta.undatedInScope).toEqual({ count: '1', valueRon: null });
    const counts = (
      await analysisSeries(context, { scope: mixed, bucket: 'year', measure: 'recordCount' })
    )._unsafeUnwrap()[0];
    expect(counts).toMatchObject({
      points: [{ value: '6' }],
      meta: { undatedInScope: { valueRon: null } },
    });
    const initial = fake.reads.length;
    const money = (
      await analysisSeries(context, { scope: mixed, bucket: 'year', measure: 'valueAwardedSum' })
    )._unsafeUnwrap()[0];
    expect(money).toMatchObject({ points: [], meta: { answerability: 'abstained' } });
    expect(fake.reads).toHaveLength(initial);
  });

  // The live V3 quality calculation currently permits spend. Force a blocked verdict to
  // prove that projected components and measure aliases cannot bypass a future refusal.
  it('does not present a ceiling basis or mixed amounts when the spend gate abstains', async () => {
    const source = fakeAnalysisRepo({
      generation: generation(
        { contract: verdict({ spend: 'abstain' }) },
        { frameworkRole: true, supplierGeography: false, contractMoneyV3: true }
      ),
      stats: () => ({
        ...fakeStats(),
        contractAmounts: [
          {
            contractKind: 'ordinary',
            valueKind: 'awarded',
            recordCount: '1',
            withValueCount: '1',
            sumLei: '789.01',
            unattributedJointLei: null,
          },
        ],
      }),
    });
    for (const input of [mixed, ceiling]) {
      const r = (
        await analysisStats({ analysisRepo: source.repo }, { scope: input })
      )._unsafeUnwrap().blocks[0];
      expect(r?.recordCount).not.toBeNull();
      expect(r?.meta.valueBasis).toBeNull();
      expect(r?.valueAwardedSum).toBeNull();
      expect(r?.valueCeilingSum).toBeNull();
      expect(r).not.toHaveProperty('contractAmounts');
      expect(r?.moneyVerdicts[0]?.answerability).toBe('abstained');
    }
    const ranking = await analysisBreakdown(
      { analysisRepo: source.repo },
      { scope: mixed, dimension: 'cpvDivision', rankBy: 'value' }
    );
    expect(ranking._unsafeUnwrapErr()).toMatchObject({ type: 'InvalidInput', field: 'rankBy' });
    expect(source.calls.every((c) => c.method !== 'breakdownFor')).toBe(true);
  });

  it.each(['valueCeilingSum', 'valueAwardedSum'] as const)(
    'keeps the ceiling label after refusing a held supplier series selected with %s',
    async (measure) => {
      const f = fakePort();
      const out = await analysisSeries(deps(f.port), {
        scope: { ...ceiling, supplierCui: '999999' },
        bucket: 'year',
        measure,
      });
      expect(out._unsafeUnwrap()[0]).toMatchObject({
        measure: 'valueCeilingSum',
        points: [],
        meta: { answerability: 'abstained', counts: null },
      });
      expect(f.reads).toHaveLength(0);
    }
  );

  it('refuses a mixed price ranking the same way before individual supplier checks', async () => {
    const f = fakePort();
    let lookups = 0;
    for (const withheld of [false, true]) {
      const { analysisRepo } = deps(f.port);
      const ranking = await analysisBreakdown(
        {
          analysisRepo: {
            ...analysisRepo,
            supplierScopeWithheld: async () => {
              lookups++;
              return ok(withheld);
            },
          },
        },
        { scope: { ...mixed, supplierCui: PUBLIC }, dimension: 'cpvDivision', rankBy: 'value' }
      );
      expect(ranking._unsafeUnwrapErr()).toMatchObject({ type: 'InvalidInput', field: 'rankBy' });
    }
    expect(f.reads).toHaveLength(0);
    expect(lookups).toBe(0);
  });

  it('keeps an observed zero, a missing month amount and a ceiling distinguishable', async () => {
    const d = deps(fakePort({ rows: [{ ...award, sumBani: 0n }, missing, framework] }).port);
    const result = (
      await analysisSeries(d, { scope, bucket: 'month', measure: 'valueAwardedSum' })
    )._unsafeUnwrap()[0];
    expect(result?.points).toEqual([
      { bucket: '2025-01', value: '0.00' },
      { bucket: '2025-05', value: null },
    ]);
    for (const measure of ['valueAwardedSum', 'valueCeilingSum'] as const) {
      const money = await analysisSeries(d, { scope: ceiling, bucket: 'year', measure });
      expect(money._unsafeUnwrap()[0]).toMatchObject({
        points: [{ value: '12000.00' }],
        measure: 'valueCeilingSum',
        meta: { valueBasis: 'ceiling' },
      });
    }
    for (const input of [scope, mixed]) {
      expect(
        (
          await analysisSeries(d, { scope: input, bucket: 'year', measure: 'valueCeilingSum' })
        ).isErr()
      ).toBe(true);
    }
  });

  const groups = [
    keyRow({ key: '32', rows: 2n, withValue: 1n, sumBani: 10000n }),
    keyRow({ key: '30', rows: 2n, withValue: 0n, sumBani: 0n }),
    keyRow({ key: '31', rows: 2n, withValue: 1n, sumBani: 0n }),
  ];
  it('ranks mixed counts separately, with no value or price-based tie-break', async () => {
    const fake = fakePort({ keyRows: groups });
    const d = deps(fake.port);
    for (const args of [{}, { rankBy: 'count' as const }]) {
      const block = (
        await analysisBreakdown(d, { scope: mixed, dimension: 'cpvDivision', ...args })
      )._unsafeUnwrap()[0];
      expect(block?.rankedBy).toBe('count');
      expect(
        block?.buckets
          .slice(0, 3)
          .map((b) => [b.key, b.shareOfScope, b.valueSum, b.valueAwardedSum])
      ).toEqual(['30', '31', '32'].map((k) => [k, '0.3333', null, null]));
    }
    const reads = fake.reads.length;
    const price = await analysisBreakdown(d, {
      scope: mixed,
      dimension: 'cpvDivision',
      rankBy: 'value',
    });
    expect(price._unsafeUnwrapErr().type).toBe('InvalidInput');
    expect(fake.reads).toHaveLength(reads);
  });
  it('distinguishes no priced record from a measured zero in value shares', async () => {
    const d = deps(fakePort({ keyRows: groups }).port);
    const read = await analysisBreakdown(d, { scope, dimension: 'cpvDivision', rankBy: 'value' });
    const buckets = read._unsafeUnwrap()[0]?.buckets;
    expect(buckets?.find((x) => x.key === '31')).toMatchObject({
      shareOfScope: '0.0000',
      valueSum: '0.00',
    });
    expect(buckets?.find((x) => x.key === '30')).toMatchObject({
      shareOfScope: null,
      valueSum: null,
    });
  });
});
