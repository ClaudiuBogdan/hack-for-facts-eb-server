import { createHash } from 'node:crypto';

import pinoLogger from 'pino';
import { expect, it } from 'vitest';

import { makeDeliveryRepo } from '@/modules/notification-delivery/shell/repo/delivery-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

import type { UserDatabase } from '@/infra/database/user/types.js';

it('checks deletion markers using only the audit column granted to the runtime', async () => {
  const captured: CapturedQuery[] = [];
  const userId = 'user_signup_fixture';
  const userIdHash = createHash('sha256').update(userId).digest('hex');
  let markerExists = false;
  const db = makeCapturingDb<UserDatabase>(captured, {
    respond: () => (markerExists ? [{ user_id_hash: userIdHash }] : []),
  });
  const repository = makeDeliveryRepo({ db, logger: pinoLogger({ level: 'silent' }) });

  try {
    expect((await repository.isUserAnonymizationStarted?.(userId))?._unsafeUnwrap()).toBe(false);
    expect(captured[0]).toMatchObject({
      sql: 'select "user_id_hash" from "userdataanonymizationaudit" where "user_id_hash" = $1',
      parameters: [userIdHash],
    });

    markerExists = true;
    expect((await repository.isUserAnonymizationStarted?.(userId))?._unsafeUnwrap()).toBe(true);
    expect(
      (await repository.isUserAnonymizationStarted?.(`deleted-user:${userIdHash}`))?._unsafeUnwrap()
    ).toBe(true);
    expect(captured).toHaveLength(2);
  } finally {
    await db.destroy();
  }
});
