import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { sql, type Kysely, type RawBuilder, type SqlBool } from 'kysely';
import { err, ok } from 'neverthrow';

import {
  andConditions,
  databaseError,
  serviceUnavailable,
  timeoutError,
  toConditionBuilders,
  withoutNulls,
  type ApiError,
  type ProdDatabase,
} from '@/modules/shared/index.js';

import { courtAuditReportFilterSpec } from '../../core/filters.js';
import { searchWords } from '../../core/search.js';
import {
  COURT_AUDIT_DATE_KINDS,
  COURT_AUDIT_DOCUMENT_ROLES,
  COURT_AUDIT_TYPES,
  type CourtAuditReport,
  type CourtAuditReportCounts,
  type CourtAuditRepository,
  type CourtAuditType,
} from '../../core/types.js';

import type { PublicAuditReportRow } from '../db/schema.js';

const DocumentsSchema = Type.Array(
  Type.Object({
    role: Type.Union(COURT_AUDIT_DOCUMENT_ROLES.map((role) => Type.Literal(role))),
    url: Type.String(),
  })
);

const oneOf = <T extends string>(values: readonly T[], value: string): T => {
  const known = values.find((item) => item === value);
  if (known === undefined) throw new Error('Unexpected value in a court audit report');
  return known;
};

export const mapReport = (
  row: Omit<PublicAuditReportRow, 'catalogue_read_on'>
): CourtAuditReport => {
  if (!Value.Check(DocumentsSchema, row.documents))
    throw new Error('Unexpected documents of a court audit report');
  return {
    id: String(row.report_id),
    isFollowUp: row.is_follow_up,
    auditType: oneOf(COURT_AUDIT_TYPES, row.audit_type),
    reportNumber: row.report_number,
    date: row.report_date,
    dateKind: oneOf(COURT_AUDIT_DATE_KINDS, row.date_kind),
    followedReportNumber: row.followed_report_number,
    followedReportDate: row.followed_report_date,
    title: row.title,
    auditedBody: row.audited_body,
    county: row.county,
    entityCui: row.entity_cui,
    entityName: row.entity_name,
    documents: row.documents,
    sourceUrl: row.source_url,
  };
};

const readError = (error: unknown): ApiError => {
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  // No table, no schema: the view is not on this database yet.
  if (code === '42P01' || code === '3F000')
    return serviceUnavailable('Audit reports are not on this server yet.');
  if (code === '57014') return timeoutError('Audit report read timed out.');
  return databaseError('Audit report read failed', error);
};

/** What a page may show, and the register's name of the institution. Rows, counts and the search read only this. */
const REPORTS = sql`court_of_accounts.public_audit_reports r left join core.public_entities e on e.cui = r.entity_cui`;

/** A name as `searchWords` folds a question, a space before and after every word. */
const folded = (name: RawBuilder<unknown>): RawBuilder<string> => sql<string>`
  ' ' || regexp_replace(regexp_replace(regexp_replace(regexp_replace(
    lower(regexp_replace(normalize(coalesce(${name}, ''), NFD), '[\\u0300-\\u036f]', '', 'g')),
    '(?<![a-z0-9])([a-z])\\.(?![a-z]{2})', '\\1', 'g'), '([a-z])([0-9])', '\\1 \\2', 'g'), '([0-9])([a-z])', '\\1 \\2', 'g'), '[^a-z0-9]+', ' ', 'g') || ' '`;

/** The words of a place's letterhead ("Primăria Comunei X"), which its registered name ("COMUNA X") does not hold. */
const letterhead = (name: RawBuilder<unknown>): RawBuilder<string> => sql<string>`case
  when ${name} ~ '^ +(uat )?(primaria )?(comuna|comunei|uatc) ' then ' uatc comuna comunei primaria primariei consiliul local '
  when ${name} ~ '^ +(uat )?(primaria )?(oras|orasul|orasului|uato) ' then ' uato orasului primaria primariei consiliul local '
  when ${name} ~ '^ +(uat )?(primaria )?(municipiul|municipiului|uatm) bucuresti ' then ' uatm municipiului primaria primariei consiliul general '
  when ${name} ~ '^ +(uat )?(primaria )?(municipiul|municipiului|uatm) ' then ' uatm municipiului primaria primariei consiliul local '
  when ${name} ~ '^ +(uat )?(primaria )?(sector|sectorul|sectorului) [1-6] ' then ' uat sectorului primaria primariei consiliul local '
  when ${name} ~ '^ +(uat )?(judetul|judetului|uatj|cj|consiliul judetean) ' then ' uatj judetului consiliul judetean cj '
  else '' end`;

/** Read as whole words: a number, and "CJ" (consiliul județean), which also begins other names ("CJRAE"). */
const WHOLE = /^(?:[0-9]+|cj)$/u;

/**
 * Every word begins a word of the names the answer shows: the audited body, or the title where the Court names none,
 * and the institution. Nothing else of a report is searched. The first word missing ends the look at a report.
 */
const namesHold = (words: readonly string[]): RawBuilder<SqlBool> => sql<SqlBool>`(
  select not exists (select from unnest(${words.map((word) => (WHOLE.test(word) ? ` ${word} ` : ` ${word}`))}::text[]) w (word)
                      where strpos(names.held, w.word) = 0)
    from (select shown.body || ${letterhead(sql`shown.body`)} || shown.entity || ${letterhead(sql`shown.entity`)} as held
            from (select ${folded(sql`coalesce(r.audited_body, r.title)`)} as body, ${folded(sql`e.name`)} as entity offset 0) shown
          offset 0) names)`;

const first = (type: CourtAuditType) =>
  sql`count(*) filter (where not r.is_follow_up and r.audit_type = ${type})`;

export const makeCourtAuditRepo = (db: Kysely<ProdDatabase>): CourtAuditRepository => ({
  async list({ filter, page, pageSize }) {
    const { auditType, followUp, ...others } = filter;
    const kindConditions = toConditionBuilders(
      courtAuditReportFilterSpec,
      withoutNulls({ auditType, followUp })
    );
    if (kindConditions.isErr()) return err(kindConditions.error);
    const conditions = toConditionBuilders(courtAuditReportFilterSpec, others);
    if (conditions.isErr()) return err(conditions.error);
    const year = others['year']?.['eq'];
    const q = others['q']?.['contains'];
    // One condition for the rows and the counts; the kind narrows only the rows and their total.
    const where = andConditions([
      ...conditions.value,
      ...(typeof q === 'string' ? [namesHold(searchWords(q))] : []),
      ...(year === undefined
        ? []
        : [
            sql`r.report_date >= make_date(${year}::int, 1, 1) and r.report_date < make_date(${year}::int + 1, 1, 1)`,
          ]),
    ]);
    const kind = andConditions(kindConditions.value);
    try {
      return await db
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute(async (trx) => {
          await sql`set transaction read only`.execute(trx);
          await sql`set local statement_timeout = 5000`.execute(trx);
          // One pass over the reports: their counts, and which of them stand on the page.
          const passed = await sql<{
            total: number;
            counts: CourtAuditReportCounts;
            ids: number[];
            day: string | null;
          }>`
            with found as materialized (
              select r.report_id, r.is_follow_up, r.audit_type, r.report_date from ${REPORTS} where ${where})
            select (count(*) filter (where ${kind}))::int as total,
                   json_build_object('all', count(*), 'financial', ${first('financial')}, 'compliance', ${first('compliance')},
                                     'performance', ${first('performance')}, 'other', ${first('other')},
                                     'followUp', count(*) filter (where r.is_follow_up)) as counts,
                   array(select r.report_id from found r where ${kind}
                          order by r.report_date desc, r.report_id desc
                          limit ${pageSize} offset ${(page - 1) * pageSize}) as ids,
                   -- The day of the reading, also when no report matches.
                   (select catalogue_read_on::text from court_of_accounts.public_audit_reports limit 1) as day
              from found r`.execute(trx);
          const [found] = passed.rows;
          if (found === undefined) throw new Error('No count of the court audit reports');
          const { rows } = await sql<Omit<PublicAuditReportRow, 'catalogue_read_on'>>`
            select r.report_id, r.is_follow_up, r.audit_type, r.report_number, r.report_date::text, r.date_kind,
                   r.followed_report_number, r.followed_report_date::text, r.title, r.audited_body, r.county,
                   r.entity_cui, e.name as entity_name, r.documents, r.source_url
              from ${REPORTS} where r.report_id = any(${found.ids}::int[])
             order by r.report_date desc, r.report_id desc`.execute(trx);
          return ok({
            items: rows.map(mapReport),
            page,
            pageSize,
            total: found.total,
            counts: found.counts,
            catalogueReadOn: found.day,
          });
        });
    } catch (error) {
      return err(readError(error));
    }
  },
});
