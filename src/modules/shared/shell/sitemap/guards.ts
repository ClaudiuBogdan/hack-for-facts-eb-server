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
 *  - the name markers (personal-data, 1 Dec, the buyers): a code outside `core.public_entities`
 *    with no profile in the published or a verified registry edition, which G2 cannot see, is left
 *    out when a directory name of it carries a natural person's legal-form marker
 *    (`hasNaturalPersonFormMarker`), or when it has no name to test (fail-closed). A profile
 *    counts only while an edition is published, as the forms read requires. The names are read to
 *    test them only, never kept or logged.
 *  - the page names (owner, 2 Dec, the buyers): a code is kept only when the organization label
 *    names it. The label is the kernel's own use case (`makeOrganizationLabels`, behind
 *    `organizationLabels`) over the identity read the GraphQL resolvers use, so the list reads the
 *    name the buyer page shows: a placeholder (the code itself, also with invisible characters), a
 *    blank name or no row leaves the code out. A change to that read reaches the list with no change here.
 *
 * The directory rule, the name markers and the natural-person forms read in batches of at most
 * 50,000 codes (`SITEMAP_GUARD_BATCH`), one statement each, and the page names in batches of the
 * label read's own bound (250); every guard stops
 * between batches once the build's deadline has passed. Nothing of a code is logged here.
 */

import { sql, type Kysely } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import { serviceUnavailable, type ApiError } from '../../core/errors.js';
import {
  hasNaturalPersonFormMarker,
  isBlankName,
  isOnlyTheCode,
  type SitemapTypeSpec,
} from '../../core/sitemap.js';
import {
  makeOrganizationLabels,
  MAX_ORGANIZATION_LABELS,
} from '../../core/usecases/organization-labels.js';

import type { SitemapGuards } from './snapshot-store.js';
import type { IdentityRepo, NaturalPersonFormRepo } from '../../core/ports.js';
import type { ProdDatabase } from '../db/types.js';

/**
 * The most codes one statement of a guard asks about: 50,000, a whole part. On prod the directory
 * rule and the natural-person forms over 50,000 company codes take about 1.5 to 1.9 s each (root,
 * 3 Dec 2026), so the companies' 1.6M codes need about 32 statements a guard, not 1,600.
 */
export const SITEMAP_GUARD_BATCH = 50_000;

const DEADLINE_MESSAGE = 'the sitemap build passed its deadline';
const DIRECTORY_MESSAGE = 'the directory rule of the sitemap list could not be read';
const MARKER_MESSAGE = 'the names of the sitemap list could not be read';

interface MarkerRow {
  readonly cui: unknown;
  readonly public_entity: unknown;
  readonly has_profile: unknown;
  readonly names: unknown;
}

interface DirectoryRow {
  readonly cui: unknown;
  readonly has_row: unknown;
  readonly all_public: unknown;
  readonly public_entity: unknown;
}

/**
 * The codes in batches, each code once (a batch's answer must name each of its codes once). Made one
 * at a time: a whole list of them at once would keep the thread.
 */
function* batches(codes: readonly string[], size = SITEMAP_GUARD_BATCH): Generator<string[]> {
  const seen = new Set<string>();
  let batch: string[] = [];
  for (const code of codes) {
    if (seen.has(code)) continue;
    seen.add(code);
    batch.push(code);
    if (batch.length < size) continue;
    yield batch;
    batch = [];
  }
  if (batch.length > 0) yield batch;
}

export const makeSitemapGuards = (
  db: Kysely<ProdDatabase>,
  naturalPersonForms: NaturalPersonFormRepo,
  identity: Pick<IdentityRepo, 'findManyByCui'>,
  options: { readonly batch?: number } = {}
): SitemapGuards => {
  const batch = options.batch ?? SITEMAP_GUARD_BATCH;
  return {
    async directoryAllowed(
      spec: SitemapTypeSpec,
      codes: readonly string[],
      live: () => boolean
    ): Promise<Result<ReadonlySet<string>, ApiError>> {
      const allowed = new Set<string>();
      for (const part of batches(codes, batch)) {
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
              from unnest(${part}::text[]) as k(cui)`.execute(db)
          ).rows;
        } catch {
          return err(serviceUnavailable(DIRECTORY_MESSAGE));
        }
        if (rows.length !== part.length) return err(serviceUnavailable(DIRECTORY_MESSAGE));
        const asked = new Set(part);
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

    async nameMarked(
      codes: readonly string[],
      live: () => boolean
    ): Promise<Result<ReadonlySet<string>, ApiError>> {
      const marked = new Set<string>();
      for (const part of batches(codes, batch)) {
        if (!live()) return err(serviceUnavailable(DEADLINE_MESSAGE));
        let rows: readonly MarkerRow[];
        try {
          rows = (
            await sql<MarkerRow>`
            select k.cui,
                   exists (select 1 from core.public_entities pe where pe.cui = k.cui)
                     as public_entity,
                   exists (select 1
                             from companies_v2.onrc_current_publication c
                             join companies_v2.onrc_editions e
                               on e.state = 'verified' or e.edition_id = c.edition_id
                             join companies_v2.onrc_edition_profiles pr
                               on pr.edition_id = e.edition_id and pr.cui = k.cui
                            where c.publication_state = 'published') as has_profile,
                   array(select n
                           from core.organizations o
                           cross join lateral unnest(array[o.name, o.display_name]) as n
                          where o.cui = k.cui and n is not null) as names
              from unnest(${part}::text[]) as k(cui)`.execute(db)
          ).rows;
        } catch {
          return err(serviceUnavailable(MARKER_MESSAGE));
        }
        if (rows.length !== part.length) return err(serviceUnavailable(MARKER_MESSAGE));
        const asked = new Set(part);
        const answered = new Set<string>();
        for (const row of rows) {
          if (
            typeof row.cui !== 'string' ||
            !asked.has(row.cui) ||
            answered.has(row.cui) ||
            typeof row.public_entity !== 'boolean' ||
            typeof row.has_profile !== 'boolean' ||
            !Array.isArray(row.names) ||
            !row.names.every((name): name is string => typeof name === 'string')
          ) {
            return err(serviceUnavailable(MARKER_MESSAGE));
          }
          answered.add(row.cui);
          if (row.public_entity || row.has_profile) continue;
          const names = row.names.filter((name) => !isBlankName(name));
          // No name to test is no proof either: left out (fail-closed).
          if (names.length === 0 || names.some((name) => hasNaturalPersonFormMarker(name))) {
            marked.add(row.cui);
          }
        }
      }
      return ok(marked);
    },

    async unnamed(
      codes: readonly string[],
      live: () => boolean
    ): Promise<Result<ReadonlySet<string>, ApiError>> {
      const unnamed = new Set<string>();
      for (const part of batches(codes, MAX_ORGANIZATION_LABELS)) {
        if (!live()) return err(serviceUnavailable(DEADLINE_MESSAGE));
        const labels = await makeOrganizationLabels({ identityRepo: identity }, part);
        if (labels.isErr()) return err(labels.error);
        // The answer is in the order asked, one label per code.
        part.forEach((code, index) => {
          const label = labels.value[index];
          const name = label?.status === 'named' ? label.canonicalName : null;
          // No name, a blank one, or one that shows only the code names no page.
          if (name === null || isBlankName(name) || isOnlyTheCode(name, code)) unnamed.add(code);
        });
      }
      return ok(unnamed);
    },

    async personCodes(
      codes: readonly string[],
      live: () => boolean
    ): Promise<Result<ReadonlySet<string>, ApiError>> {
      const persons = new Set<string>();
      for (const part of batches(codes, batch)) {
        if (!live()) return err(serviceUnavailable(DEADLINE_MESSAGE));
        const found = await naturalPersonForms.naturalPersonCodes(part);
        if (found.isErr()) return err(found.error);
        for (const code of found.value) persons.add(code);
      }
      return ok(persons);
    },
  };
};
