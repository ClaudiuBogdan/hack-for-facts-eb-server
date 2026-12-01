/**
 * Shared Kernel — the read behind the name mask (`core/person-name-mask`).
 *
 * For a page of codes: the registry forms each has in the published edition
 * and in every sealed one, published or not. A code is a natural-person form
 * when any of those editions reads it as one, whatever the others say: an
 * organization can be listed from an edition before that edition is the
 * published one, and after it no longer is. The rule itself is the core's;
 * this file only fetches the two facts it takes.
 *
 * It reads, by code:
 *  - `companies_v2.onrc_current_publication` (its one row);
 *  - `companies_v2.onrc_editions` (`edition_id`, `state`);
 *  - `companies_v2.onrc_edition_profiles` (`edition_id`, `cui`,
 *    `eligibility_reason`, `legal_form`), through its primary key.
 *
 * One statement per page. The publication row is always part of the answer,
 * so "none of these codes has a profile" and "no edition is published" are
 * told apart: the second is an error, and so is any row that is not what the
 * statement promises. A caller that gets an error serves no name.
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
          left join lateral (
            select distinct pr.cui, pr.eligibility_reason, pr.legal_form
              from companies_v2.onrc_editions e
              join companies_v2.onrc_edition_profiles pr on pr.edition_id = e.edition_id
             where (e.state = 'verified' or e.edition_id = c.edition_id)
               and pr.cui = any(${asked}::text[])
          ) p on true`.execute(db);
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
        // One row per form an edition gives the code: one natural-person form is enough.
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
