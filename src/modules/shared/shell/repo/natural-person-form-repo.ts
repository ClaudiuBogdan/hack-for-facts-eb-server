/**
 * Shared Kernel — the read behind the name mask (`core/person-name-mask`).
 *
 * For a page of codes: what the published edition and every sealed one,
 * published or not, record for each. A code is a natural-person form when any
 * of those editions reads it as one, whatever the others say: an organization
 * can be listed from an edition before that edition is the published one, and
 * after it no longer is. The rule itself is the core's
 * (`isNaturalPersonCode`); this file only fetches the facts it takes.
 *
 * It reads, by code:
 *  - `companies_v2.onrc_current_publication` (its one row);
 *  - `companies_v2.onrc_editions` (`edition_id`, `state`);
 *  - `companies_v2.onrc_edition_profiles` (`edition_id`, `cui`,
 *    `eligibility_reason`, `legal_form`, `legal_form_basis`), through its
 *    primary key;
 *  - `companies_v2.onrc_identity_observations` (`edition_id`, `cui`,
 *    `legal_form_token`), through its index on edition and code, for the few
 *    profiles that show no form or whose rows do not all agree. The basis of
 *    any other profile says that every one of its rows is public and records
 *    the form it shows, so its rows add nothing. The table is read, not the
 *    published view: a row the view leaves out counts here too;
 *  - `core.person_codes` (`code`): the platform's list of codes that are a
 *    person's, such as an individual practice's. A code of it is one whatever
 *    the registry records, also when the registry does not have it.
 *
 * One statement per page. The publication row is always part of the answer,
 * so "none of these codes has a profile" and "no edition is published" are
 * told apart: the second is an error, and so is any row that is not what the
 * statement promises. A caller that gets an error serves no name.
 */

import { sql, type Kysely } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import { serviceUnavailable, type ApiError } from '../../core/errors.js';
import { isNaturalPersonCode, type RegistryRecord } from '../../core/person-name-mask.js';

import type { NaturalPersonFormRepo } from '../../core/ports.js';
import type { ProdDatabase } from '../db/types.js';

interface FormRow {
  publication_state: unknown;
  edition_id: unknown;
  cui: unknown;
  eligibility_reason: unknown;
  legal_form: unknown;
  served: unknown;
  recorded_forms: unknown;
  person_code: unknown;
}

/** A fixed message: nothing of a failed read or of a row is carried. */
const unreadable = (): ApiError =>
  serviceUnavailable('the registry forms of the served names could not be read');

const textOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

const textsOrNull = (value: unknown): value is readonly string[] | null =>
  value === null || (Array.isArray(value) && value.every((item) => typeof item === 'string'));

export const makeNaturalPersonFormRepo = (db: Kysely<ProdDatabase>): NaturalPersonFormRepo => ({
  async naturalPersonCodes(cuis, options): Promise<Result<ReadonlySet<string>, ApiError>> {
    const asked = [
      ...new Set([...cuis].filter((cui): cui is string => typeof cui === 'string' && cui !== '')),
    ];
    if (asked.length === 0 && options?.checkOnEmpty !== true) return ok(new Set<string>());
    try {
      const { rows } = await sql<FormRow>`
        select c.publication_state, c.edition_id::text as edition_id,
               p.cui, p.eligibility_reason, p.legal_form, p.served, p.recorded_forms,
               false as person_code
          from companies_v2.onrc_current_publication c
          left join lateral (
            select distinct pr.cui, pr.eligibility_reason, pr.legal_form,
                   e.edition_id is not distinct from c.edition_id as served,
                   case when pr.legal_form is null
                          or pr.legal_form_basis not in ('single_observation', 'consistent_observations')
                     then array(
                       select distinct companies_v2.onrc_display_text(o.legal_form_token) as form
                         from companies_v2.onrc_identity_observations o
                        where o.edition_id = pr.edition_id and o.cui = pr.cui
                          and companies_v2.onrc_display_text(o.legal_form_token) is not null
                        order by form)
                   end as recorded_forms
              from companies_v2.onrc_editions e
              join companies_v2.onrc_edition_profiles pr on pr.edition_id = e.edition_id
             where (e.state = 'verified' or e.edition_id = c.edition_id)
               and pr.cui = any(${asked}::text[])
          ) p on true
        union all
        select c.publication_state, c.edition_id::text, l.code, null::text, null::text, null::boolean,
               null::text[], true
          from companies_v2.onrc_current_publication c
          join core.person_codes l on l.code = any(${asked}::text[])`.execute(db);
      if (rows.length === 0) return err(unreadable());
      const askedCodes = new Set(asked);
      const recordsOf = new Map<string, RegistryRecord[]>();
      const listed: string[] = [];
      for (const row of rows) {
        if (row.publication_state !== 'published' || typeof row.edition_id !== 'string') {
          return err(unreadable());
        }
        if (!textOrNull(row.cui) || !textOrNull(row.eligibility_reason)) return err(unreadable());
        if (!textOrNull(row.legal_form) || !textsOrNull(row.recorded_forms)) {
          return err(unreadable());
        }
        if (typeof row.person_code !== 'boolean') return err(unreadable());
        if (row.person_code) {
          // A code of the list stands alone, and is one of the asked ones.
          if (
            row.cui === null ||
            !askedCodes.has(row.cui) ||
            row.eligibility_reason !== null ||
            row.legal_form !== null ||
            row.recorded_forms !== null
          ) {
            return err(unreadable());
          }
          listed.push(row.cui);
          continue;
        }
        if (row.cui === null) {
          // The publication row alone (no asked code has a profile): it carries no form.
          if (
            row.eligibility_reason !== null ||
            row.legal_form !== null ||
            row.recorded_forms !== null
          ) {
            return err(unreadable());
          }
          continue;
        }
        // A profile row is one of the asked codes; anything else is not this statement's answer.
        if (!askedCodes.has(row.cui) || typeof row.served !== 'boolean') return err(unreadable());
        const records = recordsOf.get(row.cui) ?? [];
        recordsOf.set(row.cui, records);
        records.push({
          eligibilityReason: row.eligibility_reason,
          legalForm: row.legal_form,
          served: row.served,
          recordedForms: row.recorded_forms,
        });
      }
      return ok(
        new Set([
          ...[...recordsOf].flatMap(([cui, records]) =>
            isNaturalPersonCode(records) ? [cui] : []
          ),
          ...listed,
        ])
      );
    } catch {
      return err(unreadable());
    }
  },
});
