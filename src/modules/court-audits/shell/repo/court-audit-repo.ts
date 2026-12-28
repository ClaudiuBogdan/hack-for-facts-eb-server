import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { sql, type Kysely, type SqlBool } from 'kysely';
import { err, ok } from 'neverthrow';

import {
  andConditions,
  databaseError,
  serviceUnavailable,
  timeoutError,
  toConditionBuilders,
  type ApiError,
  type ProdDatabase,
} from '@/modules/shared/index.js';

import { courtAuditReportFilterSpec } from '../../core/filters.js';
import {
  COURT_AUDIT_DATE_KINDS,
  COURT_AUDIT_DOCUMENT_ROLES,
  COURT_AUDIT_TYPES,
  type CourtAuditReport,
  type CourtAuditRepository,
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

export const makeCourtAuditRepo = (db: Kysely<ProdDatabase>): CourtAuditRepository => ({
  async list({ filter, page, pageSize }) {
    const conditions = toConditionBuilders(courtAuditReportFilterSpec, filter);
    if (conditions.isErr()) return err(conditions.error);
    const year = filter['year']?.['eq'];
    const where = andConditions([
      ...conditions.value,
      ...(year === undefined
        ? []
        : [
            sql`r.report_date >= make_date(${year}::int, 1, 1) and r.report_date < make_date(${year}::int + 1, 1, 1)`,
          ]),
    ]);
    try {
      return await db
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute(async (trx) => {
          await sql`set transaction read only`.execute(trx);
          await sql`set local statement_timeout = 5000`.execute(trx);
          const counted = await trx
            .selectFrom('court_of_accounts.public_audit_reports as r')
            .select(sql<string>`count(*)::text`.as('total'))
            .where(sql<SqlBool>`${where}`)
            .executeTakeFirst();
          // The day of the reading, also when no report matches.
          const read = await trx
            .selectFrom('court_of_accounts.public_audit_reports as r')
            .select(sql<string | null>`r.catalogue_read_on::text`.as('day'))
            .limit(1)
            .executeTakeFirst();
          const rows = await trx
            .selectFrom('court_of_accounts.public_audit_reports as r')
            .select([
              'r.report_id',
              'r.is_follow_up',
              'r.audit_type',
              'r.report_number',
              sql<string>`r.report_date::text`.as('report_date'),
              'r.date_kind',
              'r.followed_report_number',
              sql<string | null>`r.followed_report_date::text`.as('followed_report_date'),
              'r.title',
              'r.audited_body',
              'r.county',
              'r.entity_cui',
              'r.documents',
              'r.source_url',
            ])
            .where(sql<SqlBool>`${where}`)
            .orderBy(sql`r.report_date`, 'desc')
            .orderBy('r.report_id', 'desc')
            .limit(pageSize)
            .offset((page - 1) * pageSize)
            .execute();
          return ok({
            items: rows.map(mapReport),
            page,
            pageSize,
            total: Number(counted?.total ?? '0'),
            catalogueReadOn: read?.day ?? null,
          });
        });
    } catch (error) {
      return err(readError(error));
    }
  },
});
