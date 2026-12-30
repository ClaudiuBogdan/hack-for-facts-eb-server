/**
 * The one refusal of an answer that could not be confirmed once it was read:
 * its data moved, or the last check could not be read. The caller repeats the
 * request. It says one sentence for all; which part it was is the log's
 * `reason`, a fixed code no response carries.
 */

import {
  serviceUnavailable,
  type ApiError,
  type ServiceUnavailableReason,
} from '@/modules/shared/index.js';

export const dataRepublished = (
  reason: Extract<
    ServiceUnavailableReason,
    | 'republished'
    | 'supplier_list_moved'
    | 'supplier_names_moved'
    | 'supplier_scope_moved'
    | 'money_build_moved'
  >
): ApiError => serviceUnavailable('this answer could not be confirmed; repeat the request', reason);
