/**
 * Advanced Map Analytics Module - Core Errors
 */

// ─────────────────────────────────────────────────────────────────────────────
/**
 * Why a group request was rejected, for callers that must tell causes apart (a map read drops its optional
 * groups for these). The HTTP status and the public message do not depend on it.
 * - unknown_member: a member outside the selected map boundaries, for example a retired territory code;
 * - group_members: a group with no members, repeated members or more members than a group may hold;
 * - work_budget: the groups' member-years exceed the request budget.
 */
export type GroupRequestRejection = 'unknown_member' | 'group_members' | 'work_budget';

export interface InvalidInputError {
  type: 'InvalidInputError';
  message: string;
  reason?: GroupRequestRejection;
}

export interface ProviderError {
  type: 'ProviderError';
  message: string;
  cause?: unknown;
}

export interface NotFoundError {
  type: 'NotFoundError';
  message: string;
}

export type GroupedSeriesError = InvalidInputError | NotFoundError | ProviderError;

// ─────────────────────────────────────────────────────────────────────────────
// Constructors
// ─────────────────────────────────────────────────────────────────────────────

export const createInvalidInputError = (
  message: string,
  reason?: GroupRequestRejection
): InvalidInputError => ({
  type: 'InvalidInputError',
  message,
  ...(reason !== undefined ? { reason } : {}),
});

export const createProviderError = (message: string, cause?: unknown): ProviderError => ({
  type: 'ProviderError',
  message,
  ...(cause !== undefined ? { cause } : {}),
});

export const createNotFoundError = (message: string): NotFoundError => ({
  type: 'NotFoundError',
  message,
});

// ─────────────────────────────────────────────────────────────────────────────
// HTTP Mapping
// ─────────────────────────────────────────────────────────────────────────────

export const GROUPED_SERIES_ERROR_HTTP_STATUS: Record<GroupedSeriesError['type'], number> = {
  InvalidInputError: 400,
  NotFoundError: 404,
  ProviderError: 500,
};

export const getHttpStatusForError = (error: GroupedSeriesError): number => {
  return GROUPED_SERIES_ERROR_HTTP_STATUS[error.type];
};
