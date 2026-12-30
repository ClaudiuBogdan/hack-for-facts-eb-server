/**
 * The one refusal of an answer that could not be confirmed, before or after its
 * data was read. The caller repeats the request. It says one sentence whatever
 * the cause; the log's `reason` is a fixed code that no response carries.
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
