/**
 * PNRR — the title of a contract from the database's row to every surface that serves it: the real
 * module over a scripted driver (answers by statement, executes nothing). Names and codes are
 * invented.
 */
import { makeExecutableSchema } from '@graphql-tools/schema';
import createFastify, { type FastifyInstance } from 'fastify';
import { graphql } from 'graphql';
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely';
import { ok } from 'neverthrow';
import { afterEach, describe, expect, it } from 'vitest';

import { PNRR_DASHBOARD_OBSERVATION_FIELDS } from '@/modules/pnrr/core/types.js';
import { makePnrrModule } from '@/modules/pnrr/index.js';
import { createContributorRegistry } from '@/modules/shared/core/usecases/registry.js';
import { baseTypeDefs, mergeGraphqlSlices, type ProdDatabase } from '@/modules/shared/index.js';

import { projectOfOneRow } from '../../fixtures/pnrr-project-rows.js';

const TITLE = 'Panouri la locuinta din Exemplu';
const PERSON_CODE = '9921001';
const COMPANY_CODE = '9921004';

interface Contract {
  readonly beneficiary_cui: string | null;
  readonly beneficiary_name: string | null;
  readonly beneficiary_type?: string | null;
  readonly contract_title: string | null;
}

const project = (contract: Contract) => ({
  project_key_v1: 'p1',
  project_key_version: 'project_key_v1',
  observation_id: 'obs-1',
  snapshot_id: 'snapshot-1',
  snapshot_date: '2026-10-15',
  endpoint_name: 'progres_tehnic_proiecte',
  source_url: 'https://example.ro/pnrr',
  source_system: 'mipe',
  retrieved_at: '2026-10-15 06:00:00+00',
  linked_commitment_key: 'c1',
  county_name: 'BUZAU',
  total_value: '100.00',
  beneficiary_type: null,
  ...contract,
});
const commitment = ({ beneficiary_type: _type, ...contract }: Contract) => ({
  commitment_key: 'c1',
  status: 'activ',
  total_value: '100.00',
  county_name: 'BUZAU',
  progress_count: '0',
  latest_progress: null,
  retrieved_at: '2026-10-15 06:00:00+00',
  ...contract,
});
/** The snapshot's cells in the order of its fields, as the statement gives them. */
const cells = (contract: Contract): readonly (string | null)[] => {
  const values: Record<string, string | null> = {
    projectKey: 'p1',
    sourceObservationId: 'obs-1',
    snapshotId: 'snapshot-1',
    snapshotDate: '2026-10-15',
    sourceUrl: 'https://example.ro/pnrr',
    totalValueRon: '100.00',
    contractTitle: contract.contract_title,
    beneficiaryName: contract.beneficiary_name,
    beneficiaryCui: contract.beneficiary_cui,
    beneficiaryType: contract.beneficiary_type ?? null,
  };
  return PNRR_DASHBOARD_OBSERVATION_FIELDS.map((field) => values[field] ?? null);
};

const lane = (name: string, state: string, epoch: string, rows: string) => ({
  release_id: 'pnrr-release-v1:pnrr-v2-20261115T090000Z-0a1b2c3d4e5f',
  source_run_id: 'run-1',
  release_kind: 'operational_snapshot',
  source_snapshot_at: '2026-10-15 00:00:00+00',
  activated_at: '2026-11-15 10:00:00+00',
  warnings: [],
  serving_views_present: true,
  lane: name,
  capability_state: state,
  as_of: '2026-10-15 00:00:00+00',
  suspended: false,
  lane_warnings: [],
  lane_epoch: epoch,
  row_count: rows,
});
const LANES = [
  lane('mipe_indicators', 'served', 'mipe:1', '1'),
  lane('mipe_projects', 'served', 'mipe:1', '1'),
  lane('ords_payments_capture', 'abstained', 'ords-payment-snapshot:1', '0'),
];

/** The module over a database that holds this one contract, with or without a scoped release. */
const moduleOver = (contract: Contract, scoped: boolean, statements: string[] = []) => {
  const rowsFor = (query: string): readonly unknown[] => {
    const text = query.replace(/\s+/gu, ' ');
    statements.push(text);
    if (text.includes("to_regclass('etl.pnrr_releases')")) return [{ available: scoped }];
    if (text.includes('serving_views_present')) return LANES;
    if (text.includes('select release_id from etl.pnrr_releases')) return [LANES[0]];
    if (text.includes('project_membership_generations_v1')) return [{ present: true }];
    if (text.includes("to_regclass('pnrr.api_projects_v1')")) return [{ available: true }];
    if (text.includes('etl.pnrr_projection_v2_runs'))
      return [
        {
          run_id: 'run-1',
          status: 'succeeded',
          source_snapshot_at: '2026-10-15 00:00:00+00',
          finished_at: '2026-10-15 01:00:00+00',
        },
      ];
    if (text.includes('etl.')) return [];
    if (text.trimStart().startsWith('with "page"')) return [projectOfOneRow(project(contract))];
    if (text.includes('is_current_observation')) return [{ observations: [cells(contract)] }];
    if (/from "?pnrr"?\."?api_commitments/u.test(text)) return [commitment(contract)];
    if (text.includes('indicator_row_count')) return [{ indicator_row_count: '1' }];
    return [project(contract)];
  };
  class ScriptedDriver extends DummyDriver {
    override acquireConnection() {
      return Promise.resolve({
        executeQuery: (query: CompiledQuery) =>
          Promise.resolve({ rows: [...rowsFor(query.sql)] as never[] }),
        streamQuery: () => {
          throw new Error('unused');
        },
      });
    }
  }
  const db = new Kysely<ProdDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new ScriptedDriver(),
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return makePnrrModule({
    db,
    registry: createContributorRegistry(),
    naturalPersonForms: { naturalPersonCodes: async () => ok(new Set([PERSON_CODE])) },
  });
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** Every row with a title that the surfaces give for the contract, by where it stands. */
const servedRows = async (contract: Contract): Promise<ReadonlyMap<string, unknown>> => {
  const out = new Map<string, unknown>();
  for (const scoped of [false, true]) {
    const module = moduleOver(contract, scoped);
    const state = scoped ? 'scoped' : 'older';
    const schema = makeExecutableSchema({
      typeDefs: mergeGraphqlSlices(baseTypeDefs, [module.graphqlSlice]).typeDefs,
      resolvers: module.graphqlResolvers as never,
      resolverValidationOptions: { requireResolversToMatchSchema: 'ignore' },
    });
    const ROW = '{ beneficiaryName contractTitle contractTitleWithheld }';
    const answer = await graphql({
      schema,
      source: `{
        projects: pnrrProjects { edges { node ${ROW} } }
        project: pnrrProject(key: "p1") ${ROW}
        history: pnrrProjectHistory(key: "p1") ${ROW}
      }`,
    });
    expect(answer.errors?.map(String)).toBeUndefined();
    const data = answer.data as unknown as {
      projects: { edges: { node: unknown }[] };
      project: unknown;
      history: unknown[];
    };
    out.set(`${state} graphql list`, data.projects.edges[0]?.node);
    out.set(`${state} graphql one`, data.project);
    out.set(`${state} graphql history`, data.history[0]);
    if (!scoped) {
      const orders = await graphql({
        schema,
        source: `{
          list: pnrrCommitments(filter: { beneficiaryCui: { eq: "${COMPANY_CODE}" } }) { edges { node ${ROW} } }
          one: pnrrCommitment(key: "c1") ${ROW}
        }`,
      });
      expect(orders.errors?.map(String)).toBeUndefined();
      const rows = orders.data as unknown as {
        list: { edges: { node: unknown }[] };
        one: unknown;
      };
      out.set('commitment list', rows.list.edges[0]?.node);
      out.set('commitment', rows.one);
    }
    const app = createFastify({ logger: false });
    apps.push(app);
    await app.register(module.restPlugin, { prefix: '/pnrr' });
    const get = async (path: string): Promise<{ data: unknown }> => {
      const response = await app.inject({ method: 'GET', url: `/pnrr${path}` });
      expect([path, response.statusCode]).toEqual([path, 200]);
      return response.json();
    };
    out.set(`${state} rest list`, ((await get('/projects')).data as { items: unknown[] }).items[0]);
    out.set(`${state} rest one`, (await get('/projects/p1')).data);
    out.set(`${state} rest history`, ((await get('/projects/p1/history')).data as unknown[])[0]);
    if (scoped) {
      const { observations } = (await get('/dashboard-snapshot')).data as {
        observations: unknown[];
      };
      out.set('snapshot', observations[0]);
    }
    for (const [name, args] of [
      ['list_pnrr_projects', {}],
      ['get_pnrr_project', { key: 'p1' }],
      ['get_pnrr_project_history', { key: 'p1' }],
    ] as const) {
      const result = await module.mcpTools.find((tool) => tool.name === name)?.handler(args);
      expect([name, result?.ok]).toEqual([name, true]);
      out.set(`${state} ${name}`, result?.items?.[0] ?? result?.item);
    }
  }
  return out;
};

describe('the title of a contract, from the row of the database to every surface', () => {
  it.each([
    ['no code', { beneficiary_cui: null, beneficiary_name: 'Testescu Fictiv' }],
    [
      'a code of thirteen digits',
      { beneficiary_cui: '0000000000000', beneficiary_name: 'Testescu Fictiv' },
    ],
    ['a malformed code', { beneficiary_cui: 'RO-1', beneficiary_name: 'Testescu Fictiv' }],
    [
      'a body on the next line',
      { beneficiary_cui: null, beneficiary_name: 'Testescu Fictiv\nAsociatia Exemplu' },
    ],
    [
      'a body on the line before',
      { beneficiary_cui: null, beneficiary_name: 'Asociatia Exemplu\nTestescu Fictiv' },
    ],
  ])('is withheld for a person with %s', async (_name, who) => {
    const rows = await servedRows({ ...who, contract_title: TITLE });
    expect(rows.size).toBe(21);
    for (const [where, row] of rows) {
      expect([where, row]).toEqual([
        where,
        expect.objectContaining({ contractTitle: null, contractTitleWithheld: 'privacy' }),
      ]);
      expect(JSON.stringify(row), where).not.toMatch(/locuinta|testescu/iu);
    }
  });

  it.each([
    [
      'an organization without a code',
      { beneficiary_cui: null, beneficiary_name: 'Comuna Exemplu' },
    ],
    [
      'an organization with a code too long for one',
      { beneficiary_cui: '0000000000000', beneficiary_name: 'Comuna Exemplu' },
    ],
    ['a company', { beneficiary_cui: COMPANY_CODE, beneficiary_name: 'ALFA TEST SRL' }],
    ['a sole trader', { beneficiary_cui: PERSON_CODE, beneficiary_name: 'TESTESCU FICTIV PFA' }],
  ])('is served for %s', async (_name, who) => {
    for (const [where, row] of await servedRows({ ...who, contract_title: TITLE }))
      expect([where, row]).toEqual([
        where,
        expect.objectContaining({ contractTitle: TITLE, contractTitleWithheld: null }),
      ]);
  });

  it.each([null, '', '  '])('is no withheld title when the source has none: %j', async (title) => {
    const who = { beneficiary_cui: null, beneficiary_name: 'Testescu Fictiv' };
    for (const [where, row] of await servedRows({ ...who, contract_title: title }))
      expect([where, row]).toEqual([
        where,
        expect.objectContaining({ contractTitle: title, contractTitleWithheld: null }),
      ]);
  });

  it('is withheld for an organization without a code when it goes on to name a person', async () => {
    const who = { beneficiary_cui: null, beneficiary_name: 'Comuna Exemplu' };
    const title = 'Panouri pentru persoana fizica Testescu Fictiv';
    for (const [where, row] of await servedRows({ ...who, contract_title: title })) {
      expect([where, row]).toEqual([
        where,
        expect.objectContaining({ contractTitle: null, contractTitleWithheld: 'privacy' }),
      ]);
      expect(JSON.stringify(row), where).not.toMatch(/testescu/iu);
    }
  });

  it('is withheld for a commitment without a name whose code is a person’s', async () => {
    const who = { beneficiary_cui: '0000000000000', beneficiary_name: null };
    const rows = await servedRows({ ...who, contract_title: TITLE });
    for (const where of ['commitment list', 'commitment'])
      expect([where, rows.get(where)]).toEqual([
        where,
        { beneficiaryName: null, contractTitle: null, contractTitleWithheld: 'privacy' },
      ]);
  });

  it('reads the name that says whose title a commitment has', async () => {
    const statements: string[] = [];
    const { repo } = moduleOver(
      { beneficiary_cui: null, beneficiary_name: 'Testescu Fictiv', contract_title: TITLE },
      false,
      statements
    );
    await repo.listCommitments({ beneficiaryCui: { eq: COMPANY_CODE } }, { first: 1 });
    await repo.getCommitment('c1');
    const reads = statements.filter((one) => /from "?pnrr"?\."?api_commitments/u.test(one));
    expect(reads).toHaveLength(2);
    for (const one of reads) expect(one).toMatch(/"?c"?\."?beneficiary_name"?,/u);
  });

  it('is withheld without a name too, when the type of the row says a person', async () => {
    const who = {
      beneficiary_cui: null,
      beneficiary_name: null,
      beneficiary_type: 'Persoană fizică',
    };
    for (const [where, row] of await servedRows({ ...who, contract_title: TITLE })) {
      // A commitment has no type.
      const withheld = where.startsWith('commitment')
        ? { contractTitle: TITLE, contractTitleWithheld: null }
        : { contractTitle: null, contractTitleWithheld: 'privacy' };
      expect([where, row]).toEqual([where, expect.objectContaining(withheld)]);
    }
  });
});
