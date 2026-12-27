/**
 * Procurement — the buyer list of the child sitemaps (owner decision, 1 Dec 2026): the buyers
 * present in the active money build, read from that build only, with the contract-award
 * predicate the coverage read uses (one definition), failing closed without an active build.
 * Owner, 2 Dec: both legs count records only through the month the buyer page counts, from the
 * same national monthly series the page reads its cutoff from.
 *
 * A scripted ClickHouse reader, money port and national series. Every code below is invented.
 */
import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import {
  compileCaMoneyScope,
  type CaMoneyPort,
} from '@/modules/procurement/core/ca-money-analysis.js';
import { CA_FLOOR_DAY } from '@/modules/procurement/core/ca-records.js';
import {
  contractAwardRecordWhere,
  makeClickhouseMoneyRepo,
} from '@/modules/procurement/shell/repo/clickhouse-money-repo.js';
import {
  makeProcurementSitemapSources,
  type NationalMonths,
} from '@/modules/procurement/shell/repo/sitemap-keys.js';
import { databaseError, serviceUnavailable, type ApiError } from '@/modules/shared/core/errors.js';

import type { AnalysisScope } from '@/modules/procurement/core/analysis-scope.js';
import type { AnalysisSeriesPoint } from '@/modules/procurement/core/analysis-usecases.js';
import type { ClickhouseReader } from '@/modules/procurement/shell/repo/clickhouse-reader.js';
import type { ProdDatabase } from '@/modules/shared/index.js';
import type { Kysely } from 'kysely';

const reader = (answer: Result<readonly Record<string, unknown>[], ApiError>) => {
  const sqls: string[] = [];
  const r: ClickhouseReader = {
    query: (sql) => {
      sqls.push(sql);
      return Promise.resolve(answer as never);
    },
  };
  return { r, sqls };
};

const money = (
  build: Result<string | null, ApiError>,
  floor: Result<string | null, ApiError> = ok('2018-01-01')
): Pick<CaMoneyPort, 'activeBuild' | 'caFloor'> & { floors: string[]; builds: number[] } => {
  const floors: string[] = [];
  const builds: number[] = [];
  return {
    floors,
    builds,
    activeBuild: () => {
      builds.push(1);
      return Promise.resolve(build);
    },
    caFloor: (asked) => {
      floors.push(asked);
      return Promise.resolve(floor);
    },
  };
};

/** 2 December 2026: the last whole year is 2025, the year in progress 2026. */
const NOW = Date.UTC(2026, 11, 2, 10);

type NationalAnswer = Awaited<ReturnType<NationalMonths>>;

const served = (points: readonly AnalysisSeriesPoint[]): NationalAnswer =>
  ok([{ points, meta: { answerability: 'served' } }]);

/** A typical month of 2025 holds 100 records; each population has its own last full month. */
const monthsThrough = (last: string): AnalysisSeriesPoint[] => {
  const points: AnalysisSeriesPoint[] = [];
  for (const year of [2025, 2026]) {
    for (let month = 1; month <= 12; month += 1) {
      const bucket = `${String(year)}-${String(month).padStart(2, '0')}`;
      points.push({ bucket, value: bucket <= last ? '100' : '3' });
    }
  }
  return points;
};

/** The national series, by grain: direct purchases full through `direct`, awards through `contract`. */
const national = (
  direct: string | NationalAnswer = '2026-11',
  contract: string | NationalAnswer = '2026-10'
) => {
  const scopes: AnalysisScope[] = [];
  const shapes: string[] = [];
  const answerOf = (given: string | NationalAnswer): NationalAnswer =>
    typeof given === 'string' ? served(monthsThrough(given)) : given;
  return {
    scopes,
    shapes,
    read: ({ scope, bucket, measure }: Parameters<NationalMonths>[0]): Promise<NationalAnswer> => {
      scopes.push(scope);
      shapes.push(`${bucket} ${measure}`);
      return Promise.resolve(answerOf(scope.grain === 'direct_acquisition' ? direct : contract));
    },
  };
};

const listOf = async (
  port: Pick<CaMoneyPort, 'activeBuild' | 'caFloor'>,
  r: ClickhouseReader,
  signal: AbortSignal = new AbortController().signal,
  series: ReturnType<typeof national> = national(),
  now = NOW
) => {
  const [source] = makeProcurementSitemapSources(port, r, series.read, () => now);
  if (source === undefined) throw new Error('no source');
  expect(source.type).toBe('procurement-institutions');
  return source.listKeys(signal);
};

/** The keys of a list answer (the source answers keys with the facts of its read). */
const keysOf = (answer: Awaited<ReturnType<typeof listOf>>) => {
  const value = answer._unsafeUnwrap();
  return Array.isArray(value) ? value : (value as { keys: readonly unknown[] }).keys;
};

/** The WHERE the analysis's contract-award rows read under `floor` (its `contractRows`). */
const awardRowsWhere = async (floor: string): Promise<string> => {
  const { r, sqls } = reader(ok([]));
  const scope = compileCaMoneyScope({ grain: 'contract', recordKind: 'contract_award' });
  await makeClickhouseMoneyRepo({ db: {} as Kysely<ProdDatabase>, reader: r }).contractRows(
    '17',
    scope._unsafeUnwrap(),
    null,
    floor
  );
  const statement = sqls[0] ?? '';
  return statement.slice(
    statement.indexOf('WHERE ') + 'WHERE '.length,
    statement.indexOf('\n         GROUP BY')
  );
};

describe('procurement sitemap: the buyers of the active money build', () => {
  it('reads the active build once, its own floor, and only its own facts table', async () => {
    const { r, sqls } = reader(
      ok([
        { key: '9921004', counted: '1' },
        { key: '9921012', counted: '1' },
      ])
    );
    const port = money(ok('17'));
    const keys = await listOf(port, r);
    expect(keysOf(keys)).toEqual(['9921004', '9921012']);
    expect(port.builds).toHaveLength(1);
    expect(port.floors).toEqual(['17']);
    expect(sqls).toHaveLength(1);
    expect(sqls[0]).toContain('FROM money_facts_b17');
    expect(sqls[0]).not.toMatch(/money_facts_b(?!17\b)/u);
    // The award leg is the coverage read's own predicate, under this build's floor.
    // The award leg is the analysis's own contract-award scope, dated: what the page counts by year.
    expect(sqls[0]).toContain(`countIf(${await awardRowsWhere('2018-01-01')}`);
    expect(sqls[0]).toContain("(contract_kind = 'ordinary' AND value_kind = 'awarded')");
    expect(sqls[0]).toContain('AND award_day IS NOT NULL)');
    expect(sqls[0]).not.toContain('framework_ceiling');
    // The direct leg reads the years the page reads, from 2019.
    expect(sqls[0]).toMatch(
      /countIf\(procurement_kind = 'direct_acquisition' AND additive\s+AND award_day >= toDate\('2019-01-01'\)\) > 0/u
    );
    expect(sqls[0]).toContain('WHERE buyer_code IS NOT NULL');
  });

  it('serves the floor the totals serve: the core floor for none or a day ClickHouse cannot hold', async () => {
    for (const recorded of [null, '1969-12-31', 'not a day']) {
      const { r, sqls } = reader(ok([]));
      await listOf(money(ok('17'), ok(recorded)), r);
      expect(sqls[0], String(recorded)).toContain(await awardRowsWhere(CA_FLOOR_DAY));
    }
  });

  it('starts no further read once its build is abandoned', async () => {
    const { r, sqls } = reader(ok([{ key: '9921004', counted: '1' }]));
    const abandon = new AbortController();
    const port = money(ok('17'));
    const keys = await listOf(
      {
        activeBuild: async () => {
          const build = await port.activeBuild();
          abandon.abort();
          return build;
        },
        caFloor: port.caFloor,
      },
      r,
      abandon.signal
    );
    expect(keys.isErr()).toBe(true);
    expect(port.floors).toEqual([]);
    expect(sqls).toEqual([]);
  });

  it('fails closed without an active build, and on every failed read', async () => {
    const cases: readonly (readonly [
      string,
      ReturnType<typeof money>,
      Result<never[], ApiError>,
    ])[] = [
      ['no active build', money(ok(null)), ok([])],
      ['the build unreadable', money(err(databaseError('down'))), ok([])],
      ['the floor unreadable', money(ok('17'), err(databaseError('down'))), ok([])],
      ['a malformed build id', money(ok('17 OR 1')), ok([])],
      ['the facts unreadable', money(ok('17')), err(databaseError('down'))],
    ];
    for (const [why, port, answer] of cases) {
      const { r } = reader(answer);
      expect((await listOf(port, r)).isErr(), why).toBe(true);
    }
    const { r, sqls } = reader(ok([]));
    await listOf(money(ok(null)), r);
    expect(sqls).toEqual([]);
  });

  it('reads a build table that is gone as not served', async () => {
    const { r } = reader(err(databaseError('Unknown table (code 60)')));
    const keys = await listOf(money(ok('17')), r);
    expect(keys._unsafeUnwrapErr()).toEqual(
      serviceUnavailable('the active money build is not available; retry later')
    );
  });

  it('shares the award predicate with the coverage read', async () => {
    const { r, sqls } = reader(
      ok([
        {
          total: '1',
          dated: '1',
          counted: '1',
          valued: '1',
          with_cpv: '1',
          with_geo: '1',
          money: '1',
          money_dated: '1',
          money_geo: '1',
        },
      ])
    );
    await makeClickhouseMoneyRepo({ db: {} as Kysely<ProdDatabase>, reader: r }).contractCoverage(
      '17',
      '2018-01-01'
    );
    expect(sqls[0]).toContain(`WHERE ${contractAwardRecordWhere('2018-01-01')}`);
  });
});

describe('procurement sitemap: the buyers counted through the month the page counts', () => {
  const BEFORE_NOVEMBER = "award_day < toDate('2026-11-01')";

  it('reads the page national series and bounds both legs at the earlier cutoff', async () => {
    const { r, sqls } = reader(
      ok([
        { key: '9921004', counted: '1' },
        { key: '9921012', counted: '0' },
        { key: '9921020', counted: '1' },
      ])
    );
    const series = national('2026-11', '2026-10');
    const answer = await listOf(money(ok('17')), r, undefined, series);
    // The page reads both populations from January of the last whole year through December of
    // the year in progress, by month.
    expect(series.scopes).toEqual([
      { grain: 'direct_acquisition', from: '2025-01', to: '2026-12' },
      { grain: 'contract', recordKind: 'contract_award', from: '2025-01', to: '2026-12' },
    ]);
    expect(series.shapes).toEqual(['month recordCount', 'month recordCount']);
    expect(answer._unsafeUnwrap()).toEqual({
      keys: ['9921004', '9921020'],
      facts: { pageCutoff: '2026-10', countedThrough: '2026-10', droppedAfterCutoff: 1 },
    });
    const statement = sqls[0] ?? '';
    // Each leg is bounded once in the counted flag; the list of candidates is not.
    expect(statement.split(BEFORE_NOVEMBER)).toHaveLength(3);
    expect(statement.slice(statement.indexOf('HAVING'))).not.toContain('award_day < toDate');
    expect(statement).toMatch(
      /countIf\(procurement_kind = 'direct_acquisition' AND additive\s+AND award_day >= toDate\('2019-01-01'\)\s+AND award_day < toDate\('2026-11-01'\)\)/u
    );
    // The award leg in the counted flag: the analysis's own scope, dated, then the bound.
    const flag = statement.slice(0, statement.indexOf('AS counted'));
    // Either leg counts the buyer: the two bounded legs are joined by OR.
    expect(flag).toMatch(/AND award_day < toDate\('2026-11-01'\)\) > 0\s+OR countIf\(/u);
    expect(flag).toContain(`countIf(${await awardRowsWhere('2018-01-01')} AND ((contract_kind`);
    expect(flag).toContain(`AND award_day IS NOT NULL AND ${BEFORE_NOVEMBER}) > 0`);
  });

  it('does not take a year for whole because the calendar moved on', async () => {
    const { r, sqls } = reader(ok([]));
    // Awards through May: against 2026's own median its December would pass for a full month.
    const series = national('2026-12', '2026-05');
    const january = Date.UTC(2027, 0, 1, 10);
    const answer = await listOf(money(ok('17')), r, undefined, series, january);
    expect(series.scopes.map(({ from, to }) => [from, to])).toEqual([
      ['2025-01', '2026-12'],
      ['2025-01', '2026-12'],
    ]);
    expect(answer._unsafeUnwrap()).toMatchObject({
      facts: { pageCutoff: '2026-05', countedThrough: '2026-05' },
    });
    expect(sqls[0]).toContain("award_day < toDate('2026-06-01')");
  });

  it('counts none of the year in progress when either cutoff is still in the year before', async () => {
    const { r, sqls } = reader(ok([]));
    const answer = await listOf(money(ok('17')), r, undefined, national('2026-11', '2025-12'));
    expect(answer._unsafeUnwrap()).toEqual({
      keys: [],
      facts: { pageCutoff: '2025-12', countedThrough: '2025-12', droppedAfterCutoff: 0 },
    });
    expect(sqls[0]).toContain("award_day < toDate('2026-01-01')");
  });

  it('counts through the last whole year when no cutoff can be told', async () => {
    const empty = served([]);
    const { r, sqls } = reader(ok([]));
    const answer = await listOf(money(ok('17')), r, undefined, national(empty, empty));
    expect(answer._unsafeUnwrap()).toEqual({
      keys: [],
      facts: { pageCutoff: 'none', countedThrough: '2025-12', droppedAfterCutoff: 0 },
    });
    expect(sqls[0]).toContain("award_day < toDate('2026-01-01')");
  });

  it('lists without the bound when a cutoff cannot be read, and says why', async () => {
    const down: NationalAnswer = err(databaseError('down'));
    const malformed = served([{ bucket: '2025-01', value: '1.5' }]);
    const abstained: NationalAnswer = ok([
      { points: monthsThrough('2026-05'), meta: { answerability: 'abstained' } },
    ]);
    const unanswered: NationalAnswer = ok([]);
    const throwing = {
      ...national(),
      read: (): Promise<NationalAnswer> => Promise.reject(new Error('down')),
    };
    const cases: readonly (readonly [string, ReturnType<typeof national>])[] = [
      ['series-failed', national(down, '2026-10')],
      ['series-failed', national('2026-11', down)],
      ['series-failed', throwing],
      ['series-malformed', national(malformed, '2026-10')],
      ['series-abstained', national(abstained, '2026-10')],
      ['series-unanswered', national('2026-11', unanswered)],
    ];
    for (const [reason, series] of cases) {
      const { r, sqls } = reader(ok([{ key: '9921004', counted: '1' }]));
      const answer = await listOf(money(ok('17')), r, undefined, series);
      // The cutoff is a quality rule: without it the list is today's, never a failed build.
      expect(answer._unsafeUnwrap(), reason).toEqual({
        keys: ['9921004'],
        facts: {
          pageCutoff: 'none',
          countedThrough: null,
          droppedAfterCutoff: 0,
          cutoffUnavailable: reason,
        },
      });
      expect(sqls[0], reason).not.toContain('award_day < toDate');
      expect(sqls[0], reason).toContain('FROM money_facts_b17');
      // Each leg of the counted flag is the candidate leg itself: every candidate is counted.
      const flag = (sqls[0] ?? '').slice(0, (sqls[0] ?? '').indexOf('AS counted'));
      expect(flag.split(' AND 1) > 0'), reason).toHaveLength(3);
    }
  });

  it('reads nothing more once the build is abandoned during the cutoff read', async () => {
    const { r, sqls } = reader(ok([{ key: '9921004', counted: '1' }]));
    const abandon = new AbortController();
    const series = national();
    const answer = await listOf(money(ok('17')), r, abandon.signal, {
      ...series,
      read: (input) => {
        abandon.abort();
        return series.read(input);
      },
    });
    expect(answer.isErr()).toBe(true);
    expect(series.scopes).toHaveLength(1);
    expect(sqls).toEqual([]);
  });

  it('keeps the bound when the series answer and the page itself can tell no cutoff', async () => {
    // Served, with no month in the last whole year: the page counts through its December.
    const { r, sqls } = reader(ok([]));
    const quiet = served([{ bucket: '2026-01', value: '10' }]);
    const answer = await listOf(money(ok('17')), r, undefined, national(quiet, quiet));
    expect(answer._unsafeUnwrap()).toEqual({
      keys: [],
      facts: { pageCutoff: 'none', countedThrough: '2025-12', droppedAfterCutoff: 0 },
    });
    expect(sqls[0]).toContain("award_day < toDate('2026-01-01')");
  });

  it('refuses a row whose counted flag is not 0 or 1, and a buyer given twice', async () => {
    const { r } = reader(ok([{ key: '9921004', counted: 'yes' }]));
    expect((await listOf(money(ok('17')), r)).isErr()).toBe(true);
    const twice = reader(
      ok([
        { key: '9921004', counted: '0' },
        { key: '9921004', counted: '1' },
      ])
    );
    expect((await listOf(money(ok('17')), twice.r)).isErr()).toBe(true);
  });
});
