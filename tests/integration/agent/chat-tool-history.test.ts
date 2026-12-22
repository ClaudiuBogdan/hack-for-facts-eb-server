import fastifyLib from 'fastify';
import { ok } from 'neverthrow';
import { expect, it } from 'vitest';

import { makeInMemoryQuotaStore, type ConversationRepo } from '@/modules/agent/index.js';
import { makeAgentRoutes } from '@/modules/agent/shell/rest/routes.js';
import { makeToolRouter } from '@/modules/agent/shell/tools/tool-turn.js';
import { createTestAuthProvider } from '@/modules/auth/index.js';

import type { LanguageModel, UIMessage } from 'ai';

it('continues a chat after a tool call was interrupted, keeping completed results', async () => {
  const { provider, tokens, userIds } = createTestAuthProvider();
  const conversation = {
    id: 'thread',
    userId: userIds.user1,
    title: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const history: UIMessage[] = [
    { role: 'user', id: 'first', parts: [{ type: 'text', text: 'Compare these entities.' }] },
    {
      role: 'assistant',
      id: 'interrupted',
      parts: [
        {
          type: 'tool-search_entities',
          toolCallId: 'completed-call',
          state: 'output-available',
          input: { q: 'Oradea' },
          output: { ok: true, items: ['Oradea'] },
        },
        {
          type: 'tool-search_entities',
          toolCallId: 'unfinished-call',
          state: 'input-available',
          input: { q: 'Sibiu' },
        },
      ],
    },
  ];
  const repo: ConversationRepo = {
    getOwned: async () => ok(conversation),
    getMessages: async () => ok(history),
    appendMessages: async () => ok(undefined),
    create: async () => ok(conversation),
    list: async () => ok([]),
    delete: async () => ok(false),
    setTitle: async () => ok(undefined),
  };
  let providerPrompt = '';
  const model: LanguageModel = {
    specificationVersion: 'v4',
    provider: 'test',
    modelId: 'test',
    supportedUrls: {},
    doGenerate: () => Promise.reject(new Error('Expected streaming only')),
    doStream: async ({ prompt }) => {
      providerPrompt = JSON.stringify(prompt);
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'text-start', id: 'text' });
            controller.enqueue({ type: 'text-delta', id: 'text', delta: 'Continuing the lookup.' });
            controller.enqueue({ type: 'text-end', id: 'text' });
            controller.enqueue({
              type: 'finish',
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
              },
            });
            controller.close();
          },
        }),
      };
    },
  };
  const app = fastifyLib();
  try {
    await app.register(
      makeAgentRoutes({
        repo,
        quota: makeInMemoryQuotaStore(),
        quotaConfig: { unlimitedUserIds: [], dailyTokenBudget: 1_000 },
        modelRouter: { resolve: () => ok(model), configuredProviders: ['test'] },
        toolRouter: makeToolRouter(
          [
            {
              name: 'search_entities',
              description: 'test',
              inputShape: {},
              handler: async () => ({ ok: true, kind: 'test' }),
            },
          ],
          true
        ),
        systemPrompt: 'Use the tools.',
        authProvider: provider,
      }),
      { prefix: '/api/v1/agent' }
    );
    const endpoint = '/api/v1/agent/datasets';
    expect((await app.inject({ method: 'GET', url: endpoint })).statusCode).toBe(401);
    const menu = await app.inject({
      method: 'GET',
      url: endpoint,
      headers: { authorization: `Bearer ${tokens.user1}` },
    });
    expect(menu.json()).toEqual({
      datasets: [{ id: 'identity', ro: 'Entități și fluxuri', en: 'Entities and flows' }],
    });
    expect(menu.headers['cache-control']).toContain('no-store');
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/v1/agent/chat',
      headers: { authorization: `Bearer ${tokens.user1}` },
      payload: {
        id: conversation.id,
        dataset: 'companies',
        messages: [{ role: 'user', id: 'unregistered', parts: [{ type: 'text', text: 'Hi' }] }],
      },
    });
    expect(invalid.statusCode).toBe(400);
    expect(providerPrompt).toBe('');
    const reply = await app.inject({
      method: 'POST',
      url: '/api/v1/agent/chat',
      headers: { authorization: `Bearer ${tokens.user1}` },
      payload: {
        id: conversation.id,
        dataset: 'identity',
        messages: [
          { role: 'user', id: 'next', parts: [{ type: 'text', text: 'Please continue.' }] },
        ],
      },
    });
    expect(reply.statusCode).toBe(200);
    expect(reply.body).toContain('Continuing the lookup.');
    expect(providerPrompt).toContain('completed-call');
    expect(providerPrompt).toContain('Oradea');
    expect(providerPrompt).not.toContain('unfinished-call');
    expect(providerPrompt).toContain('Please continue.');
  } finally {
    await app.close();
  }
});
