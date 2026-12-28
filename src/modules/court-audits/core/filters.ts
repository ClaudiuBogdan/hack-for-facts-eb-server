import { COURT_AUDIT_TYPES } from './types.js';

import type { CollectionFilterSpec } from '@/modules/shared/index.js';

/** The list of audit reports (`public_audit_reports r`). `year` is that of the date a page shows. */
export const courtAuditReportFilterSpec: CollectionFilterSpec = {
  collection: 'court_audit_reports',
  sort: { default: 'date', allowed: ['date'] },
  fields: [
    {
      name: 'q',
      type: 'string',
      ops: ['contains'],
      virtual: true,
      column: { alias: 'r', column: 'audited_body' },
      description:
        "Words that begin words of the audited body's or the institution's name; all of them, in any order, without accents. 'primaria X' and 'consiliul judetean X' find X's reports.",
    },
    {
      name: 'entityCui',
      type: 'string',
      ops: ['eq'],
      column: { alias: 'r', column: 'entity_cui' },
      description:
        'Reports the Court files under this institution. No report does not mean not audited.',
    },
    {
      name: 'county',
      type: 'string',
      ops: ['eq'],
      column: { alias: 'r', column: 'county' },
      description: "The county as the Court's page names it, for example Cluj.",
    },
    {
      name: 'auditType',
      type: 'enum',
      enumValues: COURT_AUDIT_TYPES,
      ops: ['eq'],
      column: { alias: 'r', column: 'audit_type' },
    },
    {
      name: 'followUp',
      type: 'bool',
      ops: ['eq'],
      column: { alias: 'r', column: 'is_follow_up' },
      description: 'Entries that check the measures of an earlier audit.',
    },
    {
      name: 'year',
      type: 'int',
      ops: ['eq'],
      virtual: true,
      column: { alias: 'r', column: 'report_date' },
      description: 'Year of `date`.',
    },
  ],
};
