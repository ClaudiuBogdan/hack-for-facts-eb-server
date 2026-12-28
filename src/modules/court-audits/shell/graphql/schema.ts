import { GraphQLError } from 'graphql';

import { GRAPHQL_ERROR_CODE, toGraphQLInput, withoutNulls } from '@/modules/shared/index.js';

import { courtAuditReportFilterSpec } from '../../core/filters.js';
import { listCourtAuditReports } from '../../core/usecases.js';

import type { CourtAuditRepository } from '../../core/types.js';

export const courtAuditTypeDefs =
  toGraphQLInput(courtAuditReportFilterSpec) +
  `
  enum CourtAuditType { financial compliance performance other }
  """
  What \`date\` is. follow_up: the follow-up's own date. report: the report's. catalogue: the source
  gives no other; for a follow-up that is the date of the audit it follows.
  """
  enum CourtAuditDateKind { follow_up report catalogue }
  enum CourtAuditDocumentRole { main_report follow_up annex summary }

  "A file on the Court's own site."
  type CourtAuditDocument { role: CourtAuditDocumentRole! url: String! }

  "An audit report in the online catalogue of Curtea de Conturi (the Court of Accounts)."
  type CourtAuditReport {
    id: ID!
    "The entry checks whether the measures of an earlier audit were applied."
    isFollowUp: Boolean!
    auditType: CourtAuditType!
    "The report's own number; for a follow-up not that of the audit it follows."
    reportNumber: String
    date: Date!
    dateKind: CourtAuditDateKind!
    followedReportNumber: String
    followedReportDate: Date
    title: String!
    "The audited body as the Court prints it. Show it also beside entityCui."
    auditedBody: String
    county: String
    "The institution the body belongs to, by rule. Null: not known, never 'no institution'."
    entityCui: CUI
    "The name of that institution in our register."
    entityName: String
    documents: [CourtAuditDocument!]!
    "The report's page on the Court's site."
    sourceUrl: String!
  }

  "Follow-ups, and all other reports by their type."
  type CourtAuditReportCounts {
    all: Int!
    financial: Int!
    compliance: Int!
    performance: Int!
    other: Int!
    followUp: Int!
  }

  type CourtAuditReportPage {
    items: [CourtAuditReport!]!
    page: Int!
    pageSize: Int!
    total: Int!
    "Under every filter but auditType and followUp: how many reports each kind would show."
    counts: CourtAuditReportCounts!
    "The day the catalogue was read; say it with every list. Null: nothing is loaded."
    catalogueReadOn: Date
  }

  extend type Query {
    """
    Newest first. Not every report of the catalogue is listed. No report for an institution does
    not mean that it was not audited.
    """
    courtAuditReports(filter: CourtAuditReportsFilter, page: Int = 1, pageSize: Int = 20): CourtAuditReportPage!
  }
`;

export const makeCourtAuditResolvers = (repo: CourtAuditRepository) => ({
  Query: {
    courtAuditReports: async (
      _root: unknown,
      args: { filter?: unknown; page?: number | null; pageSize?: number | null }
    ) => {
      const result = await listCourtAuditReports(repo, {
        filter: withoutNulls(args.filter),
        page: args.page ?? 1,
        pageSize: args.pageSize ?? 20,
      });
      if (result.isErr())
        throw new GraphQLError(result.error.message, {
          extensions: { code: GRAPHQL_ERROR_CODE[result.error.type] },
        });
      return result.value;
    },
  },
});
