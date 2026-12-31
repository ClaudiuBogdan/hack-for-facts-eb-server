/** `court_of_accounts.public_audit_reports` (scraper migration 20261227T100000). Dates are read as text. */
export interface PublicAuditReportRow {
  report_id: number;
  is_follow_up: boolean;
  audit_type: string;
  report_number: string | null;
  report_date: string;
  date_kind: string;
  followed_report_number: string | null;
  followed_report_date: string | null;
  title: string;
  audited_body: string | null;
  county: string | null;
  entity_cui: string | null;
  /** `core.public_entities.name` of `entity_cui`. */
  entity_name: string | null;
  documents: unknown;
  source_url: string;
  catalogue_read_on: string | null;
}

declare module '@/modules/shared/shell/db/types.js' {
  interface ProdDatabase {
    // eslint-disable-next-line @typescript-eslint/naming-convention -- Schema-qualified Kysely table key.
    'court_of_accounts.public_audit_reports': Omit<PublicAuditReportRow, 'entity_name'>;
  }
}
