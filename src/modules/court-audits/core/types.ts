import type { ApiError, FilterInput } from '@/modules/shared/index.js';
import type { Result } from 'neverthrow';

export const COURT_AUDIT_TYPES = ['financial', 'compliance', 'performance', 'other'] as const;
export type CourtAuditType = (typeof COURT_AUDIT_TYPES)[number];
export const COURT_AUDIT_DATE_KINDS = ['follow_up', 'report', 'catalogue'] as const;
export type CourtAuditDateKind = (typeof COURT_AUDIT_DATE_KINDS)[number];
export const COURT_AUDIT_DOCUMENT_ROLES = ['main_report', 'follow_up', 'annex', 'summary'] as const;
export type CourtAuditDocumentRole = (typeof COURT_AUDIT_DOCUMENT_ROLES)[number];

export interface CourtAuditDocument {
  readonly role: CourtAuditDocumentRole;
  readonly url: string;
}

/** One entry of the Court of Accounts' catalogue, as the reader view gives it. Dates are ISO days. */
export interface CourtAuditReport {
  readonly id: string;
  readonly isFollowUp: boolean;
  readonly auditType: CourtAuditType;
  readonly reportNumber: string | null;
  readonly date: string;
  readonly dateKind: CourtAuditDateKind;
  readonly followedReportNumber: string | null;
  readonly followedReportDate: string | null;
  readonly title: string;
  readonly auditedBody: string | null;
  readonly county: string | null;
  readonly entityCui: string | null;
  readonly documents: readonly CourtAuditDocument[];
  readonly sourceUrl: string;
}

export interface CourtAuditReportRequest {
  readonly filter: FilterInput;
  readonly page: number;
  readonly pageSize: number;
}

export interface CourtAuditReportPage {
  readonly items: readonly CourtAuditReport[];
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
  /** The day the Court's catalogue was read; null while nothing is loaded. */
  readonly catalogueReadOn: string | null;
}

/** Reads only the view `court_of_accounts.public_audit_reports`. */
export interface CourtAuditRepository {
  list(request: CourtAuditReportRequest): Promise<Result<CourtAuditReportPage, ApiError>>;
}
