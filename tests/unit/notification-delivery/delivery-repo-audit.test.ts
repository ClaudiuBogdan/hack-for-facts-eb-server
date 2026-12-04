import { createHash } from 'node:crypto';

import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely';
import pino from 'pino';
import { expect, it } from 'vitest';

import { makeDeliveryRepo } from '@/modules/notification-delivery/shell/repo/delivery-repo.js';

import type { UserDatabase } from '@/infra/database/user/types.js';

class RecordingDriver extends DummyDriver {
  readonly queries: CompiledQuery[] = [];
  markerExists = false;

  override async acquireConnection() {
    const connection = await super.acquireConnection();
    return {
      ...connection,
      executeQuery: async <T>(query: CompiledQuery) => {
        this.queries.push(query);
        return { rows: this.markerExists ? ([{}] as T[]) : [] };
      },
    };
  }
}

it('checks deletion markers using only the audit column granted to the runtime', async () => {
  const driver = new RecordingDriver();
  const db = new Kysely<UserDatabase>({
    dialect: {
      createDriver: () => driver,
      createAdapter: () => new PostgresAdapter(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
    },
  });
  const repository = makeDeliveryRepo({ db, logger: pino({ level: 'silent' }) });
  const userId = 'user_signup_fixture';
  const userIdHash = createHash('sha256').update(userId).digest('hex');

  try {
    expect((await repository.isUserAnonymizationStarted?.(userId))?._unsafeUnwrap()).toBe(false);
    expect(driver.queries[0]).toMatchObject({
      sql: 'select "user_id_hash" from "userdataanonymizationaudit" where "user_id_hash" = $1',
      parameters: [userIdHash],
    });

    driver.markerExists = true;
    expect((await repository.isUserAnonymizationStarted?.(userId))?._unsafeUnwrap()).toBe(true);
    expect(
      (await repository.isUserAnonymizationStarted?.(`deleted-user:${userIdHash}`))?._unsafeUnwrap()
    ).toBe(true);
    expect(driver.queries).toHaveLength(2);
  } finally {
    await db.destroy();
  }
});
