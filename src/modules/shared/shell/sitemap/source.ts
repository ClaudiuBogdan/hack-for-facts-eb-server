/**
 * Shared Kernel — a source module's sitemap candidates from one read-only query. The query names
 * its key column `key`; the kernel screens and guards whatever it returns, so a source never
 * filters persons itself (G2 is the kernel's, through the name mask's own function).
 *
 * A failed read is a fixed `Database` error: nothing of the query or its rows is carried.
 */

import { err, ok } from 'neverthrow';

import { databaseError } from '../../core/errors.js';

import type { SitemapListSource, SitemapTypeName } from '../../core/sitemap.js';

export const makeSqlSitemapSource = (
  type: SitemapTypeName,
  read: () => Promise<readonly { readonly key: unknown }[]>
): SitemapListSource => ({
  type,
  async listKeys() {
    try {
      const rows = await read();
      return ok(rows.map((row) => row.key));
    } catch {
      return err(databaseError(`the ${type} sitemap candidates could not be read`));
    }
  },
});
