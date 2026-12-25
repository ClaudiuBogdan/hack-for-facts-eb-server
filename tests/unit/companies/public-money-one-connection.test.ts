/**
 * Company.publicMoney holds at most ONE kernel pool connection at a time.
 *
 * It used to run four statements over the payee's flows at once (summary, per type, per
 * year, top payers), each on its own kernel connection, for seconds on a high-degree
 * payee: while it ran, other kernel reads waited for a connection.
 *
 * The Company composition (the GraphQL `company` root and the MCP snapshot) runs here with
 * only its public-money part, through the kernel's own flows composition (identifier
 * refusal, the D6 supplier gate, the name mask, the flows repository), over a driver that
 * answers every statement after a delay. It hands out a distinct connection per checkout
 * and meters the connections held and the `money_flows` statements in flight. The payee
 * has payers, so the canonical-name and mask lookups run too.
 */
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely';
import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makeCompanyComposition } from '@/modules/companies/core/usecases.js';
import { maskedFlowsRepo } from '@/modules/shared/core/name-masked-repos.js';
import { makeNaturalPersonFormRepo } from '@/modules/shared/shell/repo/natural-person-form-repo.js';
import { makeDisclosedReadRepos } from '@/modules/shared/shell/repo/supplier-disclosure-repo.js';

import { stubRepo } from './repo-fixtures.js';

import type { CompanyProfileData } from '@/modules/companies/core/ports.js';
import type { ProdDatabase } from '@/modules/shared/shell/db/types.js';

const PAYEE = '9920001';
const PAYER = '9920002';
const FLOWS = /flows"?\."?money_flows/u;
const TOTALS = 'group by flow_year, flow_type';
const PAYERS = 'group by payer_cui';
/** The reviewed release's sums per supplier, and its buyers of one supplier. */
const PURCHASES = /da_rollup_(?:authority_)?supplier_month/u;

interface Meter {
  /** Connections checked out right now, and the most at once. */
  held: number;
  maxHeld: number;
  /** money_flows statements: all of them, in flight now, the most at once. */
  flowStatements: string[];
  flowsInFlight: number;
  maxFlowsInFlight: number;
  /** Every statement, for the follow-up lookups. */
  statements: string[];
}

const newMeter = (): Meter => ({
  held: 0,
  maxHeld: 0,
  flowStatements: [],
  flowsInFlight: 0,
  maxFlowsInFlight: 0,
  statements: [],
});

interface Publication {
  readonly asOf: string;
  readonly codes: readonly string[];
}

/**
 * The supplier disclosure's publications, read in order: the first load sees the first,
 * every later load the last (a nightly publish between the gate's two checks).
 */
const respond = (
  text: string,
  publications: readonly Publication[],
  loads: { n: number }
): readonly unknown[] => {
  if (text.includes('to_regclass')) {
    loads.n += 1;
    return [{ release: true, privacy: true }];
  }
  if (text.includes('da_rollup_authority_supplier_month')) {
    return [{ cui: PAYER, total: '12.00', count: '2' }];
  }
  if (text.includes('da_rollup_supplier_month')) {
    return [{ through: '2026-11-30', year: 2025, count: '2', total: '12.00' }];
  }
  if (text.includes('as through')) return [{ through: '2026-11-30' }];
  const publication = publications[Math.min(loads.n - 1, publications.length - 1)];
  if (text.includes('max(data_as_of)')) return [{ as_of: publication?.asOf ?? null }];
  if (text.includes('supplier_disclosure')) {
    return (publication?.codes ?? []).map((code) => ({ code }));
  }
  if (text.includes('onrc_current_publication')) {
    // The forms of the asked codes: no profile, so no natural person to mask.
    return [
      {
        publication_state: 'published',
        edition_id: '1',
        cui: null,
        eligibility_reason: null,
        legal_form: null,
        served: null,
        recorded_forms: null,
        person_code: false,
      },
    ];
  }
  if (FLOWS.test(text) && text.includes(TOTALS)) {
    const at = { flow_year: null, flow_type: null, min_year: null, max_year: null };
    return [
      { ...at, part: 1, count: '3', known: '3', total: null, min_year: 2025, max_year: 2025 },
      { ...at, part: 2, flow_type: 'procurement_contract', count: '3', known: '3', total: '30.00' },
      {
        ...at,
        part: 3,
        flow_year: 2025,
        flow_type: 'procurement_contract',
        count: '3',
        known: null,
        total: '30.00',
      },
    ];
  }
  if (FLOWS.test(text) && text.includes(PAYERS)) {
    return [
      {
        cui: PAYER,
        name: 'COMUNA EXEMPLU',
        flow_type: 'procurement_contract',
        total: '30.00',
        count: '3',
      },
    ];
  }
  return [];
};

/** A driver whose statements answer after `delayMs`, with a fresh connection per checkout. */
const meteredDb = (
  meter: Meter,
  publications: readonly Publication[],
  options: { readonly failPayers?: boolean } = {},
  delayMs = 5
) => {
  const loads = { n: 0 };
  const connection = (): DatabaseConnection => ({
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      meter.statements.push(query.sql);
      const flows = FLOWS.test(query.sql);
      if (flows) {
        meter.flowStatements.push(query.sql);
        meter.flowsInFlight += 1;
        meter.maxFlowsInFlight = Math.max(meter.maxFlowsInFlight, meter.flowsInFlight);
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (flows) meter.flowsInFlight -= 1;
      if (options.failPayers === true && query.sql.includes(PAYERS)) {
        throw new Error('canceling statement due to statement timeout');
      }
      return { rows: respond(query.sql, publications, loads) as R[] };
    },
    streamQuery(): AsyncIterableIterator<QueryResult<never>> {
      throw new Error('streamQuery not supported here');
    },
  });
  const driver: Driver = {
    init: () => Promise.resolve(),
    acquireConnection: () => {
      meter.held += 1;
      meter.maxHeld = Math.max(meter.maxHeld, meter.held);
      return Promise.resolve(connection());
    },
    beginTransaction: () => Promise.resolve(),
    commitTransaction: () => Promise.resolve(),
    rollbackTransaction: () => Promise.resolve(),
    releaseConnection: () => {
      meter.held -= 1;
      return Promise.resolve();
    },
    destroy: () => Promise.resolve(),
  };
  return new Kysely<ProdDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
};

const silent = { warn: () => undefined };

/** The Company composition with only its public-money part, as the GraphQL root runs it. */
const compose = async (db: Kysely<ProdDatabase>, omitTopPayers = false) => {
  const flowsRepo = maskedFlowsRepo(
    makeDisclosedReadRepos(db, true, silent, db).flowsRepo,
    makeNaturalPersonFormRepo(db)
  );
  const repo = stubRepo({
    // The composition reads only the profile's code for its pin; publicMoney reads none of it.
    getProfileData: async () => ok({ cui: PAYEE } as unknown as CompanyProfileData),
  });
  return (
    await makeCompanyComposition({ repo, flowsRepo, meili: null }, PAYEE, {
      publicMoney: true,
      omitTopPayers,
    })
  )._unsafeUnwrap();
};

const PUBLISHED = '2026-12-09T03:00:00.000000Z';
const REPUBLISHED = '2026-12-09T03:30:00.000000Z';
/** The two kinds no read of the flow table returns: unallocated amounts and direct purchases. */
const DA_EXCLUSION = /flow_type"? not in \(\$\d+, \$\d+\)/u;
const purchaseReads = (meter: Meter): number =>
  meter.statements.filter((text) => PURCHASES.test(text)).length;

describe('Company.publicMoney on the kernel pool', () => {
  it('reads only the totals for SSR and preserves the disclosure exclusion', async () => {
    const meter = newMeter();
    const result = await compose(meteredDb(meter, [{ asOf: PUBLISHED, codes: [] }]), true);
    expect(result?.publicMoney?._unsafeUnwrap()?.topPayers).toEqual([]);
    expect(meter.flowStatements).toHaveLength(1);
    expect(meter.flowStatements[0]).toContain(TOTALS);
    expect(meter.flowStatements[0]).toMatch(DA_EXCLUSION);
    expect(purchaseReads(meter)).toBe(0);
    expect(meter.statements.some((text) => text.includes('organizations'))).toBe(false);
  });

  it('reads a public supplier on one connection at a time, with its DA money', async () => {
    const meter = newMeter();
    const composition = await compose(meteredDb(meter, [{ asOf: PUBLISHED, codes: [PAYEE] }]));
    const money = composition?.publicMoney?._unsafeUnwrap();
    expect(money?.flowCount).toBe(5);
    expect(money?.topPayers.map((p) => [p.cui, p.flowType, p.totalRon])).toEqual([
      [PAYER, 'procurement_contract', '30.00'],
      [PAYER, 'direct_acquisition', '12.00'],
    ]);
    expect(composition?.directPurchaseCoverage?._unsafeUnwrap()).toEqual({
      ...{ from: '2018-01-01', through: '2026-11-30', state: 'COVERED' },
    });
    expect(purchaseReads(meter)).toBe(2);
    expect(meter.maxHeld).toBe(1);
    expect(meter.flowStatements).toHaveLength(2);
    expect(meter.maxFlowsInFlight).toBe(1);
    expect(meter.flowStatements.every((text) => DA_EXCLUSION.test(text))).toBe(true);
    // The follow-up lookups ran (names, then the mask's forms), also one at a time.
    expect(meter.statements.some((text) => /core"?\."?organizations/u.test(text))).toBe(true);
    expect(meter.statements.some((text) => text.includes('onrc_current_publication'))).toBe(true);
  });

  it('reads a withheld supplier on one connection at a time, without its DA money', async () => {
    const meter = newMeter();
    const composition = await compose(meteredDb(meter, [{ asOf: PUBLISHED, codes: [] }]));
    expect(composition?.publicMoney?._unsafeUnwrap()?.flowCount).toBe(3);
    expect(composition?.directPurchaseCoverage?._unsafeUnwrap()).toEqual({
      ...{ from: '2018-01-01', through: '2026-11-30', state: 'NONE_SHOWN' },
    });
    expect(purchaseReads(meter)).toBe(0);
    expect(meter.maxHeld).toBe(1);
    expect(meter.flowStatements).toHaveLength(2);
    expect(meter.maxFlowsInFlight).toBe(1);
    expect(meter.flowStatements.every((text) => DA_EXCLUSION.test(text))).toBe(true);
  });

  it('re-reads without DA money, one connection at a time, when a publish withholds it mid-request', async () => {
    const meter = newMeter();
    const composition = await compose(
      meteredDb(meter, [
        { asOf: PUBLISHED, codes: [PAYEE] },
        { asOf: REPUBLISHED, codes: [] },
      ])
    );
    const kinds = composition?.publicMoney?._unsafeUnwrap()?.byFlowType;
    expect(kinds?.map((kind) => kind.flowType)).toEqual(['procurement_contract']);
    expect(composition?.directPurchaseCoverage?._unsafeUnwrap()?.state).toBe('NONE_SHOWN');
    // Read once, while the first publication showed it, and not again.
    expect(purchaseReads(meter)).toBe(2);
    expect(meter.maxHeld).toBe(1);
    expect(meter.maxFlowsInFlight).toBe(1);
    expect(meter.flowStatements).toHaveLength(4);
    expect(meter.flowStatements.every((text) => DA_EXCLUSION.test(text))).toBe(true);
  });

  it('releases the connection and stops when a statement fails, and serves the Company without it', async () => {
    const meter = newMeter();
    const composition = await compose(
      meteredDb(meter, [{ asOf: PUBLISHED, codes: [PAYEE] }], { failPayers: true })
    );
    expect(composition?.profile.cui).toBe(PAYEE);
    expect(composition?.publicMoney?._unsafeUnwrapErr()).toMatchObject({
      type: 'Database',
      message: 'getIncomingMoney failed',
    });
    expect(meter.held).toBe(0);
    expect(meter.maxHeld).toBe(1);
    // The totals, then the failed payers statement; no name lookup and no mask after it.
    expect(meter.flowStatements).toHaveLength(2);
    expect(meter.statements.some((text) => /core"?\.?"?organizations/u.test(text))).toBe(false);
    expect(meter.statements.some((text) => text.includes('onrc_current_publication'))).toBe(false);
  });
});
