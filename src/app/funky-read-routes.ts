import { registerCallerRateLimit } from './caller-rate-limit.js';
import { addEmbeddedScopeAuth } from './embedded-scope-auth.js';
import { FUNKY_CAMPAIGN_KEY } from '../common/campaign-keys.js';
import { makeCampaignEntityPublicConfigRoutes } from '../modules/campaign-entity-config/index.js';
import {
  makeCampaignSubscriptionStatsReader,
  makeCampaignSubscriptionStatsRoutes,
} from '../modules/campaign-subscription-stats/index.js';
import { makeLearningProgressRepo } from '../modules/learning-progress/index.js';
import { makePublicEntityRepo, readUatReferencesByCui } from '../modules/reference/index.js';

import type { UserDbClient } from '../infra/database/client.js';
import type { AuthProvider } from '../modules/auth/index.js';
import type { ProdDatabase } from '../modules/shared/index.js';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { Logger } from 'pino';

export async function registerFunkyReadRoutes(
  app: FastifyInstance,
  userDb: UserDbClient,
  prodDb: Kysely<ProdDatabase>,
  authProvider: AuthProvider | undefined
): Promise<void> {
  const logger = app.log as Logger;
  const entities = makePublicEntityRepo(prodDb);

  await app.register(async (scope) => {
    await registerCallerRateLimit(scope, { global: false });
    await scope.register(
      makeCampaignSubscriptionStatsRoutes({
        reader: makeCampaignSubscriptionStatsReader({
          userDb,
          logger,
          readUatMetadata: (cuis) => readUatReferencesByCui(prodDb, cuis),
        }),
      })
    );

    await scope.register(async (protectedScope) => {
      protectedScope.addHook('onRequest', async (_request, reply) => {
        reply.header('Cache-Control', 'private, no-store');
      });
      addEmbeddedScopeAuth(protectedScope, authProvider);
      await protectedScope.register(
        makeCampaignEntityPublicConfigRoutes({
          learningProgressRepo: makeLearningProgressRepo({ db: userDb, logger }),
          entityRepo: {
            getById: (cui) => entities.findByCui(cui, false),
            getByIds: (cuis) => entities.cardsForCuis(cuis),
          },
          enabledCampaignKeys: [FUNKY_CAMPAIGN_KEY],
          rateLimit: { max: 300, timeWindow: '1 minute' },
        })
      );
    });
  });
}
