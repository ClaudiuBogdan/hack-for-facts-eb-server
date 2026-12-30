/**
 * Why a service is unavailable, from a fixed list. The API attaches one to a refusal so the
 * GraphQL error log can tell a deliberate refusal from a fault, as a category (never free text);
 * no response carries it. One frozen list, read by the errors kernel and the log formatter.
 */
export const SERVICE_UNAVAILABLE_REASONS = Object.freeze([
  'legacy_retired',
  'not_readable',
  'not_deployed',
  'not_enabled',
  'republished',
  'no_data',
  // What moved while a procurement answer was read (the answer says one sentence for all).
  /** The list of public suppliers is not the one the answer was keyed by: another one, or none. */
  'supplier_list_moved',
  /** The names view stopped clearing a supplier, or could not confirm it. */
  'supplier_names_moved',
  /** One of the two above, where the read cannot tell which. */
  'supplier_scope_moved',
  /** The money build the answer was keyed by is not one this process read. */
  'money_build_moved',
] as const);

export type ServiceUnavailableReason = (typeof SERVICE_UNAVAILABLE_REASONS)[number];
