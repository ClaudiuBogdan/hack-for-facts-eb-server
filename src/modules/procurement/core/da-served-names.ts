/**
 * Direct acquisitions — party names served masked when the party is a natural-person form
 * (PROC-DNZ3; owner, 1 Dec 2026).
 *
 * A buyer or a supplier of a direct acquisition can be registered under a person's own name (a
 * sole trader, an individual or a family enterprise). `da_parties_public` serves such a name as
 * written, so every reader of it goes through the kernel's name mask here: a party's name (and a
 * disclosed supplier's naming) is masked when its code is a natural-person form in the published
 * registry edition (`NaturalPersonFormRepo`, the kernel rule). One forms read per answer. When the
 * forms cannot be read the answer is the error: no name is served on a missing verdict.
 *
 * The readers:
 *  - the DA release repository (`DaReleaseRepo`): `procurementDaPurchases`, `procurementDaPurchase`
 *    and `procurementDaTotals` party groups, and their MCP tools, all read through its snapshot;
 *  - the analysis records page of the direct-acquisition grain (`procurementRecords`, the v3
 *    source's `recordsFor`), whose buyer name is read from the same view: the source masks its
 *    rows after its snapshot (the connection released) and before its after-read publication
 *    check, by the buyer's STORED code (the page serves a buyer's code only when it is valid, its
 *    name whatever the status). The release repository masks inside its snapshot, before its own
 *    after-read check: the registry read then holds a second connection.
 *
 * A code is looked up as read, normalized (`normalizeCui`: no RO prefix, digits only) and without
 * leading zeros. A party with no code can not be looked up and is served as read: the registry rule
 * needs a code. A party that carries no name asks for no verdict, so a nameless answer does not
 * depend on the registry.
 */

import {
  MAX_SERVED_CUI_DIGITS,
  normalizeCui,
  withMaskedNames,
  type ApiError,
  type NaturalPersonFormRepo,
} from '@/modules/shared/index.js';

import type { DaReleaseReader, DaReleaseRepo } from './da-release-ports.js';
import type { DaPartyRecord, DaPurchaseRecord, DaTotalsGroupRecord } from './da-release.js';
import type { AnalysisRecordRow } from './ports.js';
import type { Result } from 'neverthrow';

type Mask = (name: string | null) => string | null;
type IsPerson = (code: string | null | undefined) => boolean;

/** The codes a party is looked up by: as read, normalized, and normalized without leading zeros. */
const codesOf = (code: string | null | undefined): string[] => {
  if (typeof code !== 'string' || code.trim() === '') return [];
  const normalized = normalizeCui(code);
  // Only an organization code (up to 10 digits) is read without padding: a longer one is a
  // personal-code shape, never shortened into another identifier.
  const unpadded =
    normalized !== null && normalized.length <= MAX_SERVED_CUI_DIGITS
      ? normalized.replace(/^0+/u, '')
      : '';
  return [
    ...new Set([
      code,
      ...(normalized === null ? [] : [normalized]),
      ...(unpadded === '' ? [] : [unpadded]),
    ]),
  ];
};

const personCode = (code: string | null | undefined, isPerson: IsPerson): boolean =>
  codesOf(code).some((one) => isPerson(one));

/** A party's codes to look up: none when it carries no name to serve. */
const partyCodes = (party: DaPartyRecord | null): string[] =>
  party === null || (party.name === null && (party.naming?.name ?? null) === null)
    ? []
    : codesOf(party.fiscalCode);

/** A party as served: a natural-person form's name, and its naming's name, masked. */
const servedParty = (
  party: DaPartyRecord | null,
  isPerson: IsPerson,
  mask: Mask
): DaPartyRecord | null => {
  if (party === null || !personCode(party.fiscalCode, isPerson)) return party;
  return {
    ...party,
    name: mask(party.name),
    ...(party.naming !== undefined && {
      naming: { ...party.naming, name: mask(party.naming.name) },
    }),
  };
};

const servedPurchases = (
  forms: NaturalPersonFormRepo,
  rows: readonly DaPurchaseRecord[]
): Promise<Result<readonly DaPurchaseRecord[], ApiError>> =>
  withMaskedNames(
    forms,
    rows,
    (row) => [...partyCodes(row.buyer), ...partyCodes(row.supplier)],
    (row, isPerson, mask) => ({
      ...row,
      buyer: servedParty(row.buyer, isPerson, mask),
      supplier: servedParty(row.supplier, isPerson, mask),
    })
  );

const servedGroups = (
  forms: NaturalPersonFormRepo,
  groups: readonly DaTotalsGroupRecord[]
): Promise<Result<readonly DaTotalsGroupRecord[], ApiError>> =>
  withMaskedNames(
    forms,
    groups,
    (group) => partyCodes(group.party),
    (group, isPerson, mask) => ({ ...group, party: servedParty(group.party, isPerson, mask) })
  );

/** A snapshot reader whose party names are served masked. */
const maskedReader = (reader: DaReleaseReader, forms: NaturalPersonFormRepo): DaReleaseReader => ({
  dataAsOf: () => reader.dataAsOf(),
  supplierPrivacyTable: () => reader.supplierPrivacyTable(),
  listPurchases: async (query) => {
    const read = await reader.listPurchases(query);
    if (read.isErr()) return read;
    const rows = await servedPurchases(forms, read.value.rows);
    return rows.map((served) => ({ ...read.value, rows: served }));
  },
  purchaseById: async (purchaseId) => {
    const read = await reader.purchaseById(purchaseId);
    if (read.isErr() || read.value === null) return read;
    const purchase = read.value;
    const rows = await servedPurchases(forms, [purchase]);
    return rows.map((served) => served[0] ?? purchase);
  },
  // Items carry no party.
  itemsOf: (purchaseId) => reader.itemsOf(purchaseId),
  totals: async (query) => {
    const read = await reader.totals(query);
    if (read.isErr()) return read;
    const groups = await servedGroups(forms, read.value.groups);
    return groups.map((served) => ({ ...read.value, groups: served }));
  },
});

/** The DA release repository with every party name as served. */
export const maskedDaReleaseRepo = (
  repo: DaReleaseRepo,
  forms: NaturalPersonFormRepo
): DaReleaseRepo => ({
  enabled: repo.enabled,
  snapshot: (read, options) =>
    repo.snapshot((reader) => read(maskedReader(reader, forms)), options),
});

/** A records row, with its buyer's stored code (the row serves it only when valid). */
export interface DaRecordRowToServe {
  readonly row: AnalysisRecordRow;
  readonly authorityCode: string | null;
}

/**
 * Records rows with the buyer's and the supplier's names as served: the buyer looked up by its
 * stored code (and the served one), the supplier by its served code (a supplier's name is served
 * only beside it).
 */
export const servedDaRecordRows = (
  forms: NaturalPersonFormRepo,
  rows: readonly DaRecordRowToServe[]
): Promise<Result<readonly AnalysisRecordRow[], ApiError>> =>
  withMaskedNames(
    forms,
    rows,
    ({ row, authorityCode }) => [
      ...(row.authorityName === null
        ? []
        : [...codesOf(authorityCode), ...codesOf(row.authorityCui)]),
      ...(row.supplierName === null ? [] : codesOf(row.supplierCui)),
    ],
    ({ row, authorityCode }, isPerson, mask) => ({
      authorityCode,
      row: {
        ...row,
        authorityName:
          personCode(authorityCode, isPerson) || personCode(row.authorityCui, isPerson)
            ? mask(row.authorityName)
            : row.authorityName,
        supplierName: personCode(row.supplierCui, isPerson)
          ? mask(row.supplierName)
          : row.supplierName,
      },
    })
  ).then((served) => served.map((items) => items.map((item) => item.row)));
