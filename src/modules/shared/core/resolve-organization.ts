/**
 * Shared Kernel — the organization of a tax code, or the first one a name finds.
 */

import { err, ok, type Result } from 'neverthrow';

import type { ApiError } from './errors.js';
import type { IdentityRepo, OrgResolution } from './ports.js';

export const resolveOrganization = async (
  repo: Pick<IdentityRepo, 'findByCui' | 'findByOrgId' | 'searchByName'>,
  cuiOrName: string
): Promise<Result<OrgResolution | null, ApiError>> => {
  // A pure-digit (after RO strip) input is treated as a CUI; else name search.
  const asCui = /^(?:RO)?([0-9]+)$/iu.exec(cuiOrName.trim())?.[1];
  if (asCui !== undefined) {
    const byCui = await repo.findByCui(asCui);
    return byCui.map((org) => (org === null ? null : { org, confidence: 1 }));
  }
  const byName = await repo.searchByName(cuiOrName, 1);
  if (byName.isErr()) return err(byName.error);
  const top = byName.value[0];
  if (top === undefined) return ok(null);
  const full = await repo.findByOrgId(top.orgId);
  if (full.isErr()) return err(full.error);
  if (full.value === null) return ok(null);
  return ok({ org: full.value, confidence: Math.min(0.9, top.score ?? 0.5) });
};
