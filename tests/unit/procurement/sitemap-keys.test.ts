/**
 * Procurement — the buyer list of the child sitemaps (owner decision, 1 Dec 2026): the buyers
 * present in the active money build, read from that build only, with the contract-award
 * predicate the coverage read uses (one definition), failing closed without an active build.
 *
 * A scripted ClickHouse reader and money port. Every code below is invented.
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
import { makeProcurementSitemapSources } from '@/modules/procurement/shell/repo/sitemap-keys.js';
import { databaseError, serviceUnavailable, type ApiError } from '@/modules/shared/core/errors.js';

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

const listOf = async (
  port: Pick<CaMoneyPort, 'activeBuild' | 'caFloor'>,
  r: ClickhouseReader,
  signal: AbortSignal = new AbortController().signal
) => {
  const [source] = makeProcurementSitemapSources(port, r);
  if (source === undefined) throw new Error('no source');
  expect(source.type).toBe('procurement-institutions');
  return source.listKeys(signal);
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
    const { r, sqls } = reader(ok([{ key: '9921004' }, { key: '9921012' }]));
    const port = money(ok('17'));
    const keys = await listOf(port, r);
    expect(keys._unsafeUnwrap()).toEqual(['9921004', '9921012']);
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
    const { r, sqls } = reader(ok([{ key: '9921004' }]));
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
