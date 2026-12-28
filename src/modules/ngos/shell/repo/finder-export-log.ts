import { err, ok } from 'neverthrow';

import { assertUserDataOwnerCanWrite } from '@/infra/database/user/owner-write-guard.js';
import { databaseError } from '@/modules/shared/index.js';

import type { NgoFinderExportLog } from '../../core/finder-export.js';
import type { UserDatabase } from '@/infra/database/user/types.js';
import type { Kysely } from 'kysely';

/** Reads nothing back: the API's login may not read this table. */
export const makeNgoFinderExportLog = (db: Kysely<UserDatabase>): NgoFinderExportLog => ({
  async add({ userId, filters, rowCount, dataEdition }) {
    try {
      await db
        .transaction()
        .setIsolationLevel('read committed')
        .execute(async (trx) => {
          // An account that is deleted meanwhile gets no new record.
          await assertUserDataOwnerCanWrite(trx, userId);
          await trx
            .insertInto('ngo_finder_exports')
            .values({
              user_id: userId,
              filters: JSON.stringify(filters),
              row_count: rowCount,
              data_edition: dataEdition,
            })
            .execute();
        });
      return ok(undefined);
    } catch (error) {
      return err(databaseError('NGO finder export record failed', error));
    }
  },
});
