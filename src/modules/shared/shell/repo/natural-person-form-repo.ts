/**
 * Shared Kernel — the read behind the name mask (`core/person-name-mask`).
 *
 * For a page of codes: the registry form each has in the published edition
 * (`companies_v2.onrc_published_profiles` under the one row of
 * `companies_v2.onrc_current_publication`). The rule itself is the core's;
 * this file only fetches the two facts it takes.
 *
 * One statement per page. The publication row is always part of the answer,
 * so "none of these codes has a profile" and "no edition is published" are
 * told apart: the second is an error, and so is any row that is not what the
 * view promises. A caller that gets an error serves no name.
 */

import { sql, type Kysely } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import { serviceUnavailable, type ApiError } from '../../core/errors.js';
import { isNaturalPersonForm } from '../../core/person-name-mask.js';

import type { NaturalPersonFormRepo } from '../../core/ports.js';
import type { ProdDatabase } from '../db/types.js';

interface FormRow {
  publication_state: unknown;
  edition_id: unknown;
  cui: unknown;
  eligibility_reason: unknown;
  legal_form: unknown;
}

/** A fixed message: nothing of a failed read or of a row is carried. */
const unreadable = (): ApiError =>
  serviceUnavailable('the registry forms of the served names could not be read');

const textOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

export const makeNaturalPersonFormRepo = (db: Kysely<ProdDatabase>): NaturalPersonFormRepo => ({
  async naturalPersonCodes(cuis): Promise<Result<ReadonlySet<string>, ApiError>> {
    const asked = [
      ...new Set([...cuis].filter((cui): cui is string => typeof cui === 'string' && cui !== '')),
    ];
    if (asked.length === 0) return ok(new Set<string>());
    try {
      const { rows } = await sql<FormRow>`
        select c.publication_state, c.edition_id::text as edition_id,
               p.cui, p.eligibility_reason, p.legal_form
          from companies_v2.onrc_current_publication c
          left join companies_v2.onrc_published_profiles p
            on p.edition_id = c.edition_id and p.cui = any(${asked}::text[])`.execute(db);
      if (rows.length === 0) return err(unreadable());
      const askedCodes = new Set(asked);
      const codes = new Set<string>();
      for (const row of rows) {
        if (row.publication_state !== 'published' || typeof row.edition_id !== 'string') {
          return err(unreadable());
        }
        if (!textOrNull(row.cui) || !textOrNull(row.eligibility_reason)) return err(unreadable());
        if (!textOrNull(row.legal_form)) return err(unreadable());
        if (row.cui === null) {
          // The publication row alone (no asked code has a profile): it carries no form.
          if (row.eligibility_reason !== null || row.legal_form !== null) return err(unreadable());
          continue;
        }
        // A profile row is one of the asked codes; anything else is not this statement's answer.
        if (!askedCodes.has(row.cui)) return err(unreadable());
        if (
          isNaturalPersonForm({
            eligibilityReason: row.eligibility_reason,
            legalForm: row.legal_form,
          })
        ) {
          codes.add(row.cui);
        }
      }
      return ok(codes);
    } catch {
      return err(unreadable());
    }
  },
});
