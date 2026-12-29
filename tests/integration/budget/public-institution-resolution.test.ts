/** A name search sees the directory with masked identities removed, on all three adapters. */
import { buildSchema, graphql, type GraphQLFieldResolver } from 'graphql';
import { err, ok } from 'neverthrow';
import { expect, it } from 'vitest';

import { kernelToolsToAiTools } from '@/modules/agent/shell/tools/kernel-tools.js';
import { makeBudgetResolvers } from '@/modules/budget/shell/graphql/resolvers.js';
import { budgetTypeDefs } from '@/modules/budget/shell/graphql/typedefs.js';
import { makeBudgetMcpTools } from '@/modules/budget/shell/mcp/tools.js';
import { makeBudgetRepo } from '@/modules/budget/shell/repo/budget-repo.js';
import { makeBudgetDiscoveryRepo } from '@/modules/budget/shell/repo/discovery-repo.js';
import {
  baseTypeDefs,
  createContributorRegistry,
  createMcpHttpDispatcher,
  maskPersonName,
  serviceUnavailable,
  withCnpMaskedOutput,
} from '@/modules/shared/index.js';
import { createKernelMcpServer } from '@/modules/shared/shell/mcp/server.js';

import { makeCapturingDb } from '../../fixtures/capturing-db.js';

import type { ToolExecuteFunction } from 'ai';

const row = (cui: string, name: string) => ({ cui, name, entity_type: 'test', is_uat: false });
const hidden = row('870212', 'EXEMPLAR REZERVAT');
const school = row('870201', 'Școala Exemplară Delta');
const second = row('870202', 'Școala Exemplară Sud');

async function resolve(rows: ReturnType<typeof row>[], q: string, offline = false) {
  const db = makeCapturingDb([], { respond: () => rows });
  const repo = makeBudgetRepo(db);
  const discovery = makeBudgetDiscoveryRepo(db, {
    naturalPersonCodes: async () =>
      offline ? err(serviceUnavailable('unavailable')) : ok(new Set([hidden.cui])),
  });
  const args = { dim: 'entity', q, limit: 1 };
  const schema = buildSchema(`${baseTypeDefs}\n${budgetTypeDefs}`);
  const field = schema.getQueryType()?.getFields()['budgetResolve'];
  const query = makeBudgetResolvers({ repo, discovery, registry: createContributorRegistry() })[
    'Query'
  ] as Record<string, GraphQLFieldResolver<unknown, unknown>>;
  const resolveName = query['budgetResolve'];
  if (field === undefined || resolveName === undefined) throw new Error('Missing budgetResolve');
  field.resolve = resolveName;
  const result = await graphql({
    schema,
    source:
      'query($q:String!){budgetResolve(dim:entity,q:$q,limit:1){dim value label hint score ambiguous}}',
    variableValues: { q },
  });
  const name = 'resolve_budget_filter';
  const tools = makeBudgetMcpTools({
    repo,
    discovery,
    clientBaseUrl: 'https://fixture.invalid',
  }).filter((t) => t.name === name);
  const dispatcher = createMcpHttpDispatcher(() => createKernelMcpServer(tools));
  try {
    const call = (await dispatcher.dispatch({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    })) as {
      result: { structuredContent: { ok: boolean; items?: unknown }; content: { text: string }[] };
    };
    const out = call.result.structuredContent;
    expect(call.result.content[0]?.text).toEqual(JSON.stringify(out));
    const agent = kernelToolsToAiTools(tools, (tool, input) =>
      withCnpMaskedOutput(tool).handler(input)
    );
    const execute = agent[name]?.execute as
      ToolExecuteFunction<Record<string, unknown>, unknown, undefined> | undefined;
    if (execute === undefined) throw new Error('Missing resolve_budget_filter');
    const internal: unknown = await execute(args, {
      toolCallId: 'resolve',
      messages: [],
      context: undefined,
    });
    expect(internal).toEqual(out);
    if (offline) {
      expect(result.errors?.[0]?.extensions['code']).toBe('SERVICE_UNAVAILABLE');
      expect(out).toMatchObject({ ok: false, errorCode: 'SERVICE_UNAVAILABLE' });
    } else {
      expect(result.errors).toBeUndefined();
      expect(out.ok).toBe(true);
      expect(result.data?.['budgetResolve']).toEqual(out.items);
    }
    expect(JSON.stringify([result, call, internal])).not.toContain(hidden.name);
    return out;
  } finally {
    await dispatcher.close();
  }
}

it('does not count masked institutions toward rank, ambiguity or public matches', async () => {
  expect(await resolve([hidden], hidden.name)).toEqual(await resolve([], hidden.name));
  expect(await resolve([hidden, school], 'Exemplar')).toMatchObject({
    items: [{ value: school.cui, ambiguous: false }],
  });
  expect(await resolve([hidden, school, second], 'Exemplar')).toMatchObject({
    items: [{ value: school.cui, ambiguous: true }],
  });
  expect(await resolve([hidden], 'CUI: RO 870212')).toMatchObject({
    items: [{ value: hidden.cui, label: maskPersonName(hidden.name) }],
  });
});
it('gives the same error on hidden and absent names when the registry is unavailable', async () => {
  expect(await resolve([hidden], hidden.name, true)).toEqual(await resolve([], hidden.name, true));
});
