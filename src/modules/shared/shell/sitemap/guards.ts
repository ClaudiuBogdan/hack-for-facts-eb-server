/**
 * Shared Kernel — the guards of the sitemap key lists over organization codes (privacy review and
 * personal-data's rulings, 1 Dec 2026):
 *  - the directory rule: when a code has any `core.organizations` row, every one of its rows must
 *    be `public` (a restricted or personal_moderate row excludes it, even for a public body);
 *    with no row, only a public-body type lets membership in `core.public_entities` stand in;
 *    any other code without a row is left out (fail-closed). `privacy_class` is never the test of
 *    a public body.
 *  - G2: the name mask's own natural-person-form function (`NaturalPersonFormRepo`), called, never
 *    re-derived. Any code it gives is left out; its error is the build's.
 *
 * Both read in batches of at most 1,000 codes, one statement each, and stop between batches once
 * the build's deadline has passed. Nothing of a code is logged here.
 */

import { sql, type Kysely } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import { serviceUnavailable, type ApiError } from '../../core/errors.js';

import type { SitemapGuards } from './snapshot-store.js';
import type { NaturalPersonFormRepo } from '../../core/ports.js';
import type { SitemapTypeSpec } from '../../core/sitemap.js';
import type { ProdDatabase } from '../db/types.js';

/** The most codes one statement of a guard asks about. */
export const SITEMAP_GUARD_BATCH = 1_000;

const DEADLINE_MESSAGE = 'the sitemap build passed its deadline';
const DIRECTORY_MESSAGE = 'the directory rule of the sitemap list could not be read';

interface DirectoryRow {
  readonly cui: unknown;
  readonly has_row: unknown;
  readonly all_public: unknown;
  readonly public_entity: unknown;
}

/** The codes in batches, each code once (a batch's answer must name each of its codes once). */
const batches = (codes: readonly string[]): string[][] => {
  const unique = [...new Set(codes)];
  const out: string[][] = [];
  for (let i = 0; i < unique.length; i += SITEMAP_GUARD_BATCH) {
    out.push(unique.slice(i, i + SITEMAP_GUARD_BATCH));
  }
  return out;
};

export const makeSitemapGuards = (
  db: Kysely<ProdDatabase>,
  naturalPersonForms: NaturalPersonFormRepo
): SitemapGuards => ({
  async directoryAllowed(
    spec: SitemapTypeSpec,
    codes: readonly string[],
    live: () => boolean
  ): Promise<Result<ReadonlySet<string>, ApiError>> {
    const allowed = new Set<string>();
    for (const batch of batches(codes)) {
      if (!live()) return err(serviceUnavailable(DEADLINE_MESSAGE));
      const standsIn = spec.publicEntityStandsIn
        ? sql<boolean>`exists (select 1 from core.public_entities pe where pe.cui = k.cui)`
        : sql<boolean>`false`;
      let rows: readonly DirectoryRow[];
      try {
        rows = (
          await sql<DirectoryRow>`
            select k.cui,
                   exists (select 1 from core.organizations o where o.cui = k.cui) as has_row,
                   not exists (select 1 from core.organizations o
                                where o.cui = k.cui
                                  and o.privacy_class is distinct from 'public') as all_public,
                   ${standsIn} as public_entity
              from unnest(${batch}::text[]) as k(cui)`.execute(db)
        ).rows;
      } catch {
        return err(serviceUnavailable(DIRECTORY_MESSAGE));
      }
      if (rows.length !== batch.length) return err(serviceUnavailable(DIRECTORY_MESSAGE));
      const asked = new Set(batch);
      const answered = new Set<string>();
      for (const row of rows) {
        if (
          typeof row.cui !== 'string' ||
          !asked.has(row.cui) ||
          answered.has(row.cui) ||
          typeof row.has_row !== 'boolean' ||
          typeof row.all_public !== 'boolean' ||
          typeof row.public_entity !== 'boolean'
        ) {
          return err(serviceUnavailable(DIRECTORY_MESSAGE));
        }
        answered.add(row.cui);
        // A row, when there is one, decides; only a public-body type lets the list stand in.
        if (row.has_row ? row.all_public : row.public_entity) allowed.add(row.cui);
      }
    }
    return ok(allowed);
  },

  async personCodes(
    codes: readonly string[],
    live: () => boolean
  ): Promise<Result<ReadonlySet<string>, ApiError>> {
    const persons = new Set<string>();
    for (const batch of batches(codes)) {
      if (!live()) return err(serviceUnavailable(DEADLINE_MESSAGE));
      const found = await naturalPersonForms.naturalPersonCodes(batch);
      if (found.isErr()) return err(found.error);
      for (const code of found.value) persons.add(code);
    }
    return ok(persons);
  },
});
