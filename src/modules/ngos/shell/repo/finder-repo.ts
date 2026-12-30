import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { sql, type Kysely } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  buildNextCursor,
  databaseError,
  decodeCursor,
  fhashFor,
  filterHash,
  invalidInput,
  serviceUnavailable,
  timeoutError,
  toConditionBuilders,
  type ApiError,
  type ProdDatabase,
} from '@/modules/shared/index.js';

import { mapRegistrySnapshot, withRegistrySnapshot } from './registry-repo.js';
import {
  NGO_FINDER_WORDS,
  ngoFinderFilterSpec,
  type NgoFinderCount,
  type NgoFinderList,
  type NgoFinderPage,
  type NgoFinderQuestion,
  type NgoFinderRepository,
  type NgoFinderRow,
} from '../../core/finder.js';

import type { NgoPublicSnapshotRow } from '../db/schema.js';

const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const word = <const T extends readonly string[]>(words: T) =>
  Type.Unsafe<T[number]>(Type.Union(words.map((value) => Type.Literal(value))));
const text = nullable(Type.String());
const year = Type.Integer({ minimum: 1990, maximum: 2100 });
const ActivitySchema = word(NGO_FINDER_WORDS.NgoFinderActivity);

/** The row as the statement below names it. A word outside the lists fails the read. */
const RowSchema = Type.Object(
  {
    id: Type.String(),
    sortNumber: Type.Integer({ minimum: 1 }),
    registryNumber: Type.String(),
    registrationDate: text,
    name: text,
    nameWithheld: Type.Boolean(),
    category: text,
    status: text,
    publicUtility: nullable(Type.Boolean()),
    countyCode: text,
    county: text,
    locality: text,
    cui: text,
    entryCount: Type.Integer({ minimum: 1 }),
    conflicts: Type.Array(word(NGO_FINDER_WORDS.NgoFinderConflict)),
    statementState: word(NGO_FINDER_WORDS.NgoFinderStatementState),
    income: Type.Array(
      Type.Object({
        fiscalYear: year,
        amount: nullable(Type.String({ pattern: '^-?[0-9]+$' })),
        suspected: nullable(Type.Boolean()),
        sourceUrl: text,
        sourceRowNumber: Type.Integer({ minimum: 1 }),
      }),
      { maxItems: 3 }
    ),
    incomeTrend: nullable(word(NGO_FINDER_WORDS.NgoFinderTrend)),
    activity: ActivitySchema,
    activityReason: nullable(word(NGO_FINDER_WORDS.NgoFinderReason)),
    signals: Type.Array(
      Type.Object({
        kind: word(NGO_FINDER_WORDS.NgoFinderSignalKind),
        value: word(NGO_FINDER_WORDS.NgoFinderSignalValue),
        fiscalYear: nullable(year),
        asOf: text,
        source: word(NGO_FINDER_WORDS.NgoFinderSource),
        sourceUrl: text,
      }),
      { minItems: 4, maxItems: 4 }
    ),
    relation: nullable(word(NGO_FINDER_WORDS.NgoFinderRelation)),
    outOfFocus: nullable(word(NGO_FINDER_WORDS.NgoFinderOutOfFocus)),
  },
  { additionalProperties: false }
);
const RowsSchema = Type.Array(RowSchema);

const COLUMNS = sql`
  a.organization_key as "id", a.sort_number as "sortNumber",
  a.registry_number as "registryNumber", a.registration_date::text as "registrationDate",
  a.organization_name as "name", a.name_withheld as "nameWithheld", a.entity_kind as "category",
  a.source_registry_status as "status", a.source_reports_public_utility as "publicUtility",
  a.county_code as "countyCode", a.county, a.locality, a.organization_cui as "cui",
  a.entry_count as "entryCount", a.conflicts, a.statement_state as "statementState", a.income,
  a.income_trend as "incomeTrend", a.activity, a.activity_reason as "activityReason", a.signals,
  a.relation, a.out_of_focus as "outOfFocus"`;

const notPublished = () =>
  serviceUnavailable('The NGO finder has no published data yet.', 'no_data');
const notAsAgreed = () =>
  databaseError('NGO finder data does not match its agreed fields and words.');
/** A relation that is not there, not granted yet, or created and never refreshed. */
const NOT_READABLE = new Set<unknown>(['42P01', '42501', '55000']);
const readError = (error: unknown): ApiError => {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : null;
  if (NOT_READABLE.has(code)) return notPublished();
  if (code === '57014') return timeoutError('NGO finder read timed out');
  return databaseError('NGO finder read failed', error);
};

/** The edition and the loaded years that stand in the rows themselves. */
const readEdition = async (trx: Kysely<ProdDatabase>) => {
  const { rows } = await sql<NgoPublicSnapshotRow & { loaded_years: number[] }>`
    select s.source_snapshot_id, s.row_count, s.is_current, s.source_url, s.coverage_basis,
      s.national_completeness, s.privacy_class, s.refresh_overdue,
      s.captured_at::text as captured_at, s.loaded_at::text as loaded_at,
      s.accepted_at::text as accepted_at,
      s.source_declared_snapshot_date::text as source_declared_snapshot_date, e.loaded_years
    from (select a.source_snapshot_id, a.loaded_years from ngo.registry_activity a
      where a.privacy_class = 'public' limit 1) e
    join ngo.rnong_public_snapshots s using (source_snapshot_id)
    where s.privacy_class = 'public'`.execute(trx);
  return rows[0];
};

type Condition = ReturnType<typeof sql>;
interface Conditions {
  readonly others: Condition;
  readonly county: Condition | null;
  readonly focus: Condition;
}
const conditionsOf = (request: NgoFinderQuestion): Result<Conditions, ApiError> => {
  const code = request.filter['countyCode']?.['eq'];
  return toConditionBuilders(ngoFinderFilterSpec, request.filter).map((conditions) => ({
    others: sql.join([sql`a.privacy_class = 'public'`, ...conditions], sql` and `),
    county:
      typeof code !== 'string'
        ? null
        : request.includeNeighbours
          ? sql`(a.county_code = ${code} or a.county_code in (
              select n.neighbour_code from core.county_neighbours n where n.county_code = ${code}))`
          : sql`a.county_code = ${code}`,
    focus: request.hideOutOfFocus ? sql`a.out_of_focus is null` : sql`true`,
  }));
};

const readApprovedCodes = async (trx: Kysely<ProdDatabase>): Promise<ReadonlySet<string>> => {
  const { rows } = await sql<{ cui: string }>`select a.organization_cui as cui
    from ngo.registry_activity a
    where a.privacy_class = 'public' and not a.name_withheld
      and a.organization_cui is not null`.execute(trx);
  return new Set(rows.map(({ cui }) => cui));
};
/**
 * The finder's rows, each with its group out of focus and its relation to the user's own list.
 * The groups stand in a second relation, which is refreshed together with the first. Of the list,
 * only codes that stand in the finder are given to the statement. They are looked up and not
 * joined, because half of the rows have no code, and a hash join puts those into one bucket.
 */
const relatedRows = async (
  trx: Kysely<ProdDatabase>,
  ownList: NgoFinderQuestion['ownList']
): Promise<Condition> => {
  const withRelation = (relation: Condition): Condition => sql`(
    select r.*, f.out_of_focus, ${relation} as relation from ngo.registry_activity r
    left join ngo.registry_out_of_focus f
      on f.organization_key = r.organization_key and f.privacy_class = 'public') a`;
  if (ownList === undefined) return withRelation(sql`null::text`);
  const approved = await readApprovedCodes(trx);
  const groups = Object.fromEntries(
    ownList.flatMap((codes, place) =>
      codes
        .filter((code) => approved.has(code))
        .map((code) => [code, NGO_FINDER_WORDS.NgoFinderRelation[place]])
    )
  );
  return withRelation(
    sql`coalesce(${JSON.stringify(groups)}::jsonb ->> r.organization_cui, 'none')`
  );
};

interface CountRow {
  readonly dimension: 'all' | keyof NgoFinderPage['counts'];
  readonly value: string | null;
  readonly count: string;
  readonly unclear_county: string;
  readonly without_code: string;
  readonly out_of_focus: string;
  readonly broken: boolean | null;
}
/**
 * Total and counts in one scan; an unclear county and the rows out of focus are counted beside
 * their conditions. The
 * scan passes every row the filter finds, so it also finds a withheld name that still carries
 * what would identify the organization, on this page or not.
 */
const readCounts = async ({
  trx,
  from,
  others,
  county,
  withList,
  focus,
}: Read): Promise<
  Result<
    Pick<
      NgoFinderPage,
      'totalCount' | 'unclearCountyCount' | 'withoutCodeCount' | 'outOfFocusCount' | 'counts'
    >,
    ApiError
  >
> => {
  const inCounty = county ?? sql`true`;
  const { rows } = await sql<CountRow>`
    select case grouping(
          a.county_code, a.entity_kind, a.source_registry_status, a.activity, a.relation)
        when 15 then 'county' when 23 then 'category' when 27 then 'status'
        when 29 then 'activity' when 30 then 'relation' else 'all' end as dimension,
      coalesce(
        a.county_code, a.entity_kind, a.source_registry_status, a.activity, a.relation) as value,
      count(*) filter (where ${inCounty} and ${focus}) as count,
      count(*) filter (where ${inCounty} and ${focus} and a.organization_cui is null) as without_code,
      count(*) filter (where a.county_code is null and ${focus}) as unclear_county,
      count(*) filter (where ${inCounty} and a.out_of_focus is not null) as out_of_focus,
      bool_or(a.name_withheld and (a.organization_cui is not null or a.normalized_name is not null
        or a.band_income is not null or a.income_trend is not null
        or a.income <> '[]'::jsonb)) as broken
    from ${from}
    where ${others}
    group by grouping sets ((), (a.county_code), (a.entity_kind), (a.source_registry_status),
      (a.activity), (a.relation))
    order by count desc, value nulls last`.execute(trx);
  const all = rows.find((row) => row.dimension === 'all');
  const by = (dimension: CountRow['dimension']): NgoFinderCount[] =>
    rows
      .filter((row) => row.dimension === dimension && row.count !== '0')
      .map((row) => ({ value: row.value, count: Number(row.count) }));
  const activity = by('activity');
  if (all?.broken === true || !activity.every(({ value }) => Value.Check(ActivitySchema, value)))
    return err(notAsAgreed());
  return ok({
    totalCount: Number(all?.count ?? 0),
    unclearCountyCount: county === null ? null : Number(all?.unclear_county ?? 0),
    withoutCodeCount: Number(all?.without_code ?? 0),
    outOfFocusCount: Number(all?.out_of_focus ?? 0),
    counts: {
      county: by('county'),
      category: by('category'),
      status: by('status'),
      activity,
      relation: withList ? by('relation') : null,
    },
  });
};

const checkedRows = (rows: unknown): Result<Static<typeof RowsSchema>, ApiError> =>
  Value.Check(RowsSchema, rows) ? ok(rows) : err(notAsAgreed());

/** One view of the data for all reads of an answer. */
interface Read extends Conditions {
  readonly trx: Kysely<ProdDatabase>;
  readonly edition: NonNullable<Awaited<ReturnType<typeof readEdition>>>;
  readonly from: Condition;
  readonly withList: boolean;
}
const answer = async <T>(
  db: Kysely<ProdDatabase>,
  question: NgoFinderQuestion,
  read: (context: Read) => Promise<Result<T, ApiError>>
): Promise<Result<T, ApiError>> => {
  const conditions = conditionsOf(question);
  if (conditions.isErr()) return err(conditions.error);
  try {
    return await withRegistrySnapshot(db, async (trx) => {
      const edition = await readEdition(trx);
      if (edition === undefined) return err(notPublished());
      const from = await relatedRows(trx, question.ownList);
      const withList = question.ownList !== undefined;
      return await read({ trx, edition, from, withList, ...conditions.value });
    });
  } catch (error) {
    return err(readError(error));
  }
};
const readRows = async (
  { trx, from, others, county, focus }: Read,
  after: number,
  limit: number
): Promise<Result<NgoFinderRow[], ApiError>> => {
  const { rows } = await sql<NgoFinderRow>`select ${COLUMNS} from ${from}
    where ${others} and ${county ?? sql`true`} and ${focus}
      and a.sort_number > ${after}
    order by a.sort_number limit ${limit}`.execute(trx);
  return checkedRows(rows);
};

export const makeNgoFinderRepo = (db: Kysely<ProdDatabase>): NgoFinderRepository => ({
  page: (request) =>
    answer<NgoFinderPage>(db, request, async (read) => {
      const { edition } = read;
      const cursor = {
        sort: ngoFinderFilterSpec.sort.default,
        dir: 'asc' as const,
        fhash: filterHash(
          [
            edition.source_snapshot_id,
            request.includeNeighbours,
            request.hideOutOfFocus,
            fhashFor(ngoFinderFilterSpec, request.filter),
          ].join(':')
        ),
      };
      let last = 0;
      if (request.after !== undefined) {
        const decoded = decodeCursor(request.after, cursor);
        if (decoded.isErr()) return err(decoded.error);
        last = Number(decoded.value.keys[0]);
        if (!Number.isInteger(last))
          return err(invalidInput('malformed cursor; restart pagination', 'cursor'));
      }
      const rows = await readRows(read, last, request.first + 1);
      if (rows.isErr()) return err(rows.error);
      const counts = await readCounts(read);
      if (counts.isErr()) return err(counts.error);
      return ok({
        edges: rows.value.slice(0, request.first).map((node) => ({
          node,
          cursor: buildNextCursor({ ...cursor, lastKeys: [node.sortNumber] }),
        })),
        hasNext: rows.value.length > request.first,
        ...counts.value,
        loadedYears: edition.loaded_years,
        snapshot: mapRegistrySnapshot(edition),
      });
    }),
  approvedCodes: () =>
    answer(db, { filter: {}, includeNeighbours: false, hideOutOfFocus: false }, async ({ trx }) =>
      ok(await readApprovedCodes(trx))
    ),
  all: (question, limit) =>
    answer<NgoFinderList>(db, question, async (read) => {
      const counts = await readCounts(read);
      if (counts.isErr()) return err(counts.error);
      const { totalCount, outOfFocusCount } = counts.value;
      const rows = totalCount > limit ? ok([]) : await readRows(read, 0, limit);
      return rows.map((all) => ({
        totalCount,
        outOfFocusCount,
        rows: all,
        loadedYears: read.edition.loaded_years,
        snapshot: mapRegistrySnapshot(read.edition),
      }));
    }),
});
