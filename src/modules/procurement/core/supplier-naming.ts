/**
 * How a direct-acquisition supplier that D6 discloses is named (naming step 2,
 * decision 20261124-name-suppliers-by-registry-legal-form-and-mask-persons).
 *
 * The D6 gate (`supplier_disclosure`) decides WHICH suppliers are served, and
 * stays the one source for counting, filters and rankings. This only decides the
 * NAME a disclosed supplier is served with:
 *
 * - With `procurement_v3.supplier_names_public` readable (the owner's grant):
 *   `named` → `company` with the registry name; `masked` → `person_masked` with
 *   the masked name; `code_only`, `withheld`, a missing name or any other value
 *   → `code_only` (the code, no name). A row whose code may not be shown
 *   (`code_shown` not true), or NO row (PROC-DG0B, root 28 Nov: the view holds a
 *   row per naming row, so a code the refill has not named yet has none), is
 *   `hidden`: served like a D6-withheld supplier, or refused where its code
 *   would key a ranking.
 * - Without it, every supplier is `hidden` (PROC-DG0B, root 28 Nov): the registry
 *   rule of before step 2 would bypass `code_shown`, so it is gone.
 *
 * Every served name still passes the personal-code screen (`publicPartyName`), and
 * a name from the view also any run of 11+ digits (`hasPersonCodeRun`); a name
 * either withholds leaves the code only.
 */

import { ok, type Result } from 'neverthrow';

import { hasPersonCodeRun, publicPartyName } from './free-text-rule.js';

import type { ApiError } from '@/modules/shared/index.js';

export type SupplierNamingKind = 'company' | 'person_masked' | 'code_only' | 'hidden';

export interface SupplierNaming {
  readonly kind: SupplierNamingKind;
  /** Null for `code_only` and `hidden`; for `company`, null when no public name exists. */
  readonly name: string | null;
  /**
   * Where it came from: `view` (a supplier_names_public row), `none` (the view is readable but has
   * no row for the code); absent before the grant (the registry rule).
   */
  readonly source?: 'view' | 'none';
}

/** One row of `procurement_v3.supplier_names_public`, as read by code. */
export interface SupplierNamesViewRow {
  readonly naming: string | null;
  readonly displayName: string | null;
  readonly codeShown: boolean | null;
}

const CODE_ONLY: SupplierNaming = { kind: 'code_only', name: null };
const HIDDEN: SupplierNaming = { kind: 'hidden', name: null };

/** A disclosed supplier's naming from its view row; `undefined` (no row) is hidden (PROC-DG0B). */
export const namingFromView = (row: SupplierNamesViewRow | undefined): SupplierNaming =>
  row === undefined ? { ...HIDDEN, source: 'none' } : { ...viewNaming(row), source: 'view' };

const viewNaming = (row: SupplierNamesViewRow): SupplierNaming => {
  if (row.codeShown !== true) return HIDDEN;
  // The view's names are screened for any run of more than an organization code's digits (11+, as
  // the kernel withholds such identifiers), not only the 13-digit personal-code rule.
  const name = publicPartyName(row.displayName);
  if (name === null || hasPersonCodeRun(name)) return CODE_ONLY;
  if (row.naming === 'named') return { kind: 'company', name };
  if (row.naming === 'masked') return { kind: 'person_masked', name };
  return CODE_ONLY;
};

/**
 * PROC-DG0B: whether the names view clears a supplier code, so the code may scope a read, key a
 * ranking or be echoed. Only a view row that shows the code clears it: no row (`source` none), a
 * row that may not show it (`hidden`), a naming without a source (the view not readable) or a
 * code not looked up never does. The one predicate every supplier-scoped surface uses (root, 28 Nov).
 */
export const clearsSupplierCode = (naming: SupplierNaming | undefined): boolean =>
  naming?.source === 'view' && naming.kind !== 'hidden';

/**
 * PROC-DG0B: the names view's clearance (`clearsSupplierCode`) of supplier codes, read now in one
 * read-only snapshot: the codes (as given) it clears. The view not readable clears none, never the
 * registry fallback. Callers re-check D6 after it, so a publish during the read is refused there.
 */
export interface SupplierClearancePort {
  clearedSupplierCodes(codes: readonly string[]): Promise<Result<ReadonlySet<string>, ApiError>>;
}

/** No names view to read: clears no code (every supplier filter withheld, no code echoed). */
export const NO_SUPPLIER_CLEARANCE: SupplierClearancePort = {
  clearedSupplierCodes: () => Promise.resolve(ok(new Set<string>())),
};

/**
 * Naming step 2b: a supplier whose code the data platform shows WITHOUT D6 disclosing it
 * (`da_parties_public.supplier_disclosed` false), at row level only. Its naming must come from a
 * supplier_names_public row that shows its code: masked → `person_masked`; any other value →
 * `code_only` (never a registry name: it is not disclosed). No row, the registry rule (no grant)
 * or a code it may not show → `hidden`, served like a supplier D6 withholds.
 */
export const undisclosedNaming = (naming: SupplierNaming): SupplierNaming => {
  if (naming.source !== 'view' || naming.kind === 'hidden') return HIDDEN;
  if (naming.kind === 'person_masked') return naming;
  return { kind: 'code_only', name: null, source: 'view' };
};

/** The display kinds a disclosed supplier can be served with (never `hidden`). */
export type ServedSupplierKind = Exclude<SupplierNamingKind, 'hidden'>;

/** The name a served kind may carry: none for `code_only`. */
export const servedSupplierName = (naming: SupplierNaming): string | null =>
  naming.kind === 'company' || naming.kind === 'person_masked'
    ? publicPartyName(naming.name)
    : null;
