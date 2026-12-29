import { randomUUID } from 'node:crypto';

import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import pinoLogger from 'pino';
import { describe, expect, it } from 'vitest';

import { makeUserDataAnonymizer } from '@/modules/clerk-webhooks/shell/anonymization/user-data-anonymizer.js';
import { makeNgoFinderExportLog } from '@/modules/ngos/index.js';

import { dockerAvailable } from './setup.js';
import { getTestClients } from '../infra/test-db.js';

import type { UserDatabase } from '@/infra/database/user/types.js';

const deleteAccount = (userId: string) =>
  makeUserDataAnonymizer({
    db: getTestClients().userDb,
    logger: pinoLogger({ level: 'silent' }),
  }).anonymizeDeletedUser({
    userId,
    svixId: `svix-${randomUUID()}`,
    eventType: 'user.deleted',
    eventTimestamp: Date.now(),
  });

describe('records of exported NGO files, when an account is deleted', () => {
  it("lose that user and the filters; other users' records are not touched", async ({ skip }) => {
    if (!dockerAvailable) skip();
    const { userDb } = getTestClients();
    const [userId, otherId] = [`user-a-${randomUUID()}`, `user-b-${randomUUID()}`];
    const at = new Date('2027-01-10T10:11:12Z');
    const record = (owner: string) => ({
      user_id: owner,
      exported_at: at,
      filters: JSON.stringify({ countyCode: { eq: 'CJ' } }),
      row_count: 12,
      data_edition: 'edition-1',
    });
    await userDb
      .insertInto('ngo_finder_exports')
      .values([record(userId), record(userId), record(otherId)])
      .execute();

    const result = (await deleteAccount(userId))._unsafeUnwrap();

    expect(result.ngoFinderExportsUpdated).toBe(2);
    const rows = await userDb
      .selectFrom('ngo_finder_exports')
      .select(['user_id', 'exported_at', 'filters', 'row_count', 'data_edition'])
      .orderBy('user_id')
      .execute();
    const kept = { exported_at: at, row_count: 12, data_edition: 'edition-1' };
    expect(rows).toEqual([
      { ...kept, user_id: otherId, filters: { countyCode: { eq: 'CJ' } } },
      { ...kept, user_id: null, filters: null },
      { ...kept, user_id: null, filters: null },
    ]);
    // Clerk may send the same event again.
    expect((await deleteAccount(userId))._unsafeUnwrap().ngoFinderExportsUpdated).toBe(0);
  });

  it('do not stop the deletion where their table does not exist', async ({ skip }) => {
    if (!dockerAvailable) skip();
    const { userDb } = getTestClients();
    const userId = `user-c-${randomUUID()}`;
    await userDb
      .insertInto('agentconversations')
      .values({ id: randomUUID(), user_id: userId, title: 'a chat' })
      .execute();
    await sql`alter table ngo_finder_exports rename to ngo_finder_exports_away`.execute(userDb);
    try {
      const result = await deleteAccount(userId);
      expect(result._unsafeUnwrap()).toMatchObject({
        ngoFinderExportsUpdated: 0,
        agentConversationsDeleted: 1,
      });
    } finally {
      await sql`alter table ngo_finder_exports_away rename to ngo_finder_exports`.execute(userDb);
    }
  });
});

describe('the record of an exported file', () => {
  const record = (userId: string) => ({
    userId,
    filters: { name: true },
    rowCount: 3,
    dataEdition: 'edition-1',
  });
  const recordsOf = (userId: string) =>
    getTestClients()
      .userDb.selectFrom('ngo_finder_exports')
      .select(['filters', 'row_count', 'data_edition'])
      .where('user_id', '=', userId)
      .execute();

  it("needs no more than the API's rights", async ({ skip }) => {
    if (!dockerAvailable) skip();
    const { userDb } = getTestClients();
    const userId = `user-d-${randomUUID()}`;
    await sql`create role finder_adder`.execute(userDb);
    await sql`grant insert on ngo_finder_exports to finder_adder`.execute(userDb);
    await sql`grant select on userdataanonymizationaudit to finder_adder`.execute(userDb);
    const connectionString = process.env['USER_DATABASE_URL'];
    const pool = new pg.Pool({ connectionString, options: '-c role=finder_adder' });
    const limited = new Kysely<UserDatabase>({ dialect: new PostgresDialect({ pool }) });
    try {
      expect((await makeNgoFinderExportLog(limited).add(record(userId))).isOk()).toBe(true);
    } finally {
      await limited.destroy();
    }
    expect(await recordsOf(userId)).toEqual([
      { filters: { name: true }, row_count: 3, data_edition: 'edition-1' },
    ]);
  });

  it('is not written for an account that is deleted meanwhile', async ({ skip }) => {
    if (!dockerAvailable) skip();
    const userId = `user-e-${randomUUID()}`;
    (await deleteAccount(userId))._unsafeUnwrap();
    const added = await makeNgoFinderExportLog(getTestClients().userDb).add(record(userId));
    expect(added.isErr()).toBe(true);
    expect(await recordsOf(userId)).toEqual([]);
  });
});
