/**
 * PROC-GK3G: every reader of the list of public suppliers, while that list cannot be read. An answer
 * that filters by a supplier or lists one is an error to repeat, the same for every code; an answer
 * that concerns no supplier is served, under the key `unavailable`, which no cache may keep.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { analysisStats } from '@/modules/procurement/core/analysis-usecases.js';
import { moneyTotals, type MoneyTotalsPort } from '@/modules/procurement/core/money-totals.js';
import { makeCaMoneyAnalysisSource } from '@/modules/procurement/shell/repo/ca-money-analysis-source.js';
import { withDaAnalysisDisclosure } from '@/modules/procurement/shell/repo/da-analysis-disclosure.js';
import { withDaDisclosure } from '@/modules/procurement/shell/repo/da-disclosure-repo.js';
import { makeProcurementPresenceRepo } from '@/modules/procurement/shell/repo/presence-repo.js';
import {
  serviceUnavailable,
  type ApiError,
  type FlowsRepo,
  type SupplierDisclosurePort,
} from '@/modules/shared/index.js';
import { withSupplierDisclosure } from '@/modules/shared/shell/repo/supplier-disclosure-repo.js';

import { makeCapturingDb } from '../../fixtures/capturing-db.js';
import { fakeAnalysisRepo } from '../procurement/analysis-fakes.js';

import type { CaMoneyPort } from '@/modules/procurement/core/ca-money-analysis.js';
import type { ProcurementRepo } from '@/modules/procurement/core/ports.js';

const DOWN = serviceUnavailable('this part could not be read; repeat the request');
const down: SupplierDisclosurePort = {
  enforced: true,
  publicSupplierCodes: () => Promise.resolve(err(DOWN)),
  privacyAsOf: () => Promise.resolve(err(DOWN)),
};
const clearance = {
  clearedSupplierCodes: (codes: readonly string[]) => Promise.resolve(ok(new Set(codes))),
};
const DA = { grain: 'direct_acquisition' } as const;
const CA = { grain: 'contract' } as const;
const notAsked = (): never => {
  throw new Error('no fact may be read for this answer');
};

const legacyAnalysis = withDaAnalysisDisclosure(fakeAnalysisRepo().repo, down, clearance);
const legacyLists = withDaDisclosure(
  {
    listDirectAcquisitions: notAsked,
    searchDirectAcquisitionsOffset: notAsked,
  } as unknown as ProcurementRepo,
  down
);
const flows = withSupplierDisclosure(
  {
    getFlowSummary: notAsked,
    getTopCounterparties: notAsked,
    getIncomingMoney: notAsked,
  } as unknown as FlowsRepo,
  down
);
const totalsPort = {
  activeBuild: () => Promise.resolve(ok('17')),
  caFloor: () => Promise.resolve(ok(null)),
  labels: () => Promise.resolve(ok([])),
  supplierRef: notAsked,
  aggregate: () => Promise.resolve(ok([])),
} as MoneyTotalsPort;
const totals = (supplierCode: string | null) =>
  moneyTotals(
    totalsPort,
    [{ id: 'a', filters: { procurementKinds: ['contract_award'], supplierCode } }],
    down,
    clearance
  );
const moneyPort = {
  activeBuild: () => Promise.resolve(ok('2')),
  caFloor: () => Promise.resolve(ok(null)),
  supplierRef: notAsked,
  contractRows: () => Promise.resolve(ok([])),
  contractBreakdown: () => Promise.resolve(ok([])),
  contractRecords: () => Promise.resolve(ok({ total: 0, facts: [] })),
  contractCoverage: () =>
    Promise.resolve(
      ok({
        total: '1',
        dated: '1',
        counted: '1',
        valued: '1',
        withCpv: '1',
        withGeo: '1',
        moneyBani: '1',
        moneyDatedBani: '1',
        moneyGeoBani: '1',
      })
    ),
} as CaMoneyPort;
const contracts = async () => {
  // The names view would clear every code: only the list is missing.
  const names = {
    clearedCodesOf: (_build: string, codes: readonly string[]) =>
      Promise.resolve(ok(new Set(codes))),
    clearedNamesOf: () => Promise.resolve(ok(new Map())),
  };
  const source = makeCaMoneyAnalysisSource(moneyPort, down, undefined, names);
  const gen = (await source.generation())._unsafeUnwrap();
  if (gen === null) throw new Error('no build');
  return { source, gen };
};

/** Asked with a supplier's code, or listing suppliers: refused. */
const REFUSED: readonly [string, (code: string) => Promise<Result<unknown, ApiError>>][] = [
  [
    'the scope echo',
    (supplierCui) =>
      analysisStats(
        {
          analysisRepo: fakeAnalysisRepo().repo,
          supplierDisclosure: down,
          supplierClearance: clearance,
        },
        { scope: { ...CA, supplierCui } }
      ),
  ],
  [
    'the older purchase analysis of a supplier',
    async (supplierCui) =>
      legacyAnalysis.statsFor(
        DA,
        { ...DA, supplierCui },
        (await legacyAnalysis.activeGeneration())._unsafeUnwrap()!
      ),
  ],
  [
    'the older purchase analysis by supplier',
    async () =>
      legacyAnalysis.breakdownFor(
        DA,
        DA,
        (await legacyAnalysis.activeGeneration())._unsafeUnwrap()!,
        'supplier',
        5,
        'value'
      ),
  ],
  [
    'the older purchase list',
    (code) =>
      legacyLists.listDirectAcquisitions({ supplierCui: { in: [code] } }, { limit: 5 } as never),
  ],
  [
    'the older purchase search',
    (supplierCui) => legacyLists.searchDirectAcquisitionsOffset({ supplierCui }, {} as never),
  ],
  [
    'the count on a company',
    (code) =>
      makeProcurementPresenceRepo(makeCapturingDb([], { respond: notAsked }), down).presenceCounts(
        code
      ),
  ],
  ['the money of a company', (code) => flows.getIncomingMoney(code, 5)],
  ['the incoming flows of a company', (code) => flows.getFlowSummary(code, 'in')],
  ['the payers of a company', (code) => flows.getTopCounterparties(code, 'in', 5)],
  ['the totals of a supplier', (code) => totals(code)],
  [
    'the contracts of a supplier',
    async (supplierCui) => {
      const { source, gen } = await contracts();
      return source.statsFor(CA, { ...CA, supplierCui }, gen);
    },
  ],
  [
    'the contracts by supplier',
    async () => {
      const { source, gen } = await contracts();
      return source.breakdownFor(CA, CA, { ...gen, namesBuildId: '1' }, 'supplier', 5, 'value');
    },
  ],
  [
    'the list of contracts, with their winners',
    async () => {
      const { source, gen } = await contracts();
      return source.recordsFor(CA, CA, gen, { sort: 'date_desc', offset: 0, limit: 5 });
    },
  ],
];

/** Without a supplier: served, and named as not to be kept. */
const SERVED: readonly [string, () => Promise<string | undefined>][] = [
  ['the totals', async () => (await totals(null))._unsafeUnwrap()[0]?.disclosureKey],
  [
    'the contract figures',
    async () => {
      const { source, gen } = await contracts();
      expect((await source.statsFor(CA, CA, gen)).isOk()).toBe(true);
      expect((await source.breakdownFor(CA, CA, gen, 'authority', 5, 'value')).isOk()).toBe(true);
      return gen.disclosureKey;
    },
  ],
  [
    'the older purchase analysis',
    async () => {
      const gen = (await legacyAnalysis.activeGeneration())._unsafeUnwrap()!;
      expect((await legacyAnalysis.statsFor(DA, DA, gen)).isOk()).toBe(true);
      return gen.disclosureKey;
    },
  ],
];

describe('while the list of public suppliers cannot be read', () => {
  it.each(REFUSED)('%s is refused, alike for every code', async (_name, ask) => {
    for (const code of ['14399840', '30254716', '2000002']) {
      const answer = await ask(code);
      expect(answer._unsafeUnwrapErr()).toEqual(DOWN);
      expect(JSON.stringify(answer)).not.toContain(code);
    }
  });

  it.each(SERVED)('%s without a supplier is served, never to be kept', async (_name, ask) => {
    expect(await ask()).toBe('unavailable');
  });

  it('holds for every reader: a new one is added here', () => {
    const readers = (directory: string): string[] =>
      readdirSync(directory, { recursive: true, encoding: 'utf8' })
        .filter((file) => file.endsWith('.ts'))
        .filter((file) =>
          readFileSync(path.join(directory, file), 'utf8').includes('.publicSupplierCodes(')
        )
        .map((file) => path.basename(file))
        .sort();
    expect(readers('src')).toEqual([
      'analysis-usecases.ts',
      'ca-money-analysis-source.ts',
      'da-analysis-disclosure.ts',
      'da-disclosure-repo.ts',
      'money-totals.ts',
      'presence-repo.ts',
      'sitemap-keys.ts', // the list of company pages: tests/integration/shared/sitemap-lists.pg.test.ts
      'supplier-disclosure-repo.ts',
      'tools.ts', // the assistants' final check: tests/unit/procurement/d6-site-wide.test.ts
    ]);
  });
});
