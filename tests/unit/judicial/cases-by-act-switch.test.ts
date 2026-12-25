/**
 * The case list by legal act is offered only when the server is configured for it
 * (`JUDICIAL_CASES_BY_ACT_ENABLED`, off by default). Off, every act is refused alike on GraphQL
 * and REST, nothing is read, and MCP has no such tool. The acts cited by one case stay served
 * either way.
 */
import { makeExecutableSchema } from '@graphql-tools/schema';
import fastifyLib from 'fastify';
import { graphql } from 'graphql';
import { describe, expect, it } from 'vitest';

import { loggedGraphQLErrors } from '@/infra/graphql/security.js';
import { makeJudicialModule } from '@/modules/judicial/index.js';
import { createContributorRegistry } from '@/modules/shared/index.js';
import { scalarResolvers, scalarTypeDefs } from '@/modules/shared/shell/graphql/scalars.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

const TOOL = 'list_cases_citing_act';
const REFUSAL = 'The list of court cases by legal act is not offered.';
const CITING = `query ($id: BigInt!, $first: Int, $after: String) {
  judicialCasesCitingAct(targetActId: $id, first: $first, after: $after) { edges { node { caseId } } }
}`;

const CITATION_ROW = {
  ref_id: '9',
  case_id: '7',
  institution_code: 'X',
  case_number: '1/2/2020',
  act_type: 'LEGE',
  act_number: '1',
  act_year: 2000,
};

const build = (casesByActEnabled?: boolean) => {
  const captured: CapturedQuery[] = [];
  const module = makeJudicialModule({
    db: makeCapturingDb(captured, {
      respond: (sql) => (sql.includes('as ref_id') ? [CITATION_ROW] : []),
    }),
    registry: createContributorRegistry(),
    legalActLoader: () => undefined,
    ...(casesByActEnabled !== undefined && { casesByActEnabled }),
  });
  const schema = makeExecutableSchema({
    typeDefs:
      `${scalarTypeDefs}\ntype PageInfo { hasNextPage: Boolean! endCursor: String }\n` +
      `type LegalAct { actId: BigInt }\ntype Query { ping: String }\n${module.graphqlSlice.typeDefs}`,
    resolvers: { ...scalarResolvers, ...(module.graphqlResolvers as Record<string, never>) },
  });
  const run = async (source: string, variableValues: Record<string, unknown> = {}) => {
    const { data, errors } = await graphql({ schema, source, variableValues });
    return {
      data: data ?? null,
      errors: errors?.map((e) => ({ message: e.message, code: e.extensions['code'] })),
    };
  };
  const get = async (path: string) => {
    const app = fastifyLib({ logger: false });
    await app.register(module.restPlugin, { prefix: '/api/v1/judicial' });
    try {
      const response = await app.inject({ method: 'GET', url: `/api/v1/judicial${path}` });
      const { requestId, ...body } = response.json<Record<string, unknown>>();
      return { status: response.statusCode, body, requestId };
    } finally {
      await app.close();
    }
  };
  return { module, schema, captured, run, get, tools: module.mcpTools.map((tool) => tool.name) };
};

describe.each([
  ['by default', undefined],
  ['when switched off', false],
])('the case list by act %s', (_when, setting) => {
  it('is refused on GraphQL, the same for every act, and nothing is read', async () => {
    const { run, captured } = build(setting);
    for (const variables of [
      { id: '42' },
      { id: '9223372036854775807' },
      { id: '0' },
      { id: '42', first: 1, after: 'any' },
      { id: '42', first: 0 },
    ]) {
      expect(await run(CITING, variables)).toEqual({
        data: { judicialCasesCitingAct: null },
        errors: [{ message: REFUSAL, code: 'SERVICE_UNAVAILABLE' }],
      });
    }
    expect(captured).toEqual([]);
  });

  it('is refused on REST, the same for every act, and nothing is read', async () => {
    const { get, captured } = build(setting);
    for (const path of ['/acts/42/cases', '/acts/7/cases?first=5', '/acts/not-an-id/cases']) {
      expect(await get(path)).toMatchObject({
        status: 503,
        body: { ok: false, error: 'ServiceUnavailable', message: REFUSAL },
      });
    }
    expect(captured).toEqual([]);
  });

  it('has no MCP tool, and the other sixteen stay', () => {
    const { tools } = build(setting);
    expect(tools).not.toContain(TOOL);
    expect(tools).toHaveLength(16);
  });

  it('leaves the acts cited by one case served, also beside a refused list', async () => {
    const { run, get, captured } = build(setting);
    const references = 'judicialCaseLegalReferences(caseId: "7") { citation }';
    expect(await run(`{ ${references} }`)).toEqual({
      data: { judicialCaseLegalReferences: [] },
      errors: undefined,
    });
    expect(
      await run(`{ ${references} judicialCasesCitingAct(targetActId: "42") { edges { cursor } } }`)
    ).toMatchObject({
      data: { judicialCaseLegalReferences: [], judicialCasesCitingAct: null },
      errors: [{ message: REFUSAL }],
    });
    expect(await get('/cases/7/legal-references')).toMatchObject({ status: 200 });
    expect(captured).toHaveLength(3);
  });

  it('says in the log that the refusal is deliberate, and not in the answer', async () => {
    const { schema } = build(setting);
    const result = await graphql({ schema, source: CITING, variableValues: { id: '42' } });
    expect(loggedGraphQLErrors(result.errors ?? []).map((error) => error.reason)).toEqual([
      'not_enabled',
    ]);
    expect(JSON.stringify(result)).not.toContain('not_enabled');
  });
});

describe('the case list by act when switched on', () => {
  it('is served on GraphQL, REST and MCP', async () => {
    const { run, get, tools, module, captured } = build(true);
    expect(await run(CITING, { id: '42' })).toEqual({
      data: { judicialCasesCitingAct: { edges: [{ node: { caseId: '7' } }] } },
      errors: undefined,
    });
    expect(await get('/acts/42/cases')).toMatchObject({ status: 200 });
    expect(tools).toHaveLength(17);
    const tool = module.mcpTools.find((candidate) => candidate.name === TOOL);
    expect(await tool?.handler({ targetActId: '42' })).toMatchObject({
      ok: true,
      items: [{ caseId: '7' }],
    });
    expect(captured).toHaveLength(3);
  });

  it('keeps its own checks', async () => {
    const { run, captured } = build(true);
    const { errors } = await run(CITING, { id: '42', after: 'any' });
    expect(errors?.[0]?.code).toBe('INVALID_INPUT');
    expect(captured).toEqual([]);
  });
});
