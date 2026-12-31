import { err, type Result } from 'neverthrow';

import { invalidInput, MAX_PAGE_SIZE, type ApiError } from '@/modules/shared/index.js';

import { MAX_SEARCH_LENGTH, MIN_SEARCH_LETTERS, searchWords } from './search.js';

import type {
  CourtAuditReportPage,
  CourtAuditReportRequest,
  CourtAuditRepository,
} from './types.js';

export const listCourtAuditReports = (
  repo: CourtAuditRepository,
  request: CourtAuditReportRequest
): Promise<Result<CourtAuditReportPage, ApiError>> => {
  const { page, pageSize, filter } = request;
  if (!Number.isInteger(page) || page < 1)
    return Promise.resolve(err(invalidInput('page must be an integer >= 1', 'page')));
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE)
    return Promise.resolve(
      err(
        invalidInput(`pageSize must be an integer from 1 to ${String(MAX_PAGE_SIZE)}`, 'pageSize')
      )
    );
  const year = filter['year']?.['eq'];
  if (year !== undefined && (!Number.isInteger(year) || Number(year) < 2000 || Number(year) > 2100))
    return Promise.resolve(err(invalidInput('year must be from 2000 to 2100', 'year')));
  const q = filter['q']?.['contains'];
  if (
    q !== undefined &&
    (typeof q !== 'string' ||
      Array.from(q).length > MAX_SEARCH_LENGTH ||
      searchWords(q).join('').length < MIN_SEARCH_LETTERS)
  )
    return Promise.resolve(
      err(
        invalidInput(
          `q must hold at least ${String(MIN_SEARCH_LETTERS)} letters or digits and be at most ${String(MAX_SEARCH_LENGTH)} long`,
          'q'
        )
      )
    );
  return repo.list(request);
};
