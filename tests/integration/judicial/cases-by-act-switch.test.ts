/**
 * `JUDICIAL_CASES_BY_ACT_ENABLED` through the composed application: the setting as the environment
 * gives it, down to what a caller of GraphQL, REST and MCP gets.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { createApp } from '@/app/build-app.js';

import { buildAllSourcesApp } from '../../fixtures/all-sources-app.js';
import { makeTestConfig } from '../../fixtures/builders.js';
import { makeFakeBudgetDb, makeFakeDatasetRepo } from '../../fixtures/fakes.js';

import type { FastifyInstance } from 'fastify';

const TOOL = 'list_cases_citing_act';
const REFUSAL = 'The list of court cases by legal act is not offered.';
const CITING = '{ judicialCasesCitingAct(targetActId: "42") { edges { cursor } } }';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const start = async (setting: string | undefined): Promise<FastifyInstance> => {
  app = await buildAllSourcesApp(false, undefined, { JUDICIAL_CASES_BY_ACT_ENABLED: setting });
  return app;
};
const mcp = async (server: FastifyInstance, method: string, params: object) =>
  (
    await server.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      headers: { accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method, params },
    })
  ).json<{
    error?: { code: number; message: string };
    result?: {
      isError?: boolean;
      content?: { text?: string }[];
      tools?: { name: string }[];
    };
  }>();
const toolNames = async (server: FastifyInstance): Promise<readonly string[]> =>
  ((await mcp(server, 'tools/list', {})).result?.tools ?? []).map((tool) => tool.name);

describe('the case list by act in the composed application', () => {
  it.each([[undefined], ['false'], ['1'], ['TRUE']])(
    'is off for JUDICIAL_CASES_BY_ACT_ENABLED=%s',
    async (setting) => {
      const server = await start(setting);
      const names = await toolNames(server);
      expect(names).toContain('get_case_legal_references');
      expect(names).not.toContain(TOOL);

      // Called by name, the tool is refused as one that never existed.
      const called = await mcp(server, 'tools/call', {
        name: TOOL,
        arguments: { targetActId: '42' },
      });
      const unknown = await mcp(server, 'tools/call', {
        name: 'no_such_tool',
        arguments: { targetActId: '42' },
      });
      expect(JSON.stringify(called).replaceAll(TOOL, 'no_such_tool')).toBe(JSON.stringify(unknown));
      expect(JSON.stringify(called)).toMatch(/not found/u);

      const graphql = await server.inject({
        method: 'POST',
        url: '/api/v1/graphql',
        payload: { query: CITING },
      });
      expect(graphql.json()).toMatchObject({
        data: { judicialCasesCitingAct: null },
        errors: [{ message: REFUSAL, extensions: { code: 'SERVICE_UNAVAILABLE' } }],
      });
      const rest = await server.inject({ url: '/api/v1/judicial/acts/42/cases' });
      expect(rest.statusCode).toBe(503);
      expect(rest.json()).toMatchObject({ error: 'ServiceUnavailable', message: REFUSAL });
    },
    60_000
  );

  it('is on for JUDICIAL_CASES_BY_ACT_ENABLED=true', async () => {
    const server = await start('true');
    expect(await toolNames(server)).toContain(TOOL);
    // The composed test application has no database: the read is tried, and fails there.
    const rest = await server.inject({ url: '/api/v1/judicial/acts/42/cases' });
    expect(rest.statusCode).toBe(500);
    expect(rest.json()).toMatchObject({ error: 'Database' });
    const graphql = await server.inject({
      method: 'POST',
      url: '/api/v1/graphql',
      payload: { query: CITING },
    });
    expect(graphql.json()).toMatchObject({
      errors: [{ extensions: { code: 'INTERNAL_SERVER_ERROR' } }],
    });
  }, 60_000);

  it.each([
    [undefined, false],
    [true, true],
  ])('reaches the surface that api.js mounts: %s', async (judicialCasesByActEnabled, offered) => {
    app = await createApp({
      fastifyOptions: { logger: false },
      deps: {
        budgetDb: makeFakeBudgetDb(),
        datasetRepo: makeFakeDatasetRepo(),
        config: makeTestConfig(),
        redesignComposition: {
          procurement: {},
          ...(judicialCasesByActEnabled !== undefined && { judicialCasesByActEnabled }),
        },
        redesignKernelConfig: {
          loadHiddenNames: () => Promise.resolve([]),
          prodDatabaseUrl: 'postgres://test:test@127.0.0.1:1/test',
          meiliHost: '',
          meiliApiKey: '',
          opensearchUrl: '',
        },
      },
    });
    expect((await toolNames(app)).includes(TOOL)).toBe(offered);
  });
});
