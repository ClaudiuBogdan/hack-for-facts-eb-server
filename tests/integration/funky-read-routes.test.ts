import { fastify } from 'fastify';
import { expect, it } from 'vitest';

import { registerFunkyReadRoutes } from '@/app/funky-read-routes.js';

import type { UserDbClient } from '@/infra/database/client.js';
import type { ProdDatabase } from '@/modules/shared/index.js';
import type { Kysely } from 'kysely';

it('mounts campaign reads and gates participant config without enabling admin', async () => {
  const app = fastify();
  // None of these rejected requests should reach a database.
  await registerFunkyReadRoutes(app, {} as UserDbClient, {} as Kysely<ProdDatabase>, undefined);
  try {
    const unsupported = await app.inject('/api/v1/campaigns/unknown/subscription-stats');
    expect(unsupported.statusCode).toBe(404);
    expect(unsupported.json()).toMatchObject({ error: 'CampaignNotFoundError' });

    const participant = await app.inject('/api/v1/campaigns/funky/entities/4305857/config');
    expect(participant.statusCode).toBe(401);
    expect(participant.headers['cache-control']).toBe('private, no-store');

    const admin = await app.inject('/api/v1/admin/campaigns/funky/entities/4305857/config');
    expect(admin.statusCode).toBe(404);
  } finally {
    await app.close();
  }
});
