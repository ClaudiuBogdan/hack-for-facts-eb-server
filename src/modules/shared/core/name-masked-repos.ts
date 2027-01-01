/**
 * Shared Kernel — names served masked, at the port.
 *
 * `withMaskedNames` is the one helper every read that serves a name next to a
 * code goes through: the codes of the page, one read of their registry forms
 * (`NaturalPersonFormRepo`), and the rows of a natural-person form rewritten
 * by the caller's mapper. When the forms cannot be read the result is the
 * error: a page is never served on a missing answer.
 *
 * `maskedIdentityRepo` and `maskedFlowsRepo` apply it to the kernel's identity
 * and flows repositories. The kernel hands out only the wrapped ones, so every
 * caller, in every module and on every transport, gets the served names
 * without doing anything.
 */

import { err, ok, type Result } from 'neverthrow';

import { maskPersonName } from './person-name-mask.js';
import { asksForPerson } from './person-name-search.js';
import { resolveOrganization } from './resolve-organization.js';

import type { ApiError } from './errors.js';
import type { FlowsRepo, IdentityRepo, NaturalPersonFormRepo } from './ports.js';
import type { Organization, OrgNameMatch } from './types.js';

type Code = string | null | undefined;

/**
 * `rows` with the names of natural-person forms as served.
 *
 * @param codesOf the codes a row serves a name for
 * @param serve   the row as served; `isPerson(code)` says whether that code's
 *                name is masked, `mask` is the one mask
 */
export const withMaskedNames = async <T>(
  forms: NaturalPersonFormRepo,
  rows: readonly T[],
  codesOf: (row: T) => readonly Code[],
  serve: (row: T, isPerson: (code: Code) => boolean, mask: typeof maskPersonName) => T
): Promise<Result<readonly T[], ApiError>> => {
  const codes = [
    ...new Set(
      rows
        .flatMap(codesOf)
        .filter((code): code is string => typeof code === 'string' && code !== '')
    ),
  ];
  if (codes.length === 0) return ok(rows);
  const persons = await forms.naturalPersonCodes(codes);
  if (persons.isErr()) return err(persons.error);
  if (persons.value.size === 0) return ok(rows);
  const isPerson = (code: Code): boolean => typeof code === 'string' && persons.value.has(code);
  return ok(rows.map((row) => serve(row, isPerson, maskPersonName)));
};

/** A name field and the field that holds its code, on the same object. */
export interface NamePair {
  readonly code: string;
  readonly name: string;
}

/** A record of plain data: an object literal, or an object with no prototype (a driver's row). */
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** Calls `visit` with every record in `value`, at any depth (lists and map values too). Builds nothing. */
const eachObject = (value: unknown, visit: (object: Record<string, unknown>) => void): void => {
  if (Array.isArray(value)) {
    for (const item of value) eachObject(item, visit);
  } else if (value instanceof Map) {
    for (const item of value.values()) eachObject(item, visit);
  } else if (isPlainObject(value)) {
    visit(value);
    for (const item of Object.values(value)) eachObject(item, visit);
  }
};

/**
 * `value` with every record in it, at any depth, replaced by what `each` gives
 * for it. What is not a list, a map or a record (a date, a decimal, a class
 * instance) is passed on as it is, and so is every part nothing changed in.
 */
const mapObjects = (
  value: unknown,
  each: (object: Record<string, unknown>) => Record<string, unknown>
): unknown => {
  if (Array.isArray(value)) {
    const items = value.map((item) => mapObjects(item, each));
    return items.every((item, index) => item === value[index]) ? value : items;
  }
  if (value instanceof Map) {
    const entries = [...value].map(([key, item]) => [key, mapObjects(item, each)] as const);
    return entries.every(([key, item]) => item === value.get(key)) ? value : new Map(entries);
  }
  if (!isPlainObject(value)) return value;
  const own = each(value);
  const entries = Object.entries(own).map(([key, item]) => [key, mapObjects(item, each)] as const);
  if (own === value && entries.every(([key, item]) => item === value[key])) return value;
  return Object.fromEntries(entries);
};

/**
 * `value` with the names of natural-person forms as served, for an answer whose
 * names sit at any depth: in every plain object (inside lists and maps too), a
 * field named by a pair is masked when the code beside it is a natural-person
 * form. One read for the whole answer; the answer itself when it holds no name
 * beside a code. A name the mask leaves nothing of is served as null.
 */
export const withMaskedNamePairs = async <T>(
  forms: NaturalPersonFormRepo,
  value: T,
  pairs: readonly NamePair[]
): Promise<Result<T, ApiError>> => {
  const named = (object: Record<string, unknown>): NamePair[] =>
    pairs.filter(
      (pair) => typeof object[pair.code] === 'string' && typeof object[pair.name] === 'string'
    );
  const codes: Code[] = [];
  eachObject(value, (object) => {
    for (const pair of named(object)) codes.push(object[pair.code] as string);
  });
  const served = await withMaskedNames(
    forms,
    [value],
    () => codes,
    (whole, isPerson, mask) =>
      mapObjects(whole, (object) => {
        const masked = named(object).filter((pair) => isPerson(object[pair.code] as string));
        if (masked.length === 0) return object;
        const copy = { ...object };
        for (const pair of masked) copy[pair.name] = mask(object[pair.name] as string);
        return copy;
      }) as T
  );
  return served.map((values) => values[0] as T);
};

/**
 * The keys of an organization's `attrs` that are served for a natural-person
 * form: the keys the platform's loaders use for a category, a flag, an origin
 * label or an edition reference. The list is by key, and the value under a
 * listed key is served as stored. `source_name` is a name and is served
 * masked. A key that is not listed is not served, and neither is a listed key
 * whose value is an object or a list.
 */
const PERSON_FORM_ATTR_KEYS: readonly string[] = [
  'category',
  'entity_type',
  'is_uat',
  'minted',
  'minted_from',
  'ngo_first_source',
  'ngo_seen',
  'onrc_edition_id',
  'onrc_spine_plan_sha256',
  'source_name_origin',
];

const servedAttrs = (attrs: Record<string, unknown>): Record<string, unknown> => {
  const served: Record<string, unknown> = {};
  for (const key of PERSON_FORM_ATTR_KEYS) {
    const value = attrs[key];
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      served[key] = value;
    }
  }
  const sourceName = attrs['source_name'];
  const masked = typeof sourceName === 'string' ? maskPersonName(sourceName) : null;
  if (masked !== null) served['source_name'] = masked;
  return served;
};

/** A natural-person form's organization as served. Its code stands in when the mask leaves nothing. */
const servedOrganization = (organization: Organization): Organization => ({
  ...organization,
  name: maskPersonName(organization.name) ?? organization.cui ?? '',
  normalizedName: maskPersonName(organization.normalizedName),
  attrs: servedAttrs(organization.attrs),
});

const servedMatch = (match: OrgNameMatch): OrgNameMatch => ({
  ...match,
  name: maskPersonName(match.name) ?? match.cui ?? '',
  normalizedName: maskPersonName(match.normalizedName),
});

const organizations = (
  forms: NaturalPersonFormRepo,
  rows: readonly Organization[]
): Promise<Result<readonly Organization[], ApiError>> =>
  withMaskedNames(
    forms,
    rows,
    (row) => [row.cui],
    (row, isPerson) => (isPerson(row.cui) ? servedOrganization(row) : row)
  );

/** The identity repository with every organization name as served. */
export const maskedIdentityRepo = (
  inner: IdentityRepo,
  forms: NaturalPersonFormRepo
): IdentityRepo => {
  const one = async (
    read: Result<Organization | null, ApiError>
  ): Promise<Result<Organization | null, ApiError>> => {
    if (read.isErr() || read.value === null) return read;
    const served = await organizations(forms, [read.value]);
    return served.map((rows) => rows[0] ?? null);
  };
  const repo: IdentityRepo = {
    findByCui: async (cui) => one(await inner.findByCui(cui)),
    findByOrgId: async (orgId) => one(await inner.findByOrgId(orgId)),
    findManyByCui: async (cuis) => {
      const read = await inner.findManyByCui(cuis);
      if (read.isErr()) return read;
      const entries = [...read.value.entries()];
      const served = await organizations(
        forms,
        entries.map(([, organization]) => organization)
      );
      return served.map(
        (rows) =>
          new Map(entries.map(([cui, organization], index) => [cui, rows[index] ?? organization]))
      );
    },
    getIdentifiers: (orgId) => inner.getIdentifiers(orgId),
    // A masked name that the search does not name in full is absent, before the matches are cut.
    searchByName: async (q, limit) => {
      const read = await inner.searchByName(q, Number.MAX_SAFE_INTEGER);
      if (read.isErr()) return read;
      const served = await withMaskedNames<OrgNameMatch | null>(
        forms,
        read.value,
        (row) => [row?.cui],
        (row, isPerson) => {
          if (row === null || !isPerson(row.cui)) return row;
          return asksForPerson(q, row.cui, row.name) ? servedMatch(row) : null;
        }
      );
      return served.map((rows) => rows.filter((row) => row !== null).slice(0, limit));
    },
    resolve: (cuiOrName) => resolveOrganization(repo, cuiOrName),
    territoryForCui: (cui) => inner.territoryForCui(cui),
  };
  return repo;
};

/** The flows repository with every party name as served, each by the party's own code. */
export const maskedFlowsRepo = (inner: FlowsRepo, forms: NaturalPersonFormRepo): FlowsRepo => ({
  getFlowSummary: (cui, direction, includeYearBreakdown, options) =>
    inner.getFlowSummary(cui, direction, includeYearBreakdown, options),
  aggregateFlows: (groupBy, filters) => inner.aggregateFlows(groupBy, filters),
  getTopCounterparties: async (cui, direction, limit, options) => {
    const read = await inner.getTopCounterparties(cui, direction, limit, options);
    if (read.isErr()) return read;
    return withMaskedNames(
      forms,
      read.value,
      (row) => [row.cui],
      (row, isPerson, mask) => (isPerson(row.cui) ? { ...row, name: mask(row.name) } : row)
    );
  },
  getIncomingMoney: async (cui, limit, options) => {
    const read = await inner.getIncomingMoney(cui, limit, options);
    if (read.isErr()) return read;
    const served = await withMaskedNames(
      forms,
      read.value.topPayers,
      (row) => [row.cui],
      (row, isPerson, mask) => (isPerson(row.cui) ? { ...row, name: mask(row.name) } : row)
    );
    return served.map((payers) => ({ ...read.value, topPayers: payers }));
  },
  listFlows: async (cui, options) => {
    const read = await inner.listFlows(cui, options);
    if (read.isErr()) return read;
    const page = read.value;
    const served = await withMaskedNames(
      forms,
      page.items,
      (row) => [row.payerCui, row.payeeCui],
      (row, isPerson, mask) => ({
        ...row,
        payerName: isPerson(row.payerCui) ? mask(row.payerName) : row.payerName,
        payeeName: isPerson(row.payeeCui) ? mask(row.payeeName) : row.payeeName,
      })
    );
    return served.map((items) => ({ ...page, items }));
  },
  getCounterpartyNetwork: async (cui, depth, limit, options) => {
    const read = await inner.getCounterpartyNetwork(cui, depth, limit, options);
    if (read.isErr()) return read;
    const network = read.value;
    const served = await withMaskedNames(
      forms,
      network.nodes,
      (node) => [node.cui],
      (node, isPerson, mask) =>
        isPerson(node.cui) ? { ...node, name: mask(node.name) ?? node.cui } : node
    );
    return served.map((nodes) => ({ ...network, nodes }));
  },
});
