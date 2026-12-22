/**
 * `makeAsk` returns `ServiceUnavailable` when the chat model fails. That code
 * passes through the production GraphQL formatter unredacted, so the message
 * must be static: the upstream error (provider host, network detail) never
 * reaches the client.
 */

import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makeAsk, type AskDeps } from '@/modules/shared/core/usecases/ask.js';
import { makeFlowsRepo } from '@/modules/shared/shell/repo/flows-repo.js';

import { makeCapturingDb } from '../../fixtures/capturing-db.js';

import type { Entity360Deps } from '@/modules/shared/core/usecases/entity-360.js';
import type { ApiError, ChatResponse, SyntheticClient } from '@/modules/shared/index.js';

const UPSTREAM_DETAIL = 'connect ECONNREFUSED 10.0.0.1:443 (provider token abc)';

const syntheticClient = (chat: Result<ChatResponse, ApiError>): SyntheticClient => ({
  embed: async () => ok([]),
  chat: async () => chat,
  discoverEmbeddingModel: async () => ok('embed'),
  discoverChatModel: async () => ok('chat'),
  healthCheck: async () => ok(undefined),
});

// No cui is supplied, so the entity-360 fan-out is never reached.
const unusedEntity360Deps = {
  identityRepo: {},
  flowsRepo: {},
  registry: {},
} as unknown as Entity360Deps;

const deps = (chat: Result<ChatResponse, ApiError>): AskDeps => ({
  syntheticClient: syntheticClient(chat),
  entity360Deps: unusedEntity360Deps,
  chatModel: 'test-model',
});

describe('makeAsk', () => {
  it('returns a static ServiceUnavailable message when the chat model fails', async () => {
    const res = await makeAsk(deps(err({ type: 'ServiceUnavailable', message: UPSTREAM_DETAIL })), {
      question: 'What is the budget?',
    });
    expect(res.isErr()).toBe(true);
    const error = (res as { error: ApiError }).error;
    expect(error.type).toBe('ServiceUnavailable');
    expect(error.message).toBe('ask unavailable: the chat model did not answer');
    expect(error.message).not.toContain('ECONNREFUSED');
  });

  it('tells the model that sums of different flow types are never added', async () => {
    const asked: string[] = [];
    const base = deps(ok({ content: 'ok', toolCalls: [], finishReason: 'stop' }));
    await makeAsk(
      {
        ...base,
        syntheticClient: {
          ...base.syntheticClient,
          chat: async (messages) => {
            asked.push(...messages.map((message) => String(message.content)));
            return ok({ content: 'ok', toolCalls: [], finishReason: 'stop' });
          },
        },
      },
      { question: 'How much?' }
    );
    expect(asked[0]).toContain('never add sums of different flow types');
    expect(asked[0]).toContain(
      'knownAmountCount 0 with count above 0 means that no amount is known, not zero'
    );
  });

  it('gives the model each kind of money of an entity and no sum over them', async () => {
    const asked: string[] = [];
    const base = deps(ok({ content: 'ok', toolCalls: [], finishReason: 'stop' }));
    const flowsRepo = makeFlowsRepo(
      makeCapturingDb([], {
        respond: (text) =>
          text.includes('group by')
            ? [
                { flow_type: 'pnrr_payment', count: '2', known_amount_count: '2', total: '305.70' },
                {
                  ...{ flow_type: 'pnrr_commitment', count: '1' },
                  ...{ known_amount_count: '1', total: '512.30' },
                },
              ]
            : [{ count: '3', known_amount_count: '3', min_year: 2023, max_year: 2024 }],
      })
    );
    const entity360Deps = {
      identityRepo: { findByCui: async () => ok(null), territoryForCui: async () => ok(null) },
      flowsRepo,
      registry: { list: () => [] },
    } as unknown as Entity360Deps;
    const answer = await makeAsk(
      {
        ...base,
        entity360Deps,
        syntheticClient: {
          ...base.syntheticClient,
          chat: async (messages) => {
            asked.push(...messages.map((message) => String(message.content)));
            return ok({ content: 'ok', toolCalls: [], finishReason: 'stop' });
          },
        },
      },
      { question: 'How much?', cui: '9920001' }
    );
    expect(answer._unsafeUnwrap().groundedOnCui).toBe('9920001');
    expect(asked[1]).toContain('"totalAmountRon":null');
    for (const sum of ['305.70', '512.30']) expect(asked[1]).toContain(sum);
    expect(asked[1]).not.toContain('818');
  });

  it('returns the grounded answer when the chat model answers', async () => {
    const res = await makeAsk(
      deps(ok({ content: 'The budget is 1 RON.', toolCalls: [], finishReason: 'stop' })),
      { question: 'What is the budget?' }
    );
    expect(res.isOk()).toBe(true);
    expect(
      (res as { value: { answer: string; model: string; groundedOnCui: string | null } }).value
    ).toEqual({ answer: 'The budget is 1 RON.', model: 'test-model', groundedOnCui: null });
  });
});
