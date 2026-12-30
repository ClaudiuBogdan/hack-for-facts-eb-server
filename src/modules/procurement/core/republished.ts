/**
 * The one refusal of an answer whose data moved while it was read: the caller
 * repeats the request. It says one sentence whatever moved; which part it was
 * is the log's `reason`, a fixed code no response carries.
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
): ApiError =>
  serviceUnavailable('the data was republished during this request; repeat the request', reason);
