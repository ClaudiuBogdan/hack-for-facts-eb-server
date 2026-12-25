/**
 * Judicial module — cases repo (plan 08 §4). Reads `justice.cases` (+ a bounded
 * join to `justice.courts` for the `courtLevel` virtual + aggregate).
 * `justice.cases` has no name column. While `PARTY_NAMES_PUBLISHED` is false
 * `object` is neither read out nor searchable (JUST-9Q9C; `CASE_OBJECT`,
 * `prepareCaseFilter`).
 *
 * BOUNDING RULE (§7.1): the case list + aggregate REQUIRE a court/period bound
 * (institutionCode | courtLevel | year* | modified*). An unbounded request over
 * the 6.16M-row table is `InvalidInput`. The `courtLevel` and `year` filter fields
 * are VIRTUAL (no native column) — the repo compiles them here.
 *
 * TIMESTAMPS (A1): the stored `timestamptz` columns are unrestricted (BC, expanded
 * years, ±infinity are all legal), so nothing here converts them through a JS
 * Date. Display text is rendered in SQL; the cursor carries a separate EXACT
 * value (full microseconds, explicit era, ±infinity) that casts back to the
 * identical native timestamp, built by this repo from each returned row.
 *
 * INPUTS (A3): the filter is normalized and validated ONCE (`prepareCaseFilter`)
 * and that one object feeds the bounding rule, the cursor filter identity, the
 * kernel composer and the virtual compilers. The year virtual is an intersected
 * interval compiled once; the direct case id is range-checked before SQL.
 */

import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import { decodeOpaqueJson } from '@/common/canonical-json/index.js';
import {
  buildNextCursor,
  canonicalizeFilters,
  createCache,
  databaseError,
  decodeCursor,
  fhashFor,
  invalidInput,
  toConditionBuilders,
  type ApiError,
  type CursorPage,
  type FilterInput,
  type ProdDatabase,
} from '@/modules/shared/index.js';

import { PARTY_NAMES_PUBLISHED } from './constants.js';
import {
  checkVirtualFields,
  clampLimit,
  composeWhere,
  fieldOf,
  hasRangeBound,
  inStrings,
  keysetCursor,
  normalizeJudicialFilter,
  yearInterval,
  yearIntervalSql,
  type YearInterval,
} from './filter-helpers.js';
import { exactTimestampText, sessionDateDisplay, utcTimestampDisplay } from './temporal-sql.js';
import {
  isJudicialAggregateGroupBy,
  isJudicialDirectId,
  sourceOpenedAtBasisFor,
  type JudicialAggregateGroupBy,
  type JudicialAggregateGroup,
  type JudicialAsOf,
  type JudicialCase,
  type JudicialCaseAggregate,
  type JudicialCursorItem,
} from '../../core/types.js';
import { judicialCasesSpec } from '../filters/judicial.spec.js';

import type { CaseAggregateOptions, CaseListOptions, JudicialCaseRepo } from '../../core/ports.js';

type Db = Kysely<ProdDatabase>;

const MAX_LIST = 50;
const AGG_GROUP_CAP = 500;

/** How many counts each process keeps, and for how long at most. */
const KEPT_COUNTS = 500;
const KEPT_COUNTS_MS = 24 * 60 * 60_000;
/**
 * Names the state of `justice.cases`: a load commits its receipt together with its rows. A change
 * to `justice.courts` leaves no receipt; the counts show it after the next load of cases, or
 * after a day.
 */
const CASES_STATE = sql`(select max(r.run_id)::text from etl.load_runs r
  where r.target_table = 'justice.cases' and r.status = 'succeeded')`;

/** Null without a receipt, the log, or the right to read it: then no count is kept. */
export const readCasesState = async (db: Db): Promise<string | null> => {
  try {
    const read = await sql<{ state: string | null }>`select ${CASES_STATE} as state`.execute(db);
    return read.rows[0]?.state ?? null;
  } catch {
    return null;
  }
};

/**
 * JUST-9Q9C: while `PARTY_NAMES_PUBLISHED` is false the stored object text is
 * not read out of the database: every case read selects a null in its place.
 */
const CASE_OBJECT = PARTY_NAMES_PUBLISHED ? sql`c.object` : sql`null::text as object`;

const CASE_SELECT = sql`
  c.case_id::text as case_id, c.source_slug, c.institution_code, c.case_number,
  c.case_number_old, c.department, c.category, c.category_name, c.stage, c.stage_name,
  ${CASE_OBJECT}, ${sessionDateDisplay(sql`c.source_opened_at`)} as source_opened_at,
  ${utcTimestampDisplay(sql`c.latest_source_modified_at`)} as latest_source_modified_at
`;

interface CaseRow {
  case_id: string;
  source_slug: string;
  institution_code: string;
  case_number: string;
  case_number_old: string | null;
  department: string | null;
  category: string | null;
  category_name: string | null;
  stage: string | null;
  stage_name: string | null;
  object: string | null;
  source_opened_at: string | null;
  latest_source_modified_at: string | null;
}

/** A list row: the case plus its exact sort value (cursor only; never on the node). */
interface CaseListRow extends CaseRow {
  sort_key: string | null;
}

const mapCase = (r: CaseRow): JudicialCase => ({
  caseId: r.case_id,
  sourceSlug: r.source_slug,
  institutionCode: r.institution_code,
  caseNumber: r.case_number,
  caseNumberOld: r.case_number_old,
  department: r.department,
  category: r.category,
  categoryName: r.category_name,
  stage: r.stage,
  stageName: r.stage_name,
  // JUST-9Q9C: never served while party names are unpublished, whatever the row holds.
  object: PARTY_NAMES_PUBLISHED ? r.object : null,
  sourceOpenedAt: r.source_opened_at,
  sourceOpenedAtBasis: sourceOpenedAtBasisFor(r.source_slug),
  latestSourceModifiedAt: r.latest_source_modified_at,
});

/** The native timestamptz column behind each named case sort (ordering + keyset). */
const SORT_EXPR: Record<'modifiedAt' | 'openedAt', RawBuilder<unknown>> = {
  modifiedAt: sql`c.latest_source_modified_at`,
  openedAt: sql`c.source_opened_at`,
};

// ── cursor identity + validation ───────────────────────────────────────────────

/**
 * Module-local case-cursor format tag, folded into the filter identity. Earlier
 * case cursors carried a lossy date/millisecond display value, so they all fail
 * the identity check → typed InvalidInput "restart pagination" (a one-time
 * restart). The kernel envelope version stays 1.
 */
const CASE_CURSOR_FORMAT = 'judicial_cases:cursor-v2';
/**
 * Module-local case-FILTER semantics version (A3). Compound year filters now
 * intersect (a pre-A3 `{eq:2024,gte:2020}` meant 2020-2024), so a pre-A3 token
 * could resume at the wrong position: its identity no longer matches and it
 * gets the same typed restart (a deliberate one-time case-list restart). The
 * hash is taken over the SAME normalized filter the SQL uses.
 */
const CASE_FILTER_SEMANTICS = 'filters-a3';
const caseCursorFhash = (filter: FilterInput): string =>
  `${CASE_CURSOR_FORMAT}:${CASE_FILTER_SEMANTICS}:${fhashFor(judicialCasesSpec, filter)}`;

const malformedCursor = (): ApiError =>
  invalidInput('malformed cursor; restart pagination', 'cursor');

const ONE_STRING_KEY = Type.Object({ keys: Type.Tuple([Type.String()]) });
const TWO_STRING_KEYS = Type.Object({ keys: Type.Tuple([Type.String(), Type.String()]) });

type KeyCheck = (key: string) => boolean;

/**
 * Decode a judicial cursor, rejecting anything non-canonical BEFORE any SQL:
 * (1) safe base64url-JSON decode; (2) the ORIGINAL keys are exactly one/two JSON
 * strings (the kernel decoder coerces keys with String(), which would admit
 * nulls, objects, or numbers already rounded past 2^53); (3) the unchanged kernel
 * envelope + sort/dir/filter-identity check; (4) every key passes its canonical
 * check. Every failure is InvalidInput with restart guidance.
 */
export const decodeJudicialCursor = (
  raw: string,
  expected: { sort: string; dir: 'asc' | 'desc'; fhash: string },
  checks: readonly [KeyCheck] | readonly [KeyCheck, KeyCheck]
): Result<readonly string[], ApiError> => {
  const decoded = decodeOpaqueJson(raw);
  if (decoded.isErr()) return err(malformedCursor());
  const shape = checks.length === 1 ? ONE_STRING_KEY : TWO_STRING_KEYS;
  if (!Value.Check(shape, decoded.value)) return err(malformedCursor());
  const envelope = decodeCursor(raw, expected);
  if (envelope.isErr()) return err(envelope.error);
  const keys = envelope.value.keys;
  if (keys.length !== checks.length) return err(malformedCursor());
  for (const [index, check] of checks.entries()) {
    if (!check(keys[index] ?? '')) return err(malformedCursor());
  }
  return ok(keys);
};

const BIGINT_TEXT_RE = /^(?:0|-?[1-9][0-9]{0,18})$/u;
const BIGINT_MIN = -(2n ** 63n);
const BIGINT_MAX = 2n ** 63n - 1n;

/** Canonical signed-bigint text (no `-0`, no leading zeros), range-checked without Number. */
export const isCanonicalBigintText = (text: string): boolean => {
  if (!BIGINT_TEXT_RE.test(text)) return false;
  const value = BigInt(text);
  return value >= BIGINT_MIN && value <= BIGINT_MAX;
};

// PostgreSQL's finite timestamptz range, pinned on Zeus PG 18.4
// (api-temporal-boundary-qualification.json): 4714-11-24 00:00:00 BC through
// 294276-12-31 23:59:59.999999 AD; year 0 does not exist.
const MIN_BC_YEAR = 4714;
const MIN_BC_MONTH = 11;
const MIN_BC_DAY = 24;
const MAX_AD_YEAR = 294_276;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const EXACT_TIMESTAMP_RE =
  /^(?<year>[0-9]{4,6})-(?<month>[0-9]{2})-(?<day>[0-9]{2})T(?<hour>[0-9]{2}):(?<minute>[0-9]{2}):(?<second>[0-9]{2})\.[0-9]{6}\+00 (?<era>AD|BC)$/u;

/** Proleptic Gregorian leap rule on the astronomical year (1 BC = year 0). */
const isLeapYear = (astronomicalYear: number): boolean =>
  astronomicalYear % 4 === 0 && (astronomicalYear % 100 !== 0 || astronomicalYear % 400 === 0);

/**
 * A case cursor sort key: '' (NULL), `infinity`, `-infinity`, or EXACTLY the
 * spelling `exactTimestampText` emits for a finite value — canonical year
 * (4 digits, or 5–6 without a leading zero), a real calendar date and time,
 * six fractional digits, `+00`, an explicit era, inside PostgreSQL's range.
 */
export const isCaseSortKey = (text: string): boolean => {
  if (text === '' || text === 'infinity' || text === '-infinity') return true;
  const groups = EXACT_TIMESTAMP_RE.exec(text)?.groups;
  if (groups === undefined) return false;
  const field = (name: string): number => Number.parseInt(groups[name] ?? '', 10);
  const yearText = groups['year'] ?? '';
  if (yearText.length > 4 && yearText.startsWith('0')) return false;
  const year = field('year');
  const bc = groups['era'] === 'BC';
  if (year < 1 || year > (bc ? MIN_BC_YEAR : MAX_AD_YEAR)) return false;
  const month = field('month');
  const day = field('day');
  const monthDays = DAYS_IN_MONTH[month - 1];
  if (monthDays === undefined) return false;
  const leapDay = month === 2 && isLeapYear(bc ? 1 - year : year) ? 1 : 0;
  if (day < 1 || day > monthDays + leapDay) return false;
  if (
    bc &&
    year === MIN_BC_YEAR &&
    (month < MIN_BC_MONTH || (month === MIN_BC_MONTH && day < MIN_BC_DAY))
  ) {
    return false;
  }
  return field('hour') <= 23 && field('minute') <= 59 && field('second') <= 59;
};

const CASE_OBJECT_SEARCH_REFUSED =
  'q is not available: the case object text is not published and cannot be searched';

/** A normalized, validated case filter plus its ONE compiled year interval. */
interface PreparedCaseFilter {
  readonly filter: FilterInput;
  readonly year: YearInterval | null;
}

/**
 * Normalize + validate a case filter before bounding, hashing or SQL: null is
 * absent at optional positions, shapes are checked, the virtual court level and
 * year values are validated, and the year operands are intersected once.
 */
const prepareCaseFilter = (raw: unknown): Result<PreparedCaseFilter, ApiError> => {
  const normalized = normalizeJudicialFilter(judicialCasesSpec, raw);
  if (normalized.isErr()) return err(normalized.error);
  // JUST-9Q9C: while the object text is unpublished it is not searchable
  // either, on the list or on the aggregate. The message is fixed: it never
  // repeats the query. A null `q` is absent.
  if (!PARTY_NAMES_PUBLISHED && fieldOf(normalized.value, 'q') !== undefined) {
    return err(invalidInput(CASE_OBJECT_SEARCH_REFUSED, 'q'));
  }
  const virtual = checkVirtualFields(judicialCasesSpec, normalized.value);
  if (virtual.isErr()) return err(virtual.error);
  const year = yearInterval(fieldOf(normalized.value, 'year'));
  if (year.isErr()) return err(year.error);
  return ok({ filter: normalized.value, year: year.value });
};

/**
 * Compile the `courtLevel` virtual into an `institution_code IN (subquery)` over
 * justice.courts (bounded by the small court reference). Returns null when absent.
 */
const courtLevelCond = (input: FilterInput): RawBuilder<unknown> | null => {
  const levels = inStrings(fieldOf(input, 'courtLevel'));
  if (levels === undefined) return null;
  if (levels.length === 0) return sql`false`; // explicit empty IN → match nothing
  return sql`c.institution_code in (select co.institution_code from justice.courts co where co.court_level in (${sql.join(
    levels.map((l) => sql`${l}`),
    sql`, `
  )}))`;
};

/**
 * True if the filter carries a REAL court/period bound (the §7.1 rule). An empty
 * value (`courtLevel:{in:[]}`, `year:{between:{}}`, `modified:{between:{}}`) does
 * NOT count — it compiles to no predicate, so it must not masquerade as a bound
 * (codex P1). A present year interval counts even when it is contradictory (it
 * then matches nothing).
 */
const hasBound = (prepared: PreparedCaseFilter): boolean => {
  const inst = inStrings(fieldOf(prepared.filter, 'institutionCode'));
  if (inst !== undefined && inst.length > 0) return true;
  const levels = inStrings(fieldOf(prepared.filter, 'courtLevel'));
  if (levels !== undefined && levels.length > 0) return true;
  if (prepared.year !== null) return true;
  if (hasRangeBound(fieldOf(prepared.filter, 'modified'))) return true;
  return false;
};

/** Build the full WHERE: kernel-composed (non-virtual) + the two virtual conditions. */
const buildCaseConditions = (
  prepared: PreparedCaseFilter
): Result<RawBuilder<unknown>[], ApiError> => {
  const built = toConditionBuilders(judicialCasesSpec, prepared.filter);
  if (built.isErr()) return err(built.error);
  const conds: RawBuilder<unknown>[] = [...built.value];
  const lvl = courtLevelCond(prepared.filter);
  if (lvl !== null) conds.push(lvl);
  if (prepared.year !== null) conds.push(yearIntervalSql(sql`c.source_opened_at`, prepared.year));
  return ok(conds);
};

/**
 * The ONE year group key, reused by the grouping AND the named-count filter: a
 * null date is null (shown as `(none)`), a native infinity is its explicit text
 * (`infinity` / `-infinity`), a finite date its session calendar year as text.
 * No integer cast of an infinity, so an infinite row cannot fail the aggregate,
 * and every row stays in the true denominator.
 */
const YEAR_GROUP_KEY = sql`(case
  when c.source_opened_at is null then null
  when not isfinite(c.source_opened_at) then c.source_opened_at::text
  else extract(year from c.source_opened_at)::integer::text
end)`;

/** The group key expression per (validated) dimension. Exhaustive: no fallback. */
const groupKeyExpr = (groupBy: JudicialAggregateGroupBy): RawBuilder<unknown> => {
  switch (groupBy) {
    case 'court':
      return sql`c.institution_code`;
    case 'courtLevel':
      return sql`co.court_level`;
    case 'category':
      return sql`c.category`;
    case 'year':
      return YEAR_GROUP_KEY;
  }
};

export const makeJudicialCaseRepo = (db: Db): JudicialCaseRepo => {
  const getById = async (caseId: string): Promise<Result<JudicialCase | null, ApiError>> => {
    // A3: a direct id must be a decimal digit string within int8 BEFORE SQL; a
    // valid id that matches no case is absence (null), not an error.
    if (!isJudicialDirectId(caseId)) {
      return err(
        invalidInput(
          'caseId must be a decimal digit string of at most 9223372036854775807',
          'caseId'
        )
      );
    }
    try {
      const r =
        await sql<CaseRow>`select ${CASE_SELECT} from justice.cases c where c.case_id = ${caseId}::bigint limit 1`.execute(
          db
        );
      const row = r.rows[0];
      return ok(row === undefined ? null : mapCase(row));
    } catch (error) {
      return err(databaseError('cases.getById failed', error));
    }
  };

  const getByNaturalKey = async (
    institutionCode: string,
    caseNumber: string
  ): Promise<Result<JudicialCase | null, ApiError>> => {
    try {
      const r = await sql<CaseRow>`
        select ${CASE_SELECT} from justice.cases c
        where c.institution_code = ${institutionCode} and c.case_number = ${caseNumber}
        limit 2
      `.execute(db);
      // The pair is unique only together with source_slug: two rows are two
      // stored source observations. Refuse rather than return an arbitrary one.
      if (r.rows.length > 1) {
        return err(invalidInput('case lookup is ambiguous; use caseId', 'caseNumber'));
      }
      const row = r.rows[0];
      return ok(row === undefined ? null : mapCase(row));
    } catch (error) {
      return err(databaseError('cases.getByNaturalKey failed', error));
    }
  };

  const listCursor = async (
    opts: CaseListOptions
  ): Promise<Result<CursorPage<JudicialCursorItem<JudicialCase>>, ApiError>> => {
    const preparedRes = prepareCaseFilter(opts.filter);
    if (preparedRes.isErr()) return err(preparedRes.error);
    const prepared = preparedRes.value;
    if (!hasBound(prepared)) {
      return err(invalidInput('judicial case list requires a court or period bound', 'filter'));
    }
    const limit = clampLimit(opts.page.first, MAX_LIST);
    const fhash = caseCursorFhash(prepared.filter);
    const sortExpr = SORT_EXPR[opts.sort];

    let after: readonly string[] | undefined;
    if (opts.page.after !== undefined) {
      const decoded = decodeJudicialCursor(
        opts.page.after,
        { sort: opts.sort, dir: opts.dir, fhash },
        [isCaseSortKey, isCanonicalBigintText]
      );
      if (decoded.isErr()) return err(decoded.error);
      after = decoded.value;
    }

    const condsRes = buildCaseConditions(prepared);
    if (condsRes.isErr()) return err(condsRes.error);
    const conds = condsRes.value;
    if (after !== undefined) {
      // The exact sort value casts back to the identical native timestamp; the
      // id compares ::bigint. NULLS LAST in both directions (keysetCursor).
      conds.push(keysetCursor(sortExpr, 'date', after[0] ?? '', after[1] ?? '', opts.dir));
    }
    const where = composeWhere(conds);
    const orderBy =
      opts.dir === 'desc'
        ? sql`order by ${sortExpr} desc nulls last, c.case_id desc`
        : sql`order by ${sortExpr} asc nulls last, c.case_id asc`;

    try {
      const result = await sql<CaseListRow>`
        select ${CASE_SELECT}, ${exactTimestampText(sortExpr)} as sort_key
        from justice.cases c
        where ${where}
        ${orderBy}
        limit ${limit + 1}
      `.execute(db);
      // Every item's cursor comes from ITS row's exact (sort value, id) tuple;
      // `next` is the last returned item's cursor when more rows exist.
      const items: JudicialCursorItem<JudicialCase>[] = result.rows.slice(0, limit).map((row) => ({
        node: mapCase(row),
        cursor: buildNextCursor({
          sort: opts.sort,
          dir: opts.dir,
          fhash,
          lastKeys: [row.sort_key, row.case_id],
        }),
      }));
      const next = result.rows.length > limit ? (items[items.length - 1]?.cursor ?? null) : null;
      return ok({ items, next });
    } catch (error) {
      return err(databaseError('cases.listCursor failed', error));
    }
  };

  const keptCounts = createCache({ ttlMs: KEPT_COUNTS_MS, maxEntries: KEPT_COUNTS });

  /** Counts once per question and state of the cases; the answer is kept until the next load. */
  const aggregate = async (
    opts: CaseAggregateOptions
  ): Promise<Result<JudicialCaseAggregate, ApiError>> => {
    // A direct caller cannot turn an unknown dimension into a year aggregate.
    const groupBy: unknown = opts.groupBy;
    if (!isJudicialAggregateGroupBy(groupBy)) {
      return err(
        invalidInput('groupBy must be one of court, category, year, courtLevel', 'groupBy')
      );
    }
    const preparedRes = prepareCaseFilter(opts.filter);
    if (preparedRes.isErr()) return err(preparedRes.error);
    const prepared = preparedRes.value;
    if (!hasBound(prepared)) {
      return err(
        invalidInput('judicial caseload aggregate requires a court or period bound', 'filter')
      );
    }
    const condsRes = buildCaseConditions(prepared);
    if (condsRes.isErr()) return err(condsRes.error);
    const where = composeWhere(condsRes.value);

    const question = `${groupBy}|${canonicalizeFilters(judicialCasesSpec, prepared.filter)}`;
    // A `modified` bound can be a word like `today`, whose meaning moves: not kept.
    const state = prepared.filter['modified'] === undefined ? await readCasesState(db) : null;
    const kept = state === null ? undefined : keptCounts.get(`${state}|${question}`);
    if (kept !== undefined) return ok(kept as JudicialCaseAggregate);

    // The group key expression per dimension. courtLevel needs the courts join.
    const needsCourtJoin = groupBy === 'courtLevel';
    const keyExpr = groupKeyExpr(groupBy);
    const labelExpr: RawBuilder<unknown> =
      groupBy === 'category' ? sql`max(c.category_name)` : sql`null::text`;
    const fromClause = needsCourtJoin
      ? sql`justice.cases c left join justice.courts co on co.institution_code = c.institution_code`
      : sql`justice.cases c`;

    try {
      // The totals are summed over ALL groups, before the cap: a >500-group result still
      // reports the correct denominator/coverage (codex P1). One statement, so the groups,
      // the totals and the state they are kept under come from the same moment.
      const result = await sql<{
        key: string | null;
        label: string | null;
        cnt: string;
        total: string;
        named: string | null;
        state: string | null;
      }>`
        select g.key, g.label, g.cnt::text as cnt,
               (sum(g.cnt) over ())::text as total,
               (sum(g.cnt) filter (where g.key is not null) over ())::text as named,
               ${state === null ? sql`null::text` : CASES_STATE} as state
        from (
          select ${keyExpr} as key, ${labelExpr} as label, count(*) as cnt
          from ${fromClause}
          where ${where}
          group by ${keyExpr}
        ) g
        order by g.cnt desc
        limit ${AGG_GROUP_CAP}
      `.execute(db);
      const groups: JudicialAggregateGroup[] = result.rows.map((r) => ({
        key: r.key ?? '(none)',
        label: r.label,
        caseCount: Number(r.cnt),
      }));
      const first = result.rows[0];
      const denominator = Number(first?.total ?? 0);
      const named = Number(first?.named ?? 0);
      // coverage = share of the bounded set carried by named (non-null-key) groups.
      const coverage = denominator === 0 ? 0 : named / denominator;
      const counted: JudicialCaseAggregate = { groups, denominator, coverage };
      // Nothing found names no state; it is kept under the one read before the count.
      const countedIn = first === undefined ? state : first.state;
      if (countedIn !== null) keptCounts.set(`${countedIn}|${question}`, counted);
      return ok(counted);
    } catch (error) {
      return err(databaseError('cases.aggregate failed', error));
    }
  };

  const getAsOf = async (sourceSlug: string): Promise<Result<JudicialAsOf, ApiError>> => {
    try {
      // The stored MAX of ONE source (A2): a parameterized source filter, never
      // a global maximum borrowed across sources. Rendered in SQL (A1) so an
      // exceptional maximum (BC, expanded year, infinity) stays explicit text; a
      // source with no stored modification time yields NULL.
      const r = await sql<{ as_of: string | null }>`
        select ${utcTimestampDisplay(sql`m.max_modified`)} as as_of
        from (
          select max(c.latest_source_modified_at) as max_modified
          from justice.cases c
          where c.source_slug = ${sourceSlug}
        ) m
      `.execute(db);
      return ok({
        asOf: r.rows[0]?.as_of ?? null,
        estimated: true,
        sourceSlug,
        basis: 'max_stored_source_modified_at',
        // Not established by any stored evidence yet (A2): honest unknowns.
        captureFreshnessAt: null,
        loadFreshnessAt: null,
      });
    } catch (error) {
      return err(databaseError('cases.getAsOf failed', error));
    }
  };

  return { getById, getByNaturalKey, listCursor, aggregate, getAsOf };
};
