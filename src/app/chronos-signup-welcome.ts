import { CHRONOS_SIGNUP_WELCOME_SOURCE } from '../common/transactional-welcome.js';
import {
  assertUserDataOwnerCanWrite,
  UserDataOwnerDeletedError,
} from '../infra/database/user/owner-write-guard.js';
import {
  ensureTransactionalWelcomeOutbox,
  makeDeliveryRepo,
  type ComposeJobScheduler,
} from '../modules/notification-delivery/index.js';

import type { UserDbClient } from '../infra/database/client.js';
import type { ClerkWebhookEventVerifiedHandler } from '../modules/clerk-webhooks/index.js';
import type { Logger } from 'pino';

export const makeChronosSignupWelcomeHandler = (deps: {
  db: UserDbClient;
  logger: Logger;
  composeJobScheduler: ComposeJobScheduler;
}): ClerkWebhookEventVerifiedHandler => {
  const { db, logger, composeJobScheduler } = deps;
  return async ({ event, svixId }) => {
    const userId = event.data['id'];
    const registeredAt = new Date(event.timestamp);
    if (
      typeof userId !== 'string' ||
      !/^user_[A-Za-z0-9]+$/.test(userId) ||
      !Number.isFinite(registeredAt.getTime())
    ) {
      logger.warn({ svixId }, 'Ignoring malformed Clerk signup event');
      return;
    }
    const runId = `clerk-${svixId}`;
    try {
      const result = await db
        .transaction()
        .setIsolationLevel('read committed')
        .execute(async (transaction) => {
          await assertUserDataOwnerCanWrite(transaction, userId);
          return ensureTransactionalWelcomeOutbox(makeDeliveryRepo({ db: transaction, logger }), {
            runId,
            source: CHRONOS_SIGNUP_WELCOME_SOURCE,
            sourceEventId: svixId,
            userId,
            registeredAt: registeredAt.toISOString(),
          });
        });
      if (result.isErr()) throw new Error('Unable to persist the signup welcome email');
      const outbox = result.value.outbox;
      if (
        outbox.status !== 'pending' ||
        outbox.metadata['source'] !== CHRONOS_SIGNUP_WELCOME_SOURCE
      )
        return;

      const queued = await composeJobScheduler.enqueue({
        runId,
        kind: 'outbox',
        outboxId: outbox.id,
      });
      if (queued.isErr()) throw new Error('Unable to enqueue the signup welcome email');
    } catch (error) {
      if (!(error instanceof UserDataOwnerDeletedError)) throw error;
    }
  };
};
