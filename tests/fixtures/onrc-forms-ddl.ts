/**
 * The relations the kernel's forms read names (`NaturalPersonFormRepo`),
 * as empty stand-ins for a database that has no registry. Only the columns that
 * read uses; the real definitions are exercised by the name sweep
 * (`tests/integration/shared/natural-person-name-sweep.pg.test.ts`).
 */
import { sql, type Kysely } from 'kysely';

export const createOnrcFormsRelations = async <T>(db: Kysely<T>): Promise<void> => {
  await sql`create schema if not exists companies_v2`.execute(db);
  await sql`create schema if not exists core`.execute(db);
  await sql`create table core.person_codes (code text primary key)`.execute(db);
  await sql`create table companies_v2.onrc_current_publication (
              publication_state text, edition_id bigint)`.execute(db);
  await sql`create table companies_v2.onrc_editions (edition_id bigint, state text)`.execute(db);
  // Every profile of these fixtures has one row, so its basis says that the rows agree.
  await sql`create table companies_v2.onrc_edition_profiles (
              edition_id bigint, cui text, eligibility_reason text, legal_form text,
              legal_form_basis text default 'single_observation')`.execute(db);
  await sql`create table companies_v2.onrc_identity_observations (
              edition_id bigint, cui text, legal_form_token text)`.execute(db);
  await sql`create function companies_v2.onrc_display_text(value text) returns text
              language sql immutable as $$ select nullif(btrim(value), '') $$`.execute(db);
};

export const dropOnrcFormsRelations = async <T>(db: Kysely<T>): Promise<void> => {
  await sql`drop function companies_v2.onrc_display_text(text)`.execute(db);
  await sql`drop table core.person_codes`.execute(db);
  await sql`drop table companies_v2.onrc_identity_observations`.execute(db);
  await sql`drop table companies_v2.onrc_edition_profiles`.execute(db);
  await sql`drop table companies_v2.onrc_editions`.execute(db);
  await sql`drop table companies_v2.onrc_current_publication`.execute(db);
};
