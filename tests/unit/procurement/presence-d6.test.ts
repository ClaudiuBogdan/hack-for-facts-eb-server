/**
 * Site-wide D6 on entity-360's procurement presence: a code that is not public
 * has no direct-acquisition supplier leg (a count alone confirms a person's
 * purchases); its buyer legs and the public company's legs are unchanged.
 */
import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makeProcurementPresenceRepo } from '@/modules/procurement/shell/repo/presence-repo.js';
import { serviceUnavailable, type SupplierDisclosurePort } from '@/modules/shared/index.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

const disclosure: SupplierDisclosurePort = {
  enforced: true,
  privacyAsOf: () => Promise.resolve(ok(null)),
  publicSupplierCodes: () => Promise.resolve(ok(new Set(['14399840']))),
};

const run = async (cui: string, port?: SupplierDisclosurePort) => {
  const captured: CapturedQuery[] = [];
  const db = makeCapturingDb(captured, {
    respond: () => [
      {
        authority_procedures: '0',
        authority_contracts: '0',
        authority_direct_acquisitions: '0',
        supplier_contracts: '0',
        supplier_direct_acquisitions: '1',
      },
    ],
  });
  await makeProcurementPresenceRepo(db, port).presenceCounts(cui);
  return captured.map((q) => q.sql).join('\n');
};

describe('procurement presence under D6', () => {
  it('drops the DA supplier leg for a withheld code', async () => {
    const sql = await run('30254716', disclosure);
    expect(sql).not.toMatch(/d\.supplier_cui = \$/u);
    expect(sql).toContain('select 1 where false');
  });

  it('PROC-GK3G: a list that cannot be read is an error, never a count of 0', async () => {
    const down = err(serviceUnavailable('the list is down; repeat the request'));
    for (const failsAt of [1, 2]) {
      let reads = 0;
      const captured: CapturedQuery[] = [];
      const db = makeCapturingDb(captured, {
        respond: () => [{ supplier_direct_acquisitions: '1' }],
      });
      const result = await makeProcurementPresenceRepo(db, {
        ...disclosure,
        publicSupplierCodes: () => {
          reads += 1;
          return reads === failsAt ? Promise.resolve(down) : disclosure.publicSupplierCodes();
        },
      }).presenceCounts('14399840');
      expect(result._unsafeUnwrapErr().type).toBe('ServiceUnavailable');
    }
  });

  it('keeps it for a public code and when D6 is off', async () => {
    expect(await run('14399840', disclosure)).toMatch(/d\.supplier_cui = \$/u);
    expect(await run('30254716')).toMatch(/d\.supplier_cui = \$/u);
  });
});
