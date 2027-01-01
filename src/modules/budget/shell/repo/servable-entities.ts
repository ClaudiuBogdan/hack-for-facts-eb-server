/**
 * The identity rule (`publicEntityIdentitySql`) for reads that name an institution by code or by
 * name. A named code whose organisation may not be shown is asked as a code nobody has, as a
 * selection and as an exclusion. The codes are asked in a small read of their own, so the read of
 * the figures stays the statement it is; when that read fails it throws, and the caller answers
 * with an error. A total that names nobody keeps every amount and asks nothing here.
 */
import { sql, type RawBuilder } from 'kysely';

import { escapeLike, type FieldFilter, type FilterInput } from '@/modules/shared/index.js';

import { fieldOf, inValues } from './filter-helpers.js';
import { lineMayBeShown, publicEntityIdentitySql } from './legacy-entity-predicates.js';

import type { Db } from './budget-repo-shared.js';
import type {
  CleanExclude,
  LegacyAggregateQuery,
  PopulationScope,
} from '../../core/legacy-analytics/types.js';

/** Of these codes, the ones that may be shown; a code without an organisation row is one of them. */
export const readServableCodes = async (
  db: Db,
  codes: readonly string[]
): Promise<ReadonlySet<string>> => {
  const named = [...new Set(codes)];
  if (named.length === 0) return new Set();
  const { rows } = await sql<{ cui: string }>`
    select named.cui from unnest(${named}::text[]) named(cui)
    left join core.organizations o on o.cui = named.cui
    where ${publicEntityIdentitySql('named.cui')}`.execute(db);
  return new Set(rows.map((row) => row.cui));
};

/** A code beside a figure: itself when it may be shown, else null. */
export const servableOrNull = (
  code: string | null,
  servable: ReadonlySet<string>
): string | null => (code !== null && servable.has(code) ? code : null);

/** The institutions a name search finds and that may not be shown. */
const readWithheldByName = async (db: Db, name: string): Promise<readonly string[]> => {
  const { rows } = await sql<{ cui: string }>`
    select e.cui from core.public_entities e
    left join core.organizations o on o.cui = e.cui
    where e.name ilike ${'%' + escapeLike(name) + '%'}
      and (${publicEntityIdentitySql('e.cui')}) is not true`.execute(db);
  return rows.map((row) => row.cui);
};

/** Asked in place of a code that may not be shown: every stored code is digits, so it finds nobody. */
const NOBODY = 'none';

/** The code to ask. A map's request may hold a number where the type says text; both are one code. */
const askable =
  (servable: ReadonlySet<string>) =>
  (code: string | number): string =>
    servable.has(String(code)) ? String(code) : NOBODY;

/** The fields of an execution filter that name an institution or a main creditor by code. */
const CODE_FIELDS = ['entityCuis', 'excludeEntityCuis', 'mainCreditorCui'] as const;

type Fields = Readonly<Record<string, FieldFilter | undefined>>;

/** What a field names; the filter compares a number as its text. */
const namedIn = (field: FieldFilter | undefined): readonly string[] =>
  Object.values(field ?? {})
    .flat()
    .flatMap((value) =>
      typeof value === 'string' || typeof value === 'number' ? [String(value)] : []
    );

/** The codes these fields name. */
const codesIn = (fields: Fields): readonly string[] =>
  CODE_FIELDS.flatMap((key) => namedIn(fields[key]));

/** These fields with every named code passed through `change`. */
const mapCodes = (fields: Fields, change: (code: string | number) => string): Fields => {
  const one = <T>(value: T): T | string =>
    typeof value === 'string' || typeof value === 'number' ? change(value) : value;
  const next: Record<string, FieldFilter | undefined> = { ...fields };
  for (const key of CODE_FIELDS)
    if (next[key] !== undefined)
      next[key] = Object.fromEntries(
        Object.entries(next[key]).map(([op, value]) => [
          op,
          Array.isArray(value) ? value.map(one) : one(value),
        ])
      );
  return next;
};

/** An execution filter that names nobody who may not be shown, by code or by name. */
export const servableFactFilter = async (db: Db, filter: FilterInput): Promise<FilterInput> => {
  const { exclude = {}, ...selection } = filter;
  const selected = selection as Fields;
  const servable = await readServableCodes(db, [...codesIn(selected), ...codesIn(exclude)]);
  const name = fieldOf(filter, 'q')?.['contains'];
  const withheld = typeof name === 'string' ? await readWithheldByName(db, name) : [];
  const left = mapCodes(exclude, askable(servable));
  const leftOut = [...(inValues(left['excludeEntityCuis']) ?? []), ...withheld];
  return {
    ...mapCodes(selected, askable(servable)),
    // `in` is the only form an exclusion of institutions has.
    exclude: withheld.length === 0 ? left : { ...left, excludeEntityCuis: { in: leftOut } },
  } as FilterInput;
};

/** The part of the shared query of charts, maps and grouped tables that names institutions. */
type NamedCodes = Pick<LegacyAggregateQuery, 'entityCuis' | 'mainCreditorCui'> & {
  readonly exclude?: Pick<CleanExclude, 'entityCuis' | 'mainCreditorCui'>;
};

/** The same queries, naming nobody who may not be shown. Reports are asked with their lines. */
export const servableQueries = async <Q extends NamedCodes>(
  db: Db,
  queries: readonly Q[]
): Promise<readonly Q[]> => {
  const servable = await readServableCodes(
    db,
    queries.flatMap((q) =>
      [q.entityCuis, q.mainCreditorCui, q.exclude?.entityCuis, q.exclude?.mainCreditorCui].flatMap(
        (codes) => codes ?? []
      )
    )
  );
  const ask = askable(servable);
  const asked = <T extends NamedCodes>(q: T): T => ({
    ...q,
    ...(q.entityCuis !== undefined && { entityCuis: q.entityCuis.map(ask) }),
    ...(q.mainCreditorCui !== undefined && { mainCreditorCui: ask(q.mainCreditorCui) }),
  });
  return queries.map((q) => ({
    ...asked(q),
    ...(q.exclude !== undefined && { exclude: asked(q.exclude) }),
  }));
};

/** The population behind a per-capita figure names the same institutions as the figure. */
export const servableScope = async (db: Db, scope: PopulationScope): Promise<PopulationScope> => {
  if (scope.kind === 'entities') {
    const servable = await readServableCodes(db, scope.cuis);
    return { ...scope, cuis: scope.cuis.map(askable(servable)) };
  }
  if (scope.kind !== 'entityUnion') return scope;
  const [selection = scope.selection] = await servableQueries(db, [scope.selection]);
  return { ...scope, selection };
};

/**
 * The same rule for a filter by report, which selects one institution's lines without its code:
 * the reports of an institution that may not be shown are neither chosen nor left out. The class
 * is asked per line, and only for the lines of these reports. The rest of the filter comes back.
 */
export const servableReportFilter = (
  filter: FilterInput
): { readonly rest: FilterInput; readonly conditions: readonly RawBuilder<unknown>[] } => {
  const conditions = namedIn(fieldOf(filter, 'reportIds')).length === 0 ? [] : [lineMayBeShown()];
  const { reportIds: excluded, ...others } = filter.exclude ?? {};
  const reports = namedIn(excluded);
  if (reports.length === 0) return { rest: filter, conditions };
  return {
    rest: { ...filter, exclude: others },
    conditions: [
      ...conditions,
      sql`not (eli.report_id = any(${reports}::text[]) and ${lineMayBeShown()})`,
    ],
  };
};
