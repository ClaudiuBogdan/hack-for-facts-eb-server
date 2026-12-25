/**
 * The kernel's served-identifier rule on the flows repository (PRJ-NY8D) —
 * real-DDL PostgreSQL proof. Not part of the default runs: without its database
 * URL the suite is skipped.
 *
 * Prerequisite: `FLOWS_COUNTERPARTY_TEST_DATABASE_URL` points at a FRESH,
 * DISPOSABLE PostgreSQL database on localhost on which the scrapper's prod
 * migration chain has been applied (through the `procurement_v3` views, so the
 * supplier gate has its tables). The file refuses a URL that is not a plain one
 * of a local database with its port and database name written out (a parameter
 * or the environment could otherwise move the connection), and a database that
 * already holds a money flow or an organization with one of the fixture's
 * codes. Every seeded row stays behind. Never point it at a shared or
 * production database, and give it a database no other suite uses.
 *
 * Seeding: one transaction under `session_replication_role = replica`, for the
 * fixture only; the tables, their CHECK constraints and the repository's SQL
 * are the real ones, read through the application's own client
 * (`createProdDb`). Expected values are hand-written from the fixture.
 *
 * What it proves on the actual DDL, with the supplier gate on and off:
 *  - the counterparty list ranks by sum without a party whose code is longer
 *    than 10 characters, in both directions, also when that party would rank
 *    first, and keeps a 10-character code;
 *  - a canonical name comes from a public organization row only;
 *  - the flow list leaves such a flow out before the page is cut, keeps a flow
 *    with no code on one side, and pages to the end;
 *  - the counterparty network runs, ranks and limits each side by sum, keeps
 *    who paid whom at both depths, names its root from a public row, and
 *    neither shows such a party nor expands it;
 *  - a read asked for such a code is refused.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createProdDb, type ProdDb } from '@/modules/shared/shell/db/pool.js';
import { makeDisclosedReadRepos } from '@/modules/shared/shell/repo/supplier-disclosure-repo.js';

const DATABASE_URL = process.env['FLOWS_COUNTERPARTY_TEST_DATABASE_URL'] ?? '';
const d = DATABASE_URL.length > 0 ? describe : describe.skip;

// ── fixture (hand-written, synthetic) ─────────────────────────────────────────

const ROOT = '9920001';
const A = '9920002';
const B = '9920009';
const C = '9920004';
/** Reached only through LONG: present in an answer only if LONG was expanded. */
const BEHIND_LONG = '9920006';
const E = '9920007';
/** Two payments of 60: ranks above C's one payment of 100 by sum only. */
const F = '9920008';
/** Exactly 10 characters. */
const TEN = '9920000010';
/** Synthetic: 13 digits with month 99. */
const LONG = '9999999999999';
/** Ten digits written with a prefix and a space: 13 characters of text. */
const FORMATTED = 'RO 9920005000';
const LONG_NAME = 'LONG CODE PARTY';
const LONG_ROOT_NAME = 'LONG ROOT NAME';
const RESTRICTED_NAME = 'RESTRICTED CANONICAL B';

// A second root with its own codes: the network's ranking, per-side limit, depth-2
// edges and root name.
const ROOT2 = '9930001';
/** Two payments of 60: the first payee by sum. */
const P1 = '9930002';
/** One payment of 100: the second payee by sum. */
const P2 = '9930003';
/** Three payments of 1: the first payee by count, the last by sum. */
const P3 = '9930004';
/** One payment of 50: the first payer by sum, the last by code. */
const Q1 = '9930006';
/** Two payments of 15: the first payer by count and by code. */
const Q2 = '9930005';
/** Paid by P1: reached at depth 2 only. */
const R1 = '9930009';
/** Pays P1: reached at depth 2 only. */
const R2 = '9930008';
const ROOT2_NAME = 'CANONICAL ROOT TWO';

/** Every seeded flow is of this kind. */
const KIND = 'procurement_contract';

interface SeedFlow {
  readonly ref: string;
  readonly payer: string;
  readonly payee: string | null;
  readonly payeeName: string;
  readonly ron: string;
  readonly date: string;
}

const seedFlow = (
  ref: string,
  payer: string,
  payee: string | null,
  payeeName: string,
  ron: string,
  date: string
): SeedFlow => ({ ref, payer, payee, payeeName, ron, date });

const FLOWS: readonly SeedFlow[] = [
  seedFlow('f1', ROOT, LONG, LONG_NAME, '9000.00', '2024-05-01'),
  seedFlow('f2', ROOT, A, 'PARTE A', '500.00', '2024-04-01'),
  seedFlow('f3', ROOT, A, 'PARTE A', '300.00', '2024-03-01'),
  seedFlow('f4', ROOT, null, 'FARA COD', '200.00', '2024-02-01'),
  seedFlow('f5', ROOT, C, 'PARTE C', '100.00', '2024-01-01'),
  seedFlow('f6', ROOT, FORMATTED, 'PARTE FORMATATA', '8000.00', '2024-06-01'),
  seedFlow('f7', LONG, ROOT, 'RADACINA', '7000.00', '2024-05-02'),
  seedFlow('f8', B, ROOT, 'RADACINA', '50.00', '2024-05-03'),
  seedFlow('f9', LONG, BEHIND_LONG, 'IN SPATE', '1.00', '2024-05-04'),
  seedFlow('f10', A, E, 'PARTE E', '10.00', '2024-05-05'),
  seedFlow('f11', ROOT, F, 'PARTE F', '60.00', '2023-12-02'),
  seedFlow('f12', ROOT, F, 'PARTE F', '60.00', '2023-12-01'),
  seedFlow('f13', ROOT, TEN, 'PARTE ZECE', '5.00', '2023-11-01'),
  seedFlow('g1', ROOT2, P1, 'PARTE P1', '60.00', '2022-06-01'),
  seedFlow('g2', ROOT2, P1, 'PARTE P1', '60.00', '2022-06-02'),
  seedFlow('g3', ROOT2, P2, 'PARTE P2', '100.00', '2022-06-03'),
  seedFlow('g4', ROOT2, P3, 'PARTE P3', '1.00', '2022-06-04'),
  seedFlow('g5', ROOT2, P3, 'PARTE P3', '1.00', '2022-06-05'),
  seedFlow('g6', ROOT2, P3, 'PARTE P3', '1.00', '2022-06-06'),
  seedFlow('g7', Q2, ROOT2, 'RADACINA DOI', '15.00', '2022-06-07'),
  seedFlow('g8', Q2, ROOT2, 'RADACINA DOI', '15.00', '2022-06-08'),
  seedFlow('g9', Q1, ROOT2, 'RADACINA DOI', '50.00', '2022-06-09'),
  seedFlow('g10', P1, R1, 'PARTE R1', '10.00', '2022-06-10'),
  seedFlow('g11', R2, P1, 'PARTE P1', '7.00', '2022-06-11'),
];

/** Every party code of the fixture: none may have an organization row beforehand. */
const FIXTURE_CODES: readonly string[] = [
  ...new Set(
    FLOWS.flatMap((flow) => [flow.payer, flow.payee]).filter(
      (code): code is string => code !== null
    )
  ),
];

/** `core.organizations` rows: code, name, privacy class. */
const ORGANIZATIONS: readonly (readonly [string, string, string])[] = [
  [A, 'CANONICAL A', 'public'],
  [B, RESTRICTED_NAME, 'restricted'],
  [LONG, LONG_ROOT_NAME, 'restricted'],
  [ROOT2, ROOT2_NAME, 'public'],
];

const REFUSAL = {
  type: 'InvalidInput',
  message: 'identifiers longer than 10 digits are not served',
  field: 'cui',
};

let prod: ProdDb | undefined;

const database = (): ProdDb => {
  if (prod === undefined) throw new Error('database not opened');
  return prod;
};

/**
 * Only a plain URL of a local database, with its port and database name written
 * out: nothing is left to a parameter or to the environment. The error carries
 * no part of the URL.
 */
const isPlainLocalUrl = (raw: string): boolean => {
  try {
    const url = new URL(raw);
    return (
      /^postgres(ql)?:$/u.test(url.protocol) &&
      (url.hostname === '127.0.0.1' || url.hostname === 'localhost') &&
      url.port !== '' &&
      /^\/[^/]+$/u.test(url.pathname) &&
      url.search === '' &&
      url.hash === ''
    );
  } catch {
    return false;
  }
};

const assertLocalDatabase = (raw: string): void => {
  if (!isPlainLocalUrl(raw)) {
    throw new Error(
      'FLOWS_COUNTERPARTY_TEST_DATABASE_URL must be a plain localhost URL with a port and a database'
    );
  }
};

d('flows repository: party codes longer than 10 characters (real DDL)', () => {
  beforeAll(async () => {
    assertLocalDatabase(DATABASE_URL);
    prod = createProdDb({ connectionString: DATABASE_URL, max: 4 });
    const client = await database().pool.connect();
    try {
      const existing = await client.query<{ flows: string; organizations: string }>(
        `select (select count(*) from flows.money_flows)::text as flows,
                (select count(*) from core.organizations
                  where cui = any($1::text[]))::text as organizations`,
        [FIXTURE_CODES]
      );
      const counts = existing.rows[0];
      if (counts?.flows !== '0' || counts.organizations !== '0') {
        throw new Error('refusing a database that already holds money flows or the fixture');
      }
      await client.query('begin');
      await client.query('set local session_replication_role = replica');
      for (const flow of FLOWS) {
        await client.query(
          `insert into flows.money_flows
             (flow_type, source_id, source_ref, payer_cui, payer_name, payee_cui, payee_name,
              amount_ron, currency, flow_date, flow_year)
           values ('procurement_contract', 'test', $1, $2, $3, $4, $5, $6::numeric, 'RON',
                   $7::date, extract(year from $7::date)::int)`,
          [
            flow.ref,
            flow.payer,
            flow.payer === LONG ? LONG_NAME : 'PLATITOR',
            flow.payee,
            flow.payeeName,
            flow.ron,
            flow.date,
          ]
        );
      }
      for (const [cui, name, privacyClass] of ORGANIZATIONS) {
        await client.query(
          `insert into core.organizations (cui, name, first_seen_source, kind, privacy_class)
           values ($1, $2, 'test', 'company', $3)`,
          [cui, name, privacyClass]
        );
      }
      // A published purchase release: while there is none, the supplier gate fails the incoming reads.
      await client.query(
        `insert into procurement_v3.da_release
           (data_as_of, rows, dated, counted, accepted, with_cpv, with_geo, money, money_dated,
            money_geo, free_text_rule)
         values (now(), 0, 0, 0, 0, 0, 0, 0, 0, 0, 'fixture')`
      );
      await client.query('commit');
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    await prod?.db.destroy();
  });

  describe.each([
    ['supplier gate on', true],
    ['supplier gate off', false],
  ])('%s', (_label, enforced) => {
    const flows = () => makeDisclosedReadRepos(database().db, enforced).flowsRepo;

    it('the counterparty list ranks by sum without the long codes, which would rank first', async () => {
      const first = await flows().getTopCounterparties(ROOT, 'out', 1);
      expect(first._unsafeUnwrap()).toEqual([
        { cui: A, name: 'CANONICAL A', flowType: KIND, totalAmountRon: '800.00', flowCount: 2 },
      ]);

      const all = await flows().getTopCounterparties(ROOT, 'out', 10);
      expect(all._unsafeUnwrap()).toEqual([
        { cui: A, name: 'CANONICAL A', flowType: KIND, totalAmountRon: '800.00', flowCount: 2 },
        { cui: F, name: 'PARTE F', flowType: KIND, totalAmountRon: '120.00', flowCount: 2 },
        { cui: C, name: 'PARTE C', flowType: KIND, totalAmountRon: '100.00', flowCount: 1 },
        { cui: TEN, name: 'PARTE ZECE', flowType: KIND, totalAmountRon: '5.00', flowCount: 1 },
      ]);
    });

    it('a payer keeps its flows-side name when its organization row is not public', async () => {
      const payers = await flows().getTopCounterparties(ROOT, 'in', 1);
      expect(payers._unsafeUnwrap()).toEqual([
        { cui: B, name: 'PLATITOR', flowType: KIND, totalAmountRon: '50.00', flowCount: 1 },
      ]);
      expect(JSON.stringify(payers)).not.toContain(RESTRICTED_NAME);
    });

    it('the flow list pages to the end without them and keeps the flow with no code', async () => {
      const refs: (string | null)[] = [];
      const pageSizes: number[] = [];
      let cursor: string | undefined;
      let noCode: { payeeCui: string | null; payeeName: string | null } | undefined;
      for (let guard = 0; guard < 10; guard += 1) {
        const page = (
          await flows().listFlows(ROOT, {
            direction: 'out',
            limit: 3,
            ...(cursor !== undefined && { cursor }),
          })
        )._unsafeUnwrap();
        pageSizes.push(page.items.length);
        for (const item of page.items) {
          refs.push(item.sourceRef);
          if (item.sourceRef === 'f4') {
            noCode = { payeeCui: item.payeeCui, payeeName: item.payeeName };
          }
        }
        if (page.next === null) break;
        cursor = page.next;
      }
      expect(refs).toEqual(['f2', 'f3', 'f4', 'f5', 'f11', 'f12', 'f13']);
      expect(pageSizes).toEqual([3, 3, 1]);
      expect(noCode).toEqual({ payeeCui: null, payeeName: 'FARA COD' });

      const incoming = (
        await flows().listFlows(ROOT, { direction: 'in', limit: 10 })
      )._unsafeUnwrap();
      expect(incoming.items.map((item) => item.sourceRef)).toEqual(['f8']);
      expect(incoming.next).toBeNull();
    });

    it('the network neither shows nor expands them', async () => {
      const network = (await flows().getCounterpartyNetwork(ROOT, 2, 50))._unsafeUnwrap();

      expect(network.nodes.map((node) => node.cui).sort()).toEqual(
        [ROOT, A, B, C, E, F, TEN].sort()
      );
      const ends = network.edges.flatMap((edge) => [edge.payerCui, edge.payeeCui]);
      expect(ends).not.toContain(LONG);
      expect(ends).not.toContain(FORMATTED);
      expect(ends).not.toContain(BEHIND_LONG);
      const text = JSON.stringify(network);
      expect(text).not.toContain(LONG);
      expect(text).not.toContain(LONG_NAME);
      expect(text).not.toContain(BEHIND_LONG);
      expect(text).not.toContain(RESTRICTED_NAME);
    });

    it('the network ranks each side by sum and keeps who paid whom', async () => {
      // Depth 1 reads the top `nodeLimit` of each side: of the payees A (800), F (120),
      // C (100) and TEN (5) the first two, and the one payer.
      const network = (await flows().getCounterpartyNetwork(ROOT, 1, 2))._unsafeUnwrap();

      expect(network.nodes.map((node) => node.cui).sort()).toEqual([ROOT, A, F, B].sort());
      expect(network.edges).toHaveLength(3);
      expect(network.edges).toEqual(
        expect.arrayContaining([
          { payerCui: ROOT, payeeCui: A, totalAmount: '800.00', flowCount: 2 },
          { payerCui: ROOT, payeeCui: F, totalAmount: '120.00', flowCount: 2 },
          { payerCui: B, payeeCui: ROOT, totalAmount: '50.00', flowCount: 1 },
        ])
      );
    });

    it('each side of the network is ranked by sum and cut at its own limit', async () => {
      // Payees by sum: P1 120, P2 100, P3 3 (P3 has the most payments). Payers by sum:
      // Q1 50, Q2 30 (Q2 has the most payments).
      const two = (await flows().getCounterpartyNetwork(ROOT2, 1, 2))._unsafeUnwrap();
      expect(two.nodes.map((node) => node.cui).sort()).toEqual([ROOT2, P1, P2, Q1, Q2].sort());
      expect(two.edges).toHaveLength(4);
      expect(two.edges).toEqual(
        expect.arrayContaining([
          { payerCui: ROOT2, payeeCui: P1, totalAmount: '120.00', flowCount: 2 },
          { payerCui: ROOT2, payeeCui: P2, totalAmount: '100.00', flowCount: 1 },
          { payerCui: Q1, payeeCui: ROOT2, totalAmount: '50.00', flowCount: 1 },
          { payerCui: Q2, payeeCui: ROOT2, totalAmount: '30.00', flowCount: 2 },
        ])
      );

      const one = (await flows().getCounterpartyNetwork(ROOT2, 1, 1))._unsafeUnwrap();
      expect(one.nodes.map((node) => node.cui).sort()).toEqual([ROOT2, P1, Q1].sort());
    });

    it('the network keeps who paid whom at depth 2 and names a public root', async () => {
      const network = (await flows().getCounterpartyNetwork(ROOT2, 2, 50))._unsafeUnwrap();

      expect(network.nodes.map((node) => node.cui).sort()).toEqual(
        [ROOT2, P1, P2, P3, Q1, Q2, R1, R2].sort()
      );
      expect(network.nodes.find((node) => node.cui === ROOT2)).toMatchObject({ name: ROOT2_NAME });
      expect(network.edges).toContainEqual({
        payerCui: P1,
        payeeCui: R1,
        totalAmount: '10.00',
        flowCount: 1,
      });
      expect(network.edges).toContainEqual({
        payerCui: R2,
        payeeCui: P1,
        totalAmount: '7.00',
        flowCount: 1,
      });
      const pairs = network.edges.map((edge) => `${edge.payerCui}>${edge.payeeCui}`);
      expect(pairs).not.toContain(`${R1}>${P1}`);
      expect(pairs).not.toContain(`${P1}>${R2}`);
    });

    it('the network root is not named from an organization row that is not public', async () => {
      const network = (await flows().getCounterpartyNetwork(B, 1, 10))._unsafeUnwrap();

      expect(network.nodes[0]).toMatchObject({ cui: B, name: B });
      expect(JSON.stringify(network)).not.toContain(RESTRICTED_NAME);
    });

    it('a read asked for a long code is refused', async () => {
      const answers = [
        await flows().getCounterpartyNetwork(LONG, 2, 50),
        await flows().getTopCounterparties(LONG, 'out', 10),
        await flows().getTopCounterparties(LONG, 'in', 10),
        await flows().listFlows(LONG, { direction: 'out', limit: 10 }),
        await flows().listFlows(LONG, { direction: 'in', limit: 10 }),
        await flows().listFlows(LONG, {
          direction: 'in',
          limit: 10,
          flowType: 'direct_acquisition',
        }),
      ];
      for (const answer of answers) {
        expect(answer.isErr()).toBe(true);
        expect(answer._unsafeUnwrapErr()).toEqual(REFUSAL);
        const text = JSON.stringify(answer);
        expect(text).not.toContain(LONG);
        expect(text).not.toContain(LONG_ROOT_NAME);
        expect(text).not.toContain(BEHIND_LONG);
      }
    });
  });
});
