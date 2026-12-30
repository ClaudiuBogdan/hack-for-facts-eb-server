/**
 * The analysis records of the money-build contract grain (PROC-KB0Z, root 30 Nov): ids, order and
 * total from the build under the stats' own WHERE and shapes, so a scope's pages count and sum to its
 * figures; details from the contract-award views by key, a record they no longer hold still listed.
 * The fake build answers both the figures and the pages from one list of facts.
 */

import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { analysisRecords, analysisStats } from '@/modules/procurement/core/analysis-usecases.js';
import {
  caMoneyCountedLei,
  compileCaMoneyScope,
  type CaMoneyPort,
  type CaMoneyQuery,
  type CaMoneyRecordDetail,
  type CaMoneyRecordDetailsPort,
  type CaMoneyRecordFact,
  type CaMoneyRow,
} from '@/modules/procurement/core/ca-money-analysis.js';
import { caMoneyRecordDetailOf } from '@/modules/procurement/core/ca-records-usecases.js';
import { makeCaMoneyAnalysisSource } from '@/modules/procurement/shell/repo/ca-money-analysis-source.js';
import { makeDaRoutingAnalysisRepo } from '@/modules/procurement/shell/repo/da-routing-analysis-repo.js';
import {
  serviceUnavailable,
  timeoutError,
  type ApiError,
  type PublicSupplierCodes,
  type SupplierDisclosurePort,
} from '@/modules/shared/index.js';

import { fakeAnalysisRepo } from './analysis-fakes.js';

import type { AnalysisScope } from '@/modules/procurement/core/analysis-scope.js';
import type { CaRecord } from '@/modules/procurement/core/ca-records.js';

/** The one sentence of a refusal to repeat; the cause is the log's `reason` only. */
const REPUBLISHED = 'the data was republished during this request; repeat the request';

const AS_OF = '2026-11-28T10:00:00.000000Z';
const PUBLIC = '14837428';
const HIDDEN = '14837429';

interface Fact extends CaMoneyRecordFact {
  readonly refs: readonly string[];
}

const fact = (n: number, over: Partial<Fact> = {}): Fact => ({
  recordId: `seap:ca:${String(n)}:1`,
  contractKind: 'ordinary',
  valueKind: 'awarded',
  status: 'awarded',
  additive: true,
  awardDay: '2025-03-10',
  amountBani: BigInt(n) * 1000n,
  jointWin: false,
  cpvCode: '45000000-7',
  refs: [],
  ...over,
});

/**
 * One scope's facts: ordinary and call-off awards (2024, 2025, undated), a framework ceiling, every
 * exclusion the totals rule makes (another status, not additive, no amount), a supplier's solo and
 * joint wins, and ties on the award day and on the value.
 */
const FACTS: readonly Fact[] = [
  fact(1, { refs: ['r1'] }),
  fact(2, { awardDay: '2025-03-10', amountBani: 1000n, refs: ['r1'] }),
  fact(3, { awardDay: '2025-07-01', jointWin: true, refs: ['r1', 'r2'] }),
  fact(4, { awardDay: '2025-07-01', contractKind: 'call_off' }),
  fact(5, { awardDay: '2025-12-31', status: 'identity_review' }),
  fact(6, { awardDay: '2025-01-01', additive: false }),
  fact(7, { awardDay: '2025-02-02', amountBani: null }),
  fact(8, { awardDay: '2024-05-05' }),
  fact(9, { awardDay: null }),
  fact(10, { awardDay: null, jointWin: true, refs: ['r1', 'r3'] }),
  fact(11, {
    awardDay: '2025-04-04',
    contractKind: 'framework_agreement',
    valueKind: 'framework_ceiling',
  }),
  fact(12, { awardDay: '2025-03-10', amountBani: 1000n, refs: ['r1'] }),
];

/** The WHERE the shell builds (contractWhere + shapes), undated rows admitted. */
const inWhere = (f: Fact, q: CaMoneyQuery, ref: string | null): boolean =>
  q.shapes.some((s) => s.contractKind === f.contractKind && s.valueKind === f.valueKind) &&
  (f.awardDay === null ||
    ((q.filters.from === null || f.awardDay >= q.filters.from) &&
      (q.filters.to === null || f.awardDay <= q.filters.to))) &&
  (ref === null || f.refs.includes(ref));

/** The SQL's counted lei, written independently of `caMoneyCountedLei`. */
const countedBani = (f: Fact, q: CaMoneyQuery): bigint | null =>
  f.status === 'awarded' &&
  f.additive &&
  f.amountBani !== null &&
  !(q.filters.supplierCode !== null && f.jointWin)
    ? f.amountBani
    : null;

/** The first comparison that orders two rows (an explicit zero check per key). */
const firstOf = (...orders: readonly number[]): number => orders.find((o) => o !== 0) ?? 0;

const byNullsLast = (a: bigint | string | null, b: bigint | string | null, dir: 1 | -1): number =>
  a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -dir : dir;

const fakeBuild = (
  facts: readonly Fact[],
  refs: Record<string, string> = { [PUBLIC]: 'r1' }
): { port: CaMoneyPort; pages: number } => {
  const state = { port: undefined as unknown as CaMoneyPort, pages: 0 };
  state.port = {
    activeBuild: () => Promise.resolve(ok('2')),
    caFloor: () => Promise.resolve(ok(null)),
    supplierRef: (_build, code) => Promise.resolve(ok(refs[code] ?? null)),
    contractRows: (_build, query, ref) =>
      Promise.resolve(
        ok(
          facts
            .filter((f) => inWhere(f, query, ref))
            .map((f): CaMoneyRow => ({
              valueKind: f.valueKind,
              status: f.status,
              additive: f.additive,
              dated: f.awardDay !== null,
              inRange: f.awardDay !== null,
              hasAmount: f.amountBani !== null,
              jointWin: f.jointWin,
              vatBasis: 'unknown',
              currency: 'RON',
              unverifiedHead: false,
              listValue: false,
              withheldSupplier: false,
              count: 1n,
              sumBani: f.amountBani ?? 0n,
              nativeSumMinor: f.amountBani ?? 0n,
              contractKind: f.contractKind,
              month: f.awardDay === null ? null : f.awardDay.slice(0, 7),
            }))
        )
      ),
    contractBreakdown: () => Promise.resolve(ok([])),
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
    contractRecords: (_build, query, ref, _floor, page) => {
      state.pages += 1;
      const listed = facts.filter(
        (f) => inWhere(f, query, ref) && (!query.bounded || f.awardDay !== null)
      );
      const byId = (a: Fact, b: Fact) => (a.recordId < b.recordId ? -1 : 1);
      const sorted = [...listed].sort((a, b) => {
        if (page.sort === 'date_desc')
          return firstOf(byNullsLast(a.awardDay, b.awardDay, -1), byId(a, b));
        if (page.sort === 'date_asc')
          return firstOf(byNullsLast(a.awardDay, b.awardDay, 1), byId(a, b));
        const dir = page.sort === 'value_desc' ? -1 : 1;
        return firstOf(
          byNullsLast(countedBani(a, query), countedBani(b, query), dir),
          byNullsLast(a.awardDay, b.awardDay, -1),
          byId(a, b)
        );
      });
      return Promise.resolve(
        ok({
          total: listed.length,
          facts: sorted
            .slice(page.offset, page.offset + page.limit)
            .map(({ refs: _refs, ...f }) => f),
        })
      );
    },
  };
  return {
    get port() {
      return state.port;
    },
    get pages() {
      return state.pages;
    },
  };
};

const d6 = (list: readonly string[] = [PUBLIC]): SupplierDisclosurePort => ({
  enforced: true,
  publicSupplierCodes: () =>
    Promise.resolve(ok(Object.assign(new Set(list), { asOf: AS_OF }) as PublicSupplierCodes)),
  privacyAsOf: () => Promise.resolve(ok(AS_OF)),
});

const detail = (n: number): CaMoneyRecordDetail => ({
  title: `Contract ${String(n)}`,
  authorityCui: '4300001',
  authorityName: 'PRIMARIA TESTULUI',
  supplierCui: PUBLIC,
  supplierName: 'ALFA SRL',
  supplierDisplayKind: 'company',
});

/** Details for every id but `gone`; `answer` replaces the whole read. */
const detailsPort = (
  gone: readonly string[] = [],
  answer?: Result<ReadonlyMap<string, CaMoneyRecordDetail>, ApiError>
): CaMoneyRecordDetailsPort & { asked: string[][] } => {
  const asked: string[][] = [];
  return {
    asked,
    detailsOf: (ids) => {
      asked.push([...ids]);
      if (answer !== undefined) return Promise.resolve(answer);
      return Promise.resolve(
        ok(
          new Map(
            ids
              .filter((id) => !gone.includes(id))
              .map((id) => [id, detail(Number(id.split(':')[2]))] as const)
          )
        )
      );
    },
  };
};

const depsOf = (
  port: CaMoneyPort,
  records?: CaMoneyRecordDetailsPort,
  disclosure: SupplierDisclosurePort = d6(),
  /** The names view clears PUBLIC on these calls (1-based); every call when absent. */
  clearsOn?: (call: number) => boolean
) => {
  let call = 0;
  // The names view clears PUBLIC (PROC-DG0B: a supplier scope reads only a cleared code).
  const notIn = () => Promise.resolve(err(serviceUnavailable('not in this test')));
  const names = {
    clearedNamesOf: notIn,
    clearedCodesOf: (_build: string, codes: readonly string[]) => {
      call += 1;
      const clears = clearsOn === undefined || clearsOn(call);
      return Promise.resolve(ok(new Set(codes.filter((code) => clears && code === PUBLIC))));
    },
  };
  return {
    supplierDisclosure: disclosure,
    supplierClearance: {
      clearedSupplierCodes: (codes: readonly string[]) =>
        Promise.resolve(ok(new Set(codes.filter((code) => code === PUBLIC)))),
    },
    analysisRepo: makeDaRoutingAnalysisRepo(
      fakeAnalysisRepo({ generation: null }).repo,
      // The DA publication the names gate reads (its build id is the contract grain's namesBuildId).
      {
        generation: () =>
          Promise.resolve(
            ok({
              buildId: '1763435400123456',
              publishedAt: null,
              matrixHash: null,
              quality: {},
              capabilities: {
                frameworkRole: false,
                supplierGeography: false,
                directAcquisitionV3: true,
              },
            })
          ),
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
      makeCaMoneyAnalysisSource(port, disclosure, undefined, names, {
        ...(records !== undefined && { records }),
      })
    ),
  };
};

/** Every page of a scope at `pageSize`, in order. */
const allPages = async (
  deps: ReturnType<typeof depsOf>,
  scope: AnalysisScope,
  sort: 'date_desc' | 'date_asc' | 'value_desc' | 'value_asc',
  pageSize: number
) => {
  const first = (await analysisRecords(deps, { scope, sort, page: 1, pageSize }))._unsafeUnwrap();
  const items = [...first.items];
  const total = Number(first.total);
  for (let page = 2; (page - 1) * pageSize < total; page += 1)
    items.push(
      ...(await analysisRecords(deps, { scope, sort, page, pageSize }))._unsafeUnwrap().items
    );
  return { first, items, total };
};

const sumLei = (values: readonly (string | null)[]): string | null => {
  const counted = values.filter((v): v is string => v !== null);
  if (counted.length === 0) return null;
  const bani = counted.reduce((acc, v) => acc + BigInt(v.replace('.', '')), 0n);
  const text = bani.toString().padStart(3, '0');
  return `${text.slice(0, -2)}.${text.slice(-2)}`;
};

describe('money-build contract records: the pages count and sum to the figures', () => {
  const scopes: readonly [string, AnalysisScope][] = [
    ['a year (windowed: undated records apart)', { grain: 'contract', year: 2025 }],
    ['all time (undated records listed)', { grain: 'contract' }],
    ['every framework role', { grain: 'contract', frameworkRole: 'all' }],
    ['framework ceilings only', { grain: 'contract', frameworkRole: 'framework_ceiling' }],
    ['a supplier with joint wins, a year', { grain: 'contract', supplierCui: PUBLIC, year: 2025 }],
    ['a supplier with joint wins, all time', { grain: 'contract', supplierCui: PUBLIC }],
  ];
  for (const [label, scope] of scopes)
    for (const sort of ['date_desc', 'date_asc', 'value_desc', 'value_asc'] as const)
      it(`${label}, ${sort}: records reconcile to the selected amount basis`, async () => {
        const build = fakeBuild(FACTS);
        const deps = depsOf(build.port, detailsPort());
        const block = (await analysisStats(deps, { scope }))._unsafeUnwrap().blocks[0];
        const { first, items, total } = await allPages(deps, scope, sort, 2);
        expect(first.meta.answerability).not.toBe('abstained');
        expect(first.total).toBe(block?.recordCount);
        expect(items).toHaveLength(total);
        expect(new Set(items.map((item) => item.id)).size).toBe(total);
        if (scope.frameworkRole === 'all') {
          expect(block?.valueAwardedSum).toBeNull();
          expect(block?.valueCeilingSum).toBeNull();
          expect(block?.contractAmounts).toHaveLength(3);
          for (const kind of ['ordinary', 'call_off', 'framework_agreement'] as const) {
            const selected = items.filter((v) => v.contractKind === kind);
            expect(
              selected.every(
                (v) =>
                  v.valueKind === (kind === 'framework_agreement' ? 'framework_ceiling' : 'awarded')
              )
            ).toBe(true);
            expect(block?.contractAmounts?.find((x) => x.contractKind === kind)).toMatchObject({
              recordCount: String(selected.length),
              withValueCount: String(selected.filter((v) => v.valueRon !== null).length),
              sumLei: sumLei(selected.map((v) => v.valueRon)),
            });
          }
          expect(items.every((v) => v.contractKind !== null && v.contractKind !== undefined)).toBe(
            true
          );
        } else if (scope.frameworkRole === 'framework_ceiling') {
          expect(block?.valueAwardedSum).toBeNull();
          expect(sumLei(items.map((v) => v.valueRon))).toBe(block?.valueCeilingSum);
        } else {
          expect(sumLei(items.map((v) => v.valueRon))).toBe(block?.valueAwardedSum ?? null);
        }
        expect(items.filter((item) => item.valueRon !== null)).toHaveLength(
          Number(block?.withValueCount)
        );
      });

  it('orders by the counted value, nulls last, ties by award day then id', async () => {
    const deps = depsOf(fakeBuild(FACTS).port, detailsPort());
    const { items } = await allPages(deps, { grain: 'contract', year: 2025 }, 'value_desc', 3);
    expect(items.map((item) => [item.id.split(':')[2], item.valueRon])).toEqual([
      ['4', '40.00'],
      ['3', '30.00'],
      // Equal values on one award day: by record id (as text: ':12:' before ':1:').
      ['12', '10.00'],
      ['1', '10.00'],
      ['2', '10.00'],
      // Counted none: by award day (desc), then id.
      ['5', null],
      ['7', null],
      ['6', null],
    ]);
  });

  it('a supplier scope lists its joint wins without value, as its figures leave them out', async () => {
    const deps = depsOf(fakeBuild(FACTS).port, detailsPort());
    const page = (
      await analysisRecords(deps, { scope: { grain: 'contract', supplierCui: PUBLIC, year: 2025 } })
    )._unsafeUnwrap();
    const joint = page.items.find((item) => item.id === 'seap:ca:3:1');
    expect(joint).toMatchObject({ valueRon: null, status: 'awarded' });
    // Unscoped, the same record counts its value.
    const all = (
      await analysisRecords(deps, { scope: { grain: 'contract', year: 2025 }, pageSize: 100 })
    )._unsafeUnwrap();
    expect(all.items.find((item) => item.id === 'seap:ca:3:1')?.valueRon).toBe('30.00');
  });

  it('serves the build’s date, kind, status and CPV with the views’ title, buyer and supplier', async () => {
    const deps = depsOf(fakeBuild(FACTS).port, detailsPort());
    const page = (
      await analysisRecords(deps, {
        scope: { grain: 'contract', frameworkRole: 'all', year: 2025 },
        pageSize: 100,
      })
    )._unsafeUnwrap();
    expect(page.items.find((item) => item.id === 'seap:ca:11:1')).toMatchObject({
      date: '2025-04-04',
      title: 'Contract 11',
      authorityCui: '4300001',
      supplierCui: PUBLIC,
      supplierName: 'ALFA SRL',
      supplierDisplayKind: 'company',
      valueRon: '110.00',
      status: 'awarded',
      recordKind: 'framework_agreement',
      cpvCode: '45000000-7',
      detailsAvailable: true,
    });
    expect(page.items.find((item) => item.id === 'seap:ca:4:1')?.recordKind).toBe('contract_award');
    expect(page.meta.caAwardDayFrom).toBe('2021-01-01');
    expect(
      page.meta.caveats.some((c) => c.startsWith('contract records are the money build'))
    ).toBe(true);
    expect(
      page.meta.caveats.some((c) => c.includes('consortium award lists once per member'))
    ).toBe(false);
  });
});

describe('money-build contract records: the build decides a joint win', () => {
  it('names no supplier for a fact the build marks a joint win, whatever the release lists', async () => {
    // The details port names one winner for every id, fact 3 (a joint win in the build) included.
    const deps = depsOf(fakeBuild(FACTS).port, detailsPort());
    const page = (
      await analysisRecords(deps, { scope: { grain: 'contract', year: 2025 }, pageSize: 100 })
    )._unsafeUnwrap();
    expect(page.items.find((item) => item.id === 'seap:ca:3:1')).toMatchObject({
      title: 'Contract 3',
      supplierCui: null,
      supplierName: null,
      supplierDisplayKind: null,
      valueRon: '30.00',
      detailsAvailable: true,
    });
    expect(page.items.find((item) => item.id === 'seap:ca:1:1')?.supplierCui).toBe(PUBLIC);
  });
});

describe('money-build contract records: a supplier scope’s fresh D6 check runs last', () => {
  it('reads the details before the fresh D6 publication, and refuses when D6 moved', async () => {
    const events: string[] = [];
    let fresh = 0;
    const moving: SupplierDisclosurePort = {
      enforced: true,
      publicSupplierCodes: (options) => {
        if (options?.fresh === true) {
          fresh += 1;
          events.push('d6 fresh');
        }
        // The withheld-scope gate's fresh read sees today's publication; the one after the page a
        // new one.
        const asOf = options?.fresh === true && fresh > 1 ? '2026-11-29T10:00:00.000000Z' : AS_OF;
        return Promise.resolve(
          ok(Object.assign(new Set([PUBLIC]), { asOf }) as PublicSupplierCodes)
        );
      },
      privacyAsOf: () => Promise.resolve(ok(AS_OF)),
    };
    const records = detailsPort();
    const logged: CaMoneyRecordDetailsPort = {
      detailsOf: (ids) => {
        events.push('details');
        return records.detailsOf(ids);
      },
    };
    const deps = depsOf(fakeBuild(FACTS).port, logged, moving);
    const answer = await analysisRecords(deps, {
      scope: { grain: 'contract', supplierCui: PUBLIC, year: 2025 },
    });
    expect(answer._unsafeUnwrapErr()).toEqual({
      type: 'ServiceUnavailable',
      message: REPUBLISHED,
      reason: 'supplier_list_moved',
    });
    expect(fresh).toBeGreaterThan(0);
    expect(events.indexOf('details')).toBeGreaterThanOrEqual(0);
    // The last fresh D6 read follows the details read.
    expect(events.lastIndexOf('d6 fresh')).toBeGreaterThan(events.indexOf('details'));
  });
});

describe('money-build contract records: the floor in the meta', () => {
  it('is the floor the page was read under, not a fixed day', async () => {
    const build = fakeBuild(FACTS);
    const floors: string[] = [];
    const port: CaMoneyPort = {
      ...build.port,
      caFloor: () => Promise.resolve(ok('2019-07-01')),
      contractRecords: (b, query, ref, floor, page) => {
        floors.push(floor);
        return build.port.contractRecords(b, query, ref, floor, page);
      },
    };
    const page = (
      await analysisRecords(depsOf(port, detailsPort()), { scope: { grain: 'contract' } })
    )._unsafeUnwrap();
    expect(page.meta.caAwardDayFrom).toBe('2019-07-01');
    expect(floors).toEqual(['2019-07-01']);
    expect(page.meta.buildId.endsWith('20190701')).toBe(true);
  });
});

describe('money-build contract records: details the views do not hold', () => {
  it('lists a record the release no longer holds with the build’s fields only, and says so', async () => {
    const records = detailsPort(['seap:ca:1:1']);
    const deps = depsOf(fakeBuild(FACTS).port, records);
    const page = (
      await analysisRecords(deps, { scope: { grain: 'contract', year: 2025 }, pageSize: 100 })
    )._unsafeUnwrap();
    expect(page.total).toBe('8');
    expect(page.items).toHaveLength(8);
    expect(page.items.find((item) => item.id === 'seap:ca:1:1')).toMatchObject({
      date: '2025-03-10',
      title: null,
      authorityCui: null,
      authorityName: null,
      supplierCui: null,
      supplierName: null,
      valueRon: '10.00',
      detailsAvailable: false,
    });
    expect(page.items.filter((item) => item.detailsAvailable === true)).toHaveLength(7);
    expect(page.meta.answerability).toBe('served');
    expect(page.meta.caveats.filter((c) => c.startsWith('1 record(s) on this page'))).toHaveLength(
      1
    );
    // One details read per page, of exactly its ids.
    expect(records.asked).toEqual([page.items.map((item) => item.id)]);
  });

  it('with the contract-award views off or unreadable, lists every record without details', async () => {
    for (const reason of ['not_enabled', 'not_deployed', 'not_readable', 'no_data'] as const) {
      const deps = depsOf(
        fakeBuild(FACTS).port,
        detailsPort([], err(serviceUnavailable('views', reason)))
      );
      const page = (
        await analysisRecords(deps, { scope: { grain: 'contract', year: 2025 }, pageSize: 100 })
      )._unsafeUnwrap();
      expect(page.total).toBe('8');
      expect(page.items.every((item) => item.detailsAvailable === false)).toBe(true);
      expect(page.meta.caveats.some((c) => c.startsWith('8 record(s) on this page'))).toBe(true);
    }
    // Without a details port at all (the views not wired), the same.
    const bare = (
      await analysisRecords(depsOf(fakeBuild(FACTS).port), {
        scope: { grain: 'contract', year: 2025 },
      })
    )._unsafeUnwrap();
    expect(bare.items.every((item) => item.detailsAvailable === false)).toBe(true);
  });

  it('answers a failed details read as its error (retryable), never a page without details', async () => {
    for (const failure of [
      timeoutError('Contract-award read timed out.'),
      serviceUnavailable(
        'contract-award data was republished during this request; repeat the request',
        'republished'
      ),
    ]) {
      const deps = depsOf(fakeBuild(FACTS).port, detailsPort([], err(failure)));
      const answer = await analysisRecords(deps, { scope: { grain: 'contract', year: 2025 } });
      expect(answer._unsafeUnwrapErr()).toEqual(failure);
    }
  });
});

describe('money-build contract records: gates as the figures', () => {
  it('refuses a supplier page when D6 drops the code after the final names check', async () => {
    let fresh = 0;
    const dropping: SupplierDisclosurePort = {
      enforced: true,
      publicSupplierCodes: (options) => {
        if (options?.fresh === true) fresh += 1;
        // Every read lists PUBLIC until the last fresh one, after the page and its names check.
        const list = options?.fresh === true && fresh >= 3 ? [] : [PUBLIC];
        return Promise.resolve(
          ok(Object.assign(new Set(list), { asOf: AS_OF }) as PublicSupplierCodes)
        );
      },
      privacyAsOf: () => Promise.resolve(ok(AS_OF)),
    };
    const answer = await analysisRecords(depsOf(fakeBuild(FACTS).port, detailsPort(), dropping), {
      scope: { grain: 'contract', supplierCui: PUBLIC, year: 2025 },
    });
    expect(fresh).toBe(3);
    expect(answer._unsafeUnwrapErr()).toEqual({
      type: 'ServiceUnavailable',
      message: REPUBLISHED,
      reason: 'supplier_list_moved',
    });
    // Without a supplier scope no extra read is made.
    fresh = 0;
    const plain = await analysisRecords(depsOf(fakeBuild(FACTS).port, detailsPort(), dropping), {
      scope: { grain: 'contract', year: 2025 },
    });
    expect(plain.isOk()).toBe(true);
    expect(fresh).toBe(0);
  });

  it('refuses, retryably, a supplier scope the names view stops clearing after the gate', async () => {
    const build = fakeBuild(FACTS);
    // The gate's read clears PUBLIC; the page's own guarded read no longer does.
    const deps = depsOf(build.port, detailsPort(), d6(), (call) => call === 1);
    const answer = await analysisRecords(deps, {
      scope: { grain: 'contract', supplierCui: PUBLIC, year: 2025 },
    });
    expect(answer._unsafeUnwrapErr()).toEqual({
      type: 'ServiceUnavailable',
      message: REPUBLISHED,
      reason: 'supplier_scope_moved',
    });
    expect(build.pages).toBe(0);
  });

  it('abstains a supplier scope the build reads nothing for, reading no page', async () => {
    const build = fakeBuild(FACTS);
    const records = detailsPort();
    // HIDDEN is not public under D6.
    const page = (
      await analysisRecords(depsOf(build.port, records), {
        scope: { grain: 'contract', supplierCui: HIDDEN },
      })
    )._unsafeUnwrap();
    expect(page.meta.answerability).toBe('abstained');
    expect(page.total).toBeNull();
    expect(page.items).toEqual([]);
    expect(build.pages).toBe(0);
    expect(records.asked).toEqual([]);
  });

  it('refuses a scope field the figures refuse, by name', async () => {
    const deps = depsOf(fakeBuild(FACTS).port, detailsPort());
    const records = await analysisRecords(deps, {
      scope: { grain: 'contract', buyerRegion: 'Centru' },
    });
    const stats = await analysisStats(deps, {
      scope: { grain: 'contract', buyerRegion: 'Centru' },
    });
    expect(records._unsafeUnwrapErr().message).toBe(stats._unsafeUnwrapErr().message);
  });

  it('a scope whose record kinds select nothing lists nothing', async () => {
    const build = fakeBuild(FACTS);
    const page = (
      await analysisRecords(depsOf(build.port, detailsPort()), {
        scope: { grain: 'contract', recordKind: 'framework_agreement' },
      })
    )._unsafeUnwrap();
    expect(page.total).toBe('0');
    expect(page.items).toEqual([]);
    expect(build.pages).toBe(0);
  });
});

describe('the counted lei of one fact', () => {
  const q = (scope: AnalysisScope) => compileCaMoneyScope(scope)._unsafeUnwrap();
  const f = (over: Partial<CaMoneyRecordFact>): CaMoneyRecordFact => ({
    recordId: 'seap:ca:1:1',
    contractKind: 'ordinary',
    valueKind: 'awarded',
    status: 'awarded',
    additive: true,
    awardDay: '2025-01-01',
    amountBani: 12345n,
    jointWin: false,
    cpvCode: null,
    ...over,
  });
  it('is the amount only where the totals rule counts it', () => {
    expect(caMoneyCountedLei(f({}), q({}))).toBe('123.45');
    expect(caMoneyCountedLei(f({ status: 'identity_review' }), q({}))).toBeNull();
    expect(caMoneyCountedLei(f({ additive: false }), q({}))).toBeNull();
    expect(caMoneyCountedLei(f({ amountBani: null }), q({}))).toBeNull();
    expect(caMoneyCountedLei(f({ jointWin: true }), q({}))).toBe('123.45');
    expect(caMoneyCountedLei(f({ jointWin: true }), q({ supplierCui: PUBLIC }))).toBeNull();
    // Undated: counted with no window (the stats count it then).
    expect(caMoneyCountedLei(f({ awardDay: null }), q({}))).toBe('123.45');
  });
});

describe('a contract-award record’s details for a records row', () => {
  const record = (over: Partial<CaRecord>): CaRecord =>
    ({
      recordId: 'seap:ca:1:1',
      title: 'Lucrari',
      buyer: {
        fiscalCode: '4300001',
        displayKind: 'authority',
        name: 'PRIMARIA',
        nameSource: 'registry',
        countyCode: null,
        siruta: null,
        region: null,
      },
      winners: [
        { order: 1, displayKind: 'company', fiscalCode: PUBLIC, name: 'ALFA SRL', disclosed: true },
      ],
      ...over,
    }) as CaRecord;
  it('names one served winner, never a joint award’s or a withheld one', () => {
    expect(caMoneyRecordDetailOf(record({}))).toEqual({
      title: 'Lucrari',
      authorityCui: '4300001',
      authorityName: 'PRIMARIA',
      supplierCui: PUBLIC,
      supplierName: 'ALFA SRL',
      supplierDisplayKind: 'company',
    });
    const joint = caMoneyRecordDetailOf(
      record({
        winners: [
          { order: 1, displayKind: 'company', fiscalCode: PUBLIC, name: 'ALFA', disclosed: true },
          { order: 2, displayKind: 'company', fiscalCode: '123', name: 'BETA', disclosed: true },
        ],
      })
    );
    expect([joint.supplierCui, joint.supplierName, joint.supplierDisplayKind]).toEqual([
      null,
      null,
      null,
    ]);
    for (const displayKind of ['withheld', 'unidentified'] as const) {
      const one = caMoneyRecordDetailOf(
        record({
          winners: [{ order: 1, displayKind, fiscalCode: null, name: null, disclosed: null }],
        })
      );
      expect([one.supplierCui, one.supplierName, one.supplierDisplayKind]).toEqual([
        null,
        null,
        null,
      ]);
    }
    const codeOnly = caMoneyRecordDetailOf(
      record({
        winners: [
          { order: 1, displayKind: 'code_only', fiscalCode: PUBLIC, name: 'X', disclosed: true },
        ],
      })
    );
    expect([codeOnly.supplierCui, codeOnly.supplierName, codeOnly.supplierDisplayKind]).toEqual([
      PUBLIC,
      null,
      'code_only',
    ]);
  });
  it('never names a person buyer by code', () => {
    for (const [displayKind, name] of [
      ['person_masked', 'Io** Po****'],
      ['unknown', null],
    ] as const) {
      const one = caMoneyRecordDetailOf(
        record({
          buyer: {
            fiscalCode: '1960101123456',
            displayKind,
            name,
            nameSource: null,
            countyCode: null,
            siruta: null,
            region: null,
          },
        })
      );
      expect(one.authorityCui).toBeNull();
      expect(one.authorityName).toBe(name);
    }
  });
  it('keeps the code alone for a buyer named only by the portal', () => {
    const one = caMoneyRecordDetailOf(
      record({
        buyer: {
          fiscalCode: '4300001',
          displayKind: 'authority',
          name: 'ASOCIATIA DE DEZVOLTARE X',
          nameSource: 'portal',
          countyCode: null,
          siruta: null,
          region: null,
        },
      })
    );
    expect([one.authorityCui, one.authorityName]).toEqual(['4300001', null]);
  });
});
