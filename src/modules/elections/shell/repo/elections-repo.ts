import { sql, type Kysely, type RawBuilder } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  databaseError,
  invalidInput,
  isUatPresentationTerritory,
  offsetFor,
  serviceUnavailable,
  timeoutError,
  type ApiError,
  type ProdDatabase,
} from '@/modules/shared/index.js';

import { inValues } from '../../core/filters.js';
import { parsePlaceKey } from '../../core/keys.js';

import type { ElectionsRepository } from '../../core/ports.js';
import type {
  ElectionCompetitorRecord,
  ElectionContestRaceRecord,
  ElectionContestRecord,
  ElectionCoverageRecord,
  ElectionEventRecord,
  ElectionOccurrenceRecord,
  ElectionPlaceRecord,
  ElectionRecordPage,
  ElectionResultRecord,
  ElectionScopeFiguresRecord,
  ElectionTallyRecord,
  ElectionTurnoutRecord,
  ElectionUatTableRecord,
  ElectionUatTableRequest,
} from '../../core/types.js';

/**
 * SQL over the scrapper's serving model. A request first resolves the active
 * publication of its event (`elections.serving_active`, through the
 * `active_*` views), then reads that publication's rows by `publication_id`,
 * which leads every generation table's unique index. Columns are named: no
 * attrs, decision ids or source pointers are exposed. A qualified ballot-name
 * projection is available on scoped REST and GraphQL vote rows.
 */

type Db = Kysely<ProdDatabase>;

const disabled = (): ApiError => serviceUnavailable('Elections are not enabled on this server.');

const readError = (error: unknown): ApiError => {
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  // Undefined table/column: the serving schema predates this reader.
  if (code === '42P01' || code === '42703')
    return serviceUnavailable('Elections read schema is not deployed.');
  if (code === '57014') return timeoutError('Elections read timed out.');
  return databaseError('Elections read failed', error);
};

/** One read-only, repeatable-read transaction per request: every read shares a snapshot. */
const readOnly = async <T>(
  db: Db,
  read: (trx: Db) => Promise<Result<T, ApiError>>
): Promise<Result<T, ApiError>> => {
  try {
    return await db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        await sql`set transaction read only`.execute(trx);
        await sql`set local statement_timeout = 5000`.execute(trx);
        return read(trx);
      });
  } catch (error) {
    return err(readError(error));
  }
};

export const exactCount = (total: string | undefined): Result<number, ApiError> => {
  const value = total === undefined ? Number.NaN : Number(total);
  return /^[0-9]+$/u.test(total ?? '') && Number.isSafeInteger(value)
    ? ok(value)
    : err(databaseError('Elections count is not an exact integer.'));
};

const page = (request: { page: number; pageSize: number }) =>
  sql`limit ${request.pageSize} offset ${offsetFor(request)}`;

/**
 * Territory names of one place key: the UAT's own row, or any row of the
 * county; nothing for diaspora, national or a code the reference lacks.
 */
const placeJoin = (key: RawBuilder<unknown>) => sql`
  left join lateral (
    select
      coalesce(u.name, k.county_name) as place_name,
      coalesce(u.county_code, k.county_code) as place_county_code,
      coalesce(u.county_name, k.county_name) as place_county_name
    from (select 1) as one
    left join lateral (
      select t.name, t.county_code, t.county_name from core.territories t
      where t.privacy_class = 'public' and ${key} like 'uat:%' and t.siruta_code = substr(${key}, 5)
      order by t.id limit 1
    ) as u on true
    left join lateral (
      select t.county_code, t.county_name from core.territories t
      where t.privacy_class = 'public' and ${key} like 'county:%' and t.county_code = substr(${key}, 8)
      order by t.id limit 1
    ) as k on true
  ) as p on true`;

interface PlaceColumns {
  place_name: string | null;
  place_county_code: string | null;
  place_county_name: string | null;
}

const toPlaceRecord = (placeKey: string, row: PlaceColumns): ElectionPlaceRecord => ({
  placeKey,
  name: row.place_name,
  countyCode: row.place_county_code,
  countyName: row.place_county_name,
});

// ── Occurrence and contest anchors ──

interface Anchor {
  status: string;
  publication_id: string;
  event_key: string;
}

/** The active publication holding an occurrence; null when none does. */
const occurrenceAnchor = async (
  trx: Db,
  occurrenceKey: string
): Promise<Result<Anchor | null, ApiError>> => {
  const rows = (
    await sql<Anchor>`
      select o.publication_id::text as publication_id, o.event_key, o.status
      from elections.active_serving_occurrences o
      where o.occurrence_key = ${occurrenceKey}
      limit 2
    `.execute(trx)
  ).rows;
  if (rows.length > 1) return err(databaseError('Elections occurrence is active twice.'));
  return ok(rows[0] ?? null);
};

interface ContestRow extends PlaceColumns {
  publication_id: string;
  contest_key: string;
  occurrence_key: string;
  event_key: string;
  office: string;
  status: string;
  replaced_by: string | null;
  ballot_question: string | null;
  ballot_kind: string | null;
  jurisdiction_key: string;
}

const CONTEST_SELECT = sql`
  select c.publication_id::text as publication_id, c.contest_key, c.occurrence_key, o.event_key,
    c.office, c.status, c.replaced_by, c.jurisdiction_key,
    to_jsonb(c)->>'ballot_kind' as ballot_kind,
    case when c.office like 'referendum:q%' then to_jsonb(c)->>'ballot_question' end as ballot_question,
    p.place_name, p.place_county_code, p.place_county_name
  from elections.active_serving_contests c
  join elections.serving_occurrences o
    on o.publication_id = c.publication_id and o.occurrence_key = c.occurrence_key
  ${placeJoin(sql.ref('c.jurisdiction_key'))}`;

const toContestRecord = (row: ContestRow): ElectionContestRecord => ({
  contestKey: row.contest_key,
  occurrenceKey: row.occurrence_key,
  eventKey: row.event_key,
  office: row.office,
  status: row.status,
  replacedBy: row.replaced_by,
  ballotQuestion: row.ballot_question,
  ballotKind: row.ballot_kind,
  jurisdiction: toPlaceRecord(row.jurisdiction_key, row),
});

// ── Figures ──

interface TallyRow {
  contest_key: string | null;
  scope_key: string;
  competitor_key: string;
  competitor_kind: string | null;
  actor_key: string | null;
  display_label: string | null;
  reported_labels: string[] | null;
  reported_label: string;
  candidate_label?: string | null;
  reported_place_name?: string | null;
  measure: string;
  allocation_phase: string;
  value: string;
  construction: string;
  source_level: string;
  finality: string;
  counted_population: string;
  geographic_completeness: string;
  includes_diaspora: boolean | null;
  status: string;
  issues: string[];
}

// Older generations and pre-migration schemas have no public historical name.
const historicalPlaceLabel = sql`case when t.scope_type='uat'
  and (t.office like 'referendum:q%' or t.office in ('european_parliament', 'president'))
  and 'HISTORICAL_UAT_BOUNDARIES'=any(t.issues) then to_jsonb(t)->>'reported_place_name' end`;

/** The competitor is joined, never filtered: a tally without its competitor fails the response. */
const TALLY_COLUMNS = sql`t.contest_key, t.scope_key, t.competitor_key, k.competitor_kind, k.actor_key,
    k.display_label, t.measure, t.allocation_phase, t.value::text as value, t.construction,
    t.source_level, t.finality, t.counted_population, t.geographic_completeness, t.includes_diaspora,
    t.status, t.issues`;
const TALLY_FROM = sql`from elections.result_tallies t
  left join elections.serving_competitors k
    on k.publication_id = t.publication_id and k.competitor_key = t.competitor_key`;
const SINGLE_SEAT_OFFICES = new Set([
  'mayor',
  'general_mayor',
  'county_council_president',
  'president',
]);

// Correlated only to vote rows in the bounded result read. Keep keys inside SQL.
const CANDIDATE_COLUMN = sql`, case when t.measure = 'votes'
  and k.competitor_kind in ('party', 'minority_org', 'list', 'independent') then (
    select min(b.printed_name) from elections.candidate_tallies x
    join elections.serving_candidacies b using (publication_id, contest_key, competitor_key, candidacy_key)
    where x.publication_id = t.publication_id and x.occurrence_key = t.occurrence_key
      and x.office = t.office and x.contest_key = t.contest_key
      and x.scope_key = t.scope_key and x.competitor_key = t.competitor_key
      and x.privacy_class = 'public' and b.privacy_class = 'public'
    having count(distinct b.candidacy_key) = 1
  ) end as candidate_label`;

const tallySelect = (includeCandidate = false) => sql`select ${TALLY_COLUMNS},
    k.reported_labels, t.reported_label, ${historicalPlaceLabel} as reported_place_name
    ${includeCandidate ? CANDIDATE_COLUMN : sql``} ${TALLY_FROM}`;

const toTallyRecord = (row: TallyRow): Result<ElectionTallyRecord, ApiError> =>
  row.competitor_kind === null || row.display_label === null || row.reported_labels === null
    ? err(databaseError('Elections tally names an unknown competitor; response refused.'))
    : ok({
        competitor: {
          competitorKey: row.competitor_key,
          kind: row.competitor_kind,
          actorKey: row.actor_key,
          label: row.display_label,
          reportedLabels: row.reported_labels,
        },
        ...(row.candidate_label == null ? {} : { candidateLabel: row.candidate_label }),
        reportedLabel: row.reported_label,
        measure: row.measure,
        allocationPhase: row.allocation_phase,
        value: row.value,
        construction: row.construction,
        sourceLevel: row.source_level,
        finality: row.finality,
        countedPopulation: row.counted_population,
        geographicCompleteness: row.geographic_completeness,
        includesDiaspora: row.includes_diaspora,
        status: row.status,
        issues: row.issues,
      });

interface TurnoutRow {
  contest_key: string | null;
  scope_key: string;
  measure: string;
  value: string;
  construction: string;
  source_level: string;
  finality: string;
  geographic_completeness: string;
  includes_diaspora: boolean | null;
  status: string;
  issues: string[];
}

const TURNOUT_SELECT = sql`
  select f.contest_key, f.scope_key, f.measure, f.value::text as value, f.construction,
    f.source_level, f.finality, f.geographic_completeness, f.includes_diaspora, f.status, f.issues
  from elections.turnout_figures f`;

const toTurnoutRecord = (row: TurnoutRow): ElectionTurnoutRecord => ({
  measure: row.measure,
  value: row.value,
  construction: row.construction,
  sourceLevel: row.source_level,
  finality: row.finality,
  geographicCompleteness: row.geographic_completeness,
  includesDiaspora: row.includes_diaspora,
  status: row.status,
  issues: row.issues,
});

const groupBy = <R, K>(rows: readonly R[], key: (row: R) => K): Map<K, R[]> => {
  const groups = new Map<K, R[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group === undefined) groups.set(key(row), [row]);
    else group.push(row);
  }
  return groups;
};

const allTallies = (rows: readonly TallyRow[]): Result<ElectionTallyRecord[], ApiError> => {
  const tallies: ElectionTallyRecord[] = [];
  for (const row of rows) {
    const tally = toTallyRecord(row);
    if (tally.isErr()) return err(tally.error);
    tallies.push(tally.value);
  }
  return ok(tallies);
};

/** `contest_key = $c`, or `contest_key is null` for the office aggregate (both index-friendly). */
const contestIs = (column: RawBuilder<unknown>, contestKey: string | null) =>
  contestKey === null ? sql`${column} is null` : sql`${column} = ${contestKey}`;

/**
 * Votes and valid votes of contests at their own jurisdictions, keyed by
 * contest: the race inputs of a contest page.
 */
const raceInputs = async (
  trx: Db,
  publicationId: string,
  contests: readonly ContestRow[]
): Promise<Result<ElectionContestRaceRecord[], ApiError>> => {
  if (contests.length === 0) return ok([]);
  const occurrences = contests.map((row) => row.occurrence_key);
  const offices = contests.map((row) => row.office);
  const keys = contests.map((row) => row.contest_key);
  const scopes = contests.map((row) => row.jurisdiction_key);
  const target = sql`unnest(${occurrences}::text[], ${offices}::text[], ${keys}::text[], ${scopes}::text[])
    as x(occurrence_key, office, contest_key, scope_key)`;
  const votes = (
    await sql<TallyRow>`
      ${tallySelect()}
      join ${target}
        on t.occurrence_key = x.occurrence_key and t.office = x.office
        and t.contest_key = x.contest_key and t.scope_key = x.scope_key
      where t.publication_id = ${publicationId}::bigint and t.measure = 'votes'
    `.execute(trx)
  ).rows;
  const valid = (
    await sql<TurnoutRow>`
      ${TURNOUT_SELECT}
      join ${target}
        on f.occurrence_key = x.occurrence_key and f.office = x.office
        and f.contest_key = x.contest_key and f.scope_key = x.scope_key
      where f.publication_id = ${publicationId}::bigint and f.measure = 'valid'
    `.execute(trx)
  ).rows;
  const votesBy = groupBy(votes, (row) => row.contest_key);
  const validBy = groupBy(valid, (row) => row.contest_key);
  const out: ElectionContestRaceRecord[] = [];
  for (const contest of contests) {
    const tallies = allTallies(votesBy.get(contest.contest_key) ?? []);
    if (tallies.isErr()) return err(tallies.error);
    const validRows = validBy.get(contest.contest_key) ?? [];
    if (validRows.length > 1) return err(databaseError('Elections figure is duplicated.'));
    const validRow = validRows[0];
    out.push({
      ...toContestRecord(contest),
      votes: tallies.value,
      valid: validRow === undefined ? null : toTurnoutRecord(validRow),
    });
  }
  return ok(out);
};

/** Places of a page of scope keys, in the given order. */
const placesOf = async (
  trx: Db,
  keys: readonly string[]
): Promise<Map<string, ElectionPlaceRecord>> => {
  if (keys.length === 0) return new Map();
  const rows = (
    await sql<PlaceColumns & { place_key: string }>`
      select s.place_key, p.place_name, p.place_county_code, p.place_county_name
      from unnest(${[...keys]}::text[]) as s(place_key)
      ${placeJoin(sql.ref('s.place_key'))}
    `.execute(trx)
  ).rows;
  return new Map(rows.map((row) => [row.place_key, toPlaceRecord(row.place_key, row)]));
};

interface FigureScope<T = string> {
  publicationId: T;
  occurrenceKey: T;
  office: T;
  contestKey: string | null;
  includeCandidate?: boolean;
}

const PARLIAMENTARY_OFFICES = ['chamber', 'senate'];

/** At most one eligible parliamentary contest per requested county or diaspora jurisdiction. */
const constituenciesFor = (
  scope: FigureScope<string | RawBuilder<unknown>>,
  scopeType: string | undefined
) => {
  if (
    scope.contestKey !== null ||
    (scopeType !== 'county' && scopeType !== 'diaspora') ||
    (typeof scope.office === 'string' && !PARLIAMENTARY_OFFICES.includes(scope.office))
  )
    return null;
  // Catalogue rows supply the office as a column. A direct result request has already checked it.
  const officeFilter =
    typeof scope.office === 'string'
      ? sql``
      : sql`and ${scope.office} = any(${PARLIAMENTARY_OFFICES}::text[])`;
  return sql`
    select c.jurisdiction_key, min(c.contest_key) as contest_key from elections.serving_contests c
    where c.publication_id = ${scope.publicationId}::bigint
      and c.occurrence_key = ${scope.occurrenceKey} and c.office = ${scope.office} ${officeFilter}
      and split_part(c.jurisdiction_key, ':', 1) = ${scopeType}
    group by c.jurisdiction_key having count(*) = 1`;
};

const figureContest = (scope: FigureScope, scopeType: string | undefined, alias: 't' | 'f') => {
  const contest = sql.ref(alias + '.contest_key');
  const requested = contestIs(contest, scope.contestKey);
  const constituencies = constituenciesFor(scope, scopeType);
  return constituencies === null
    ? requested
    : sql`(${requested} or (${sql.ref(alias + '.scope_key')}, ${contest}) in (${constituencies}))`;
};

/** Shared by the catalogue and the result list. Probe each constituency at its own scope
 * using the generation tables' (publication, occurrence, office, contest, scope) indexes. */
const figureScopeKeys = (scope: FigureScope<string | RawBuilder<unknown>>, scopeType: string) => {
  const keys = (table: RawBuilder<unknown>, contest: RawBuilder<unknown>) => sql`
    select f.scope_key from ${table} f
    where f.publication_id = ${scope.publicationId}::bigint
      and f.occurrence_key = ${scope.occurrenceKey} and f.office = ${scope.office}
      and f.scope_type = ${scopeType} and ${contest}`;
  const requested = contestIs(sql.ref('f.contest_key'), scope.contestKey);
  const scopes = sql`${keys(sql`elections.result_tallies`, requested)}
    union ${keys(sql`elections.turnout_figures`, requested)}`;
  const constituencies = constituenciesFor(scope, scopeType);
  if (constituencies === null) return scopes;
  const ownScope = sql`f.contest_key = j.contest_key and f.scope_key = j.jurisdiction_key`;
  return sql`${scopes}
    union select j.jurisdiction_key as scope_key from (${constituencies}) j
    where exists (${keys(sql`elections.result_tallies`, ownScope)})
       or exists (${keys(sql`elections.turnout_figures`, ownScope)})`;
};

interface ScopedFigures {
  tallies: ElectionTallyRecord[];
  turnout: ElectionTurnoutRecord[];
  reportedPlaceName?: string;
}

/** Tallies and turnout of the given scopes, grouped by scope key. */
const figuresOf = async (
  trx: Db,
  scope: FigureScope,
  scopeKeys: readonly string[],
  scopeType: string | undefined
): Promise<Result<Map<string, ScopedFigures>, ApiError>> => {
  const out = new Map<string, ScopedFigures>();
  if (scopeKeys.length === 0) return ok(out);
  const keys = [...scopeKeys];
  const includeCandidate =
    scope.includeCandidate === true &&
    scope.contestKey !== null &&
    SINGLE_SEAT_OFFICES.has(scope.office);
  const tallyRows = (
    await sql<TallyRow>`
      ${tallySelect(includeCandidate)}
      where t.publication_id = ${scope.publicationId}::bigint
        and t.occurrence_key = ${scope.occurrenceKey} and t.office = ${scope.office}
        and ${figureContest(scope, scopeType, 't')}
        and t.scope_key = any(${keys}::text[])
    `.execute(trx)
  ).rows;
  const turnoutRows = (
    await sql<TurnoutRow>`
      ${TURNOUT_SELECT}
      where f.publication_id = ${scope.publicationId}::bigint
        and f.occurrence_key = ${scope.occurrenceKey} and f.office = ${scope.office}
        and ${figureContest(scope, scopeType, 'f')}
        and f.scope_key = any(${keys}::text[])
    `.execute(trx)
  ).rows;
  // A published office aggregate owns the whole place, even if it has only turnout or only tallies.
  const aggregateScopes = new Set<string>();
  for (const row of tallyRows) if (row.contest_key === null) aggregateScopes.add(row.scope_key);
  for (const row of turnoutRows) if (row.contest_key === null) aggregateScopes.add(row.scope_key);
  const selected = (row: TallyRow | TurnoutRow) =>
    row.contest_key === null || !aggregateScopes.has(row.scope_key);
  for (const key of keys) out.set(key, { tallies: [], turnout: [] });
  for (const row of tallyRows) {
    if (!selected(row)) continue;
    const tally = toTallyRecord(row);
    if (tally.isErr()) return err(tally.error);
    const bucket = out.get(row.scope_key);
    if (bucket === undefined) return err(databaseError('Election tally outside requested scope.'));
    if (row.reported_place_name != null) {
      if (
        bucket.reportedPlaceName !== undefined &&
        bucket.reportedPlaceName !== row.reported_place_name
      )
        return err(databaseError('Conflicting historical election place labels.'));
      bucket.reportedPlaceName = row.reported_place_name;
    }
    bucket.tallies.push(tally.value);
  }
  for (const row of turnoutRows)
    if (selected(row)) out.get(row.scope_key)?.turnout.push(toTurnoutRecord(row));
  return ok(out);
};

/** The contest of an occurrence and office, when one of the publication's; null otherwise. */
const contestIn = async (trx: Db, scope: FigureScope): Promise<ContestRow | null | undefined> => {
  if (scope.contestKey === null) return undefined;
  const rows = (
    await sql<ContestRow>`
      ${CONTEST_SELECT}
      where c.publication_id = ${scope.publicationId}::bigint and c.contest_key = ${scope.contestKey}
        and c.occurrence_key = ${scope.occurrenceKey} and c.office = ${scope.office}
    `.execute(trx)
  ).rows;
  return rows[0] ?? null;
};

// ── Events ──

interface EventRow {
  event_key: string;
  publication_id: string;
  activated_at: string;
}

const EVENT_SELECT = sql`
  select a.event_key, a.publication_id::text as publication_id,
    to_char(a.activated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as activated_at
  from elections.serving_active a`;

interface OccurrenceRow {
  publication_id: string;
  occurrence_key: string;
  event_key: string;
  ballot_date: string;
  ballot_end_date: string | null;
  referendum_validity: ElectionOccurrenceRecord['referendumValidity'];
  round_label: string;
  occurrence_kind: string;
  status: string;
}

/**
 * The occurrences of the given active publications with their contest counts
 * per office, keyed by publication and occurrence throughout. An occurrence key
 * active in two publications is refused, as the single-occurrence reads refuse it.
 */
const occurrencesOf = async (
  trx: Db,
  events: readonly EventRow[]
): Promise<Result<Map<string, ElectionOccurrenceRecord[]>, ApiError>> => {
  if (events.length === 0) return ok(new Map());
  const publications = events.map((row) => row.publication_id);
  const occurrences = (
    await sql<OccurrenceRow>`
      select o.publication_id::text as publication_id, o.occurrence_key, o.event_key,
        o.ballot_date::text as ballot_date, to_jsonb(o)->>'ballot_end_date' as ballot_end_date,
        to_jsonb(o)->>'referendum_validity' as referendum_validity, o.round_label, o.occurrence_kind, o.status
      from elections.serving_occurrences o
      where o.publication_id = any(${publications}::bigint[])
      order by o.event_key collate "C", o.ballot_date, o.occurrence_key collate "C"
    `.execute(trx)
  ).rows;
  const duplicated = (
    await sql<{ occurrence_key: string }>`
      select o.occurrence_key from elections.active_serving_occurrences o
      where o.occurrence_key in (
        select occurrence_key from elections.serving_occurrences
        where publication_id = any(${publications}::bigint[])
      )
      group by o.occurrence_key having count(*) > 1
      limit 1
    `.execute(trx)
  ).rows;
  if (duplicated.length > 0) return err(databaseError('Elections occurrence is active twice.'));
  const catalogueScope = {
    publicationId: sql`k.publication_id`,
    occurrenceKey: sql`k.occurrence_key`,
    office: sql`k.office`,
    contestKey: null,
  };
  const counts = (
    await sql<{
      publication_id: string;
      occurrence_key: string;
      office: string;
      contests: string;
      contest_key: string | null;
      has_national_totals: boolean;
      first_county_total: string | null;
    }>`
      with recorded as (
        select c.publication_id, c.occurrence_key, c.office, count(*) as n,
          case when count(*) = 1 then min(c.contest_key) end as contest_key
        from elections.serving_contests c where c.publication_id = any(${publications}::bigint[])
        group by c.publication_id, c.occurrence_key, c.office
        union all
        select distinct f.publication_id, f.occurrence_key, f.office, 0::bigint, null::text
        from elections.figure_coverage f where f.publication_id = any(${publications}::bigint[])
          and f.scope_type in ('national','county') and f.state = 'usable'
      )
      select k.publication_id::text as publication_id, k.occurrence_key, k.office, k.n::text as contests, k.contest_key,
        (exists (select 1 from elections.result_tallies f where f.publication_id=k.publication_id and f.occurrence_key=k.occurrence_key
          and f.office=k.office and f.scope_key='national' and f.contest_key is null)
         or exists (select 1 from elections.turnout_figures f where f.publication_id=k.publication_id and f.occurrence_key=k.occurrence_key
          and f.office=k.office and f.scope_key='national' and f.contest_key is null)) as has_national_totals,
        (
          select s.scope_key from (${figureScopeKeys(catalogueScope, 'county')}) s
          order by s.scope_key collate "C" limit 1
        ) as first_county_total
      from (
        select publication_id, occurrence_key, office, max(n) as n, max(contest_key) as contest_key
        from recorded group by publication_id, occurrence_key, office
      ) k
      order by k.publication_id,k.occurrence_key,k.office
    `.execute(trx)
  ).rows;
  const officesBy = new Map<
    string,
    {
      office: string;
      contests: number;
      contestKey: string | null;
      hasNationalTotals: boolean;
      firstCountyTotal: string | null;
    }[]
  >();
  for (const row of counts) {
    const contests = exactCount(row.contests);
    if (contests.isErr()) return err(contests.error);
    const key = `${row.publication_id}\u0000${row.occurrence_key}`;
    const list = officesBy.get(key) ?? [];
    list.push({
      office: row.office,
      contests: contests.value,
      contestKey: row.contest_key,
      hasNationalTotals: row.has_national_totals,
      firstCountyTotal: row.first_county_total,
    });
    officesBy.set(key, list);
  }
  const eventOf = new Map(events.map((row) => [row.publication_id, row.event_key]));
  const out = new Map<string, ElectionOccurrenceRecord[]>();
  for (const row of occurrences) {
    // An occurrence belongs to the event of its publication, never only by its own label.
    if (eventOf.get(row.publication_id) !== row.event_key)
      return err(databaseError('Elections occurrence belongs to another event.'));
    const list = out.get(row.publication_id) ?? [];
    list.push({
      occurrenceKey: row.occurrence_key,
      eventKey: row.event_key,
      ballotDate: row.ballot_date,
      ballotEndDate: row.ballot_end_date,
      referendumValidity: row.referendum_validity ?? null,
      round: row.round_label,
      kind: row.occurrence_kind,
      status: row.status,
      offices: officesBy.get(`${row.publication_id}\u0000${row.occurrence_key}`) ?? [],
    });
    out.set(row.publication_id, list);
  }
  return ok(out);
};

const toEventRecords = async (
  trx: Db,
  rows: readonly EventRow[]
): Promise<Result<ElectionEventRecord[], ApiError>> => {
  const occurrences = await occurrencesOf(trx, rows);
  if (occurrences.isErr()) return err(occurrences.error);
  return ok(
    rows.map((row) => ({
      eventKey: row.event_key,
      publicationId: row.publication_id,
      activatedAt: row.activated_at,
      occurrences: occurrences.value.get(row.publication_id) ?? [],
    }))
  );
};

const COUNTY_CONSTITUENCY_OFFICES = new Set([
  'chamber',
  'senate',
  'county_council',
  'county_council_president',
]);
type UatContest = Pick<ContestRow, 'contest_key' | 'jurisdiction_key' | 'status' | 'replaced_by'>;

/** Repeats on another date do not supersede the count on this occurrence. */
const applicableContest = (matches: readonly UatContest[]): UatContest | undefined => {
  if (matches.length <= 1) return matches[0];
  const keys = new Set(matches.map((contest) => contest.contest_key));
  const current = matches.filter(
    (contest) => contest.replaced_by === null || !keys.has(contest.replaced_by)
  );
  if (current.length === 1) return current[0];
  const held = current.filter((contest) => contest.status === 'held');
  return held.length === 1 ? held[0] : undefined;
};

const readUatRows = async (
  trx: Db,
  anchor: Anchor,
  request: ElectionUatTableRequest
): Promise<Result<ElectionUatTableRecord, ApiError>> => {
  const { publication_id: publicationId } = anchor;
  const { occurrenceKey, office, countyCode } = request;
  const generation = sql`publication_id = ${publicationId}::bigint and occurrence_key = ${occurrenceKey} and office = ${office}`;
  const contests = (
    await sql<UatContest>`
    select contest_key, jurisdiction_key, status, replaced_by from elections.serving_contests where ${generation}
  `.execute(trx)
  ).rows;
  if (contests.length === 0) {
    // The occurrence catalogue also includes offices with only usable aggregate coverage.
    const exists = await sql`select 1 from elections.figure_coverage where ${generation}
      and scope_type in ('county','national') and state = 'usable' limit 1`.execute(trx);
    if (exists.rows.length === 0)
      return err(invalidInput('Unknown office for this occurrence.', 'office'));
  }
  const places = (
    await sql<{
      siruta_code: string;
      name: string;
      county_code: string | null;
      parent_uat_siruta: string | null;
    }>`
    select distinct on (r.siruta_code) r.siruta_code, r.name, r.county_code,
      parent.siruta_code as parent_uat_siruta from core.territories r
    left join core.territories parent on parent.id = r.parent_id and parent.level = 'uat' and parent.privacy_class = 'public'
    where r.privacy_class = 'public' and ${isUatPresentationTerritory('r')} and r.siruta_code is not null
      ${countyCode == null ? sql`` : sql`and r.county_code = ${countyCode}`}
    order by r.siruta_code, r.id
  `.execute(trx)
  ).rows;
  if (countyCode != null && places.length === 0) {
    const known =
      await sql`select 1 from core.territories where privacy_class = 'public' and county_code = ${countyCode} limit 1`.execute(
        trx
      );
    if (known.rows.length === 0) return err(invalidInput('Unknown county code.', 'countyCode'));
  }
  const contestsByJurisdiction = groupBy(contests, (c) => c.jurisdiction_key);
  const countyConstituency = COUNTY_CONSTITUENCY_OFFICES.has(office);
  const targetContestByPlace = new Map<string, string>();
  const rows = new Map<string, ElectionUatTableRecord['rows'][number] & ScopedFigures>();
  for (const p of places) {
    const placeKey = 'uat:' + p.siruta_code;
    // Sector figures on a citywide ballot belong to the parent municipality's contest.
    const parent =
      !countyConstituency && p.parent_uat_siruta != null
        ? contestsByJurisdiction.get('uat:' + p.parent_uat_siruta)
        : undefined;
    const county =
      countyConstituency && p.county_code !== null
        ? contestsByJurisdiction.get('county:' + p.county_code)
        : undefined;
    const matches =
      contestsByJurisdiction.get(placeKey) ??
      county ??
      parent ??
      contestsByJurisdiction.get('national') ??
      [];
    const contest = applicableContest(matches);
    if (contest !== undefined) targetContestByPlace.set(placeKey, contest.contest_key);
    rows.set(placeKey, {
      place: { placeKey, name: p.name, countyCode: p.county_code, countyName: null },
      jurisdictionKey: contest?.jurisdiction_key ?? null,
      ambiguousContest: matches.length > 1 && contest === undefined,
      annulled: anchor.status === 'annulled' || contest?.status === 'annulled',
      turnout: [],
      tallies: [],
    });
  }
  if (targetContestByPlace.size > 0) {
    const contestKeys = [...new Set(targetContestByPlace.values())];
    const scopeKeys = countyCode == null ? null : [...targetContestByPlace.keys()];
    const tallyBase = sql`select ${TALLY_COLUMNS} ${TALLY_FROM}
      where t.publication_id = ${publicationId}::bigint and t.occurrence_key = ${occurrenceKey}
        and t.office = ${office} and t.scope_type = 'uat' and t.contest_key = any(${contestKeys}::text[])
        ${scopeKeys === null ? sql`` : sql`and t.scope_key = any(${scopeKeys}::text[])`}`;
    type MapTallyRow = Omit<TallyRow, 'reported_labels' | 'reported_label'>;
    const votes =
      await sql<MapTallyRow>`${tallyBase} and t.measure = 'votes' and t.allocation_phase = 'none'`.execute(
        trx
      );
    const awards =
      office === 'mayor' || office === 'general_mayor'
        ? (
            await sql<MapTallyRow>`${tallyBase} and t.measure = 'mandates' and t.allocation_phase = 'final'`.execute(
              trx
            )
          ).rows
        : [];
    for (const t of [...votes.rows, ...awards]) {
      if (targetContestByPlace.get(t.scope_key) !== t.contest_key) continue;
      const tally = toTallyRecord({ ...t, reported_labels: [], reported_label: '' });
      if (tally.isErr()) return err(tally.error);
      rows.get(t.scope_key)?.tallies.push(tally.value);
    }
    const turnout = await sql<TurnoutRow>`${TURNOUT_SELECT}
      where f.publication_id = ${publicationId}::bigint and f.occurrence_key = ${occurrenceKey} and f.office = ${office}
        and f.scope_type = 'uat' and f.contest_key = any(${contestKeys}::text[])
        ${scopeKeys === null ? sql`` : sql`and f.scope_key = any(${scopeKeys}::text[])`}
        and f.measure in ('registered','voted','valid')`.execute(trx);
    for (const f of turnout.rows) {
      if (targetContestByPlace.get(f.scope_key) === f.contest_key)
        rows.get(f.scope_key)?.turnout.push(toTurnoutRecord(f));
    }
  }
  const coverage = await sql<ElectionCoverageRecord>`
    select measure, allocation_phase as "allocationPhase", scope_key as "scopeKey", state, issues
    from elections.figure_coverage where ${generation} and scope_type = 'uat'
      and (scope_key is null or scope_key = any(${[...rows.keys()]}::text[]))
      and ((measure in ('votes','turnout:valid','turnout:voted','turnout:registered') and allocation_phase = 'none')
        or (measure='mandates' and allocation_phase='final'))`.execute(trx);
  // A retired UAT can have its own contest, or only a turnout figure. Discover scopes
  // independently of the roster-derived targets and of the measures used by map columns.
  const figureScope = sql`${generation} and scope_type = 'uat'`;
  const countyFilter =
    countyCode == null
      ? sql``
      : sql`and s.contest_key = any(${(contestsByJurisdiction.get('county:' + countyCode) ?? []).map((c) => c.contest_key)}::text[])`;
  // Every existing reference vetoes an unmatched key, including a restricted reference.
  const unmatched = await sql<{ scope_key: string }>`
    with figure_scopes as (
      select contest_key, scope_key from elections.result_tallies where ${figureScope}
      union
      select contest_key, scope_key from elections.turnout_figures where ${figureScope}
    )
    select distinct s.scope_key from figure_scopes s
    where not exists (select 1 from core.territories r
      where r.siruta_code = substr(s.scope_key, 5))
      ${countyFilter}
    order by s.scope_key
  `.execute(trx);
  return ok({
    publicationId,
    rows: [...rows.values()],
    coverage: coverage.rows,
    unmatchedPlaceKeys: unmatched.rows.map((r) => r.scope_key),
  });
};

// ── Repository ──

export const makeElectionsRepo = (db: Db, enabled = false): ElectionsRepository => ({
  listEvents: async (request) => {
    if (!enabled) return err(disabled());
    return readOnly(db, async (trx) => {
      const total = (
        await sql<{
          total: string;
        }>`select count(*)::text as total from elections.serving_active`.execute(trx)
      ).rows[0]?.total;
      const count = exactCount(total);
      if (count.isErr()) return err(count.error);
      const rows = (
        await sql<EventRow>`${EVENT_SELECT} order by a.event_key collate "C" ${page(request)}`.execute(
          trx
        )
      ).rows;
      const items = await toEventRecords(trx, rows);
      if (items.isErr()) return err(items.error);
      return ok({ items: items.value, total: count.value });
    });
  },

  eventByKey: async (eventKey) => {
    if (!enabled) return err(disabled());
    return readOnly(db, async (trx) => {
      const rows = (
        await sql<EventRow>`${EVENT_SELECT} where a.event_key = ${eventKey}`.execute(trx)
      ).rows;
      const row = rows[0];
      if (row === undefined) return ok(null);
      const events = await toEventRecords(trx, [row]);
      if (events.isErr()) return err(events.error);
      const event = events.value[0];
      if (event === undefined) return err(databaseError('Elections event vanished mid-read.'));
      return ok(event);
    });
  },

  listContests: async (request) => {
    if (!enabled) return err(disabled());
    return readOnly(db, async (trx) => {
      const anchor = await occurrenceAnchor(trx, request.occurrenceKey);
      if (anchor.isErr()) return err(anchor.error);
      if (anchor.value === null) return ok(null);
      const publicationId = anchor.value.publication_id;
      const offices = inValues(request.filter, 'offices');
      const statuses = inValues(request.filter, 'statuses');
      const types = inValues(request.filter, 'jurisdictionTypes');
      const counties = inValues(request.filter, 'countyCodes');
      const where = sql`
        where c.publication_id = ${publicationId}::bigint and c.occurrence_key = ${request.occurrenceKey}
        ${offices === undefined ? sql`` : sql`and c.office = any(${[...offices]}::text[])`}
        ${statuses === undefined ? sql`` : sql`and c.status = any(${[...statuses]}::text[])`}
        ${types === undefined ? sql`` : sql`and split_part(c.jurisdiction_key, ':', 1) = any(${[...types]}::text[])`}
        ${counties === undefined ? sql`` : sql`and p.place_county_code = any(${[...counties]}::text[])`}`;
      const total = (
        await sql<{ total: string }>`
          select count(*)::text as total from (${CONTEST_SELECT} ${where}) as matched
        `.execute(trx)
      ).rows[0]?.total;
      const count = exactCount(total);
      if (count.isErr()) return err(count.error);
      const rows = (
        await sql<ContestRow>`
          ${CONTEST_SELECT} ${where} order by c.contest_key collate "C" ${page(request)}
        `.execute(trx)
      ).rows;
      const items = await raceInputs(trx, publicationId, rows);
      if (items.isErr()) return err(items.error);
      return ok({ items: items.value, total: count.value });
    });
  },

  contestByKey: async (contestKey) => {
    if (!enabled) return err(disabled());
    return readOnly(db, async (trx) => {
      const rows = (
        await sql<ContestRow>`${CONTEST_SELECT} where c.contest_key = ${contestKey} limit 2`.execute(
          trx
        )
      ).rows;
      if (rows.length > 1) return err(databaseError('Elections contest is active twice.'));
      const row = rows[0];
      if (row === undefined) return ok(null);
      const items = await raceInputs(trx, row.publication_id, [row]);
      if (items.isErr()) return err(items.error);
      return ok(items.value[0] ?? null);
    });
  },

  result: async (request) => {
    if (!enabled) return err(disabled());
    return readOnly(db, async (trx) => {
      const anchor = await occurrenceAnchor(trx, request.occurrenceKey);
      if (anchor.isErr()) return err(anchor.error);
      if (anchor.value === null) return ok(null);
      const scope: FigureScope = {
        publicationId: anchor.value.publication_id,
        occurrenceKey: request.occurrenceKey,
        office: request.office,
        contestKey: request.contestKey,
        includeCandidate: request.includeCandidate === true,
      };
      const contest = await contestIn(trx, scope);
      if (contest === null) return ok(null);
      const figures = await figuresOf(
        trx,
        scope,
        [request.scopeKey],
        parsePlaceKey(request.scopeKey)?.placeType
      );
      if (figures.isErr()) return err(figures.error);
      const found: ScopedFigures = figures.value.get(request.scopeKey) ?? {
        tallies: [],
        turnout: [],
      };
      const coverageRows = (
        await sql<{
          measure: string;
          allocation_phase: string;
          scope_key: string | null;
          state: string;
          issues: string[];
        }>`
          select v.measure, v.allocation_phase, v.scope_key, v.state, v.issues
          from elections.figure_coverage v
          where v.publication_id = ${scope.publicationId}::bigint
            and v.occurrence_key = ${request.occurrenceKey} and v.office = ${request.office}
            and v.scope_type = split_part(${request.scopeKey}, ':', 1)
            and (v.scope_key = ${request.scopeKey} or v.scope_key is null)
          order by v.measure collate "C", v.allocation_phase collate "C", v.scope_key nulls first
        `.execute(trx)
      ).rows;
      const isJurisdiction = contest?.jurisdiction_key === request.scopeKey;
      const placeSpecific = coverageRows.some((row) => row.scope_key !== null);
      if (
        found.tallies.length === 0 &&
        found.turnout.length === 0 &&
        !placeSpecific &&
        !isJurisdiction
      )
        return ok(null);
      const contestRecord = contest === undefined ? null : toContestRecord(contest);
      // The contest's own place came with it, through the same join.
      const place = isJurisdiction
        ? contestRecord?.jurisdiction
        : (await placesOf(trx, [request.scopeKey])).get(request.scopeKey);
      if (place === undefined) return err(databaseError('Elections place vanished mid-read.'));
      const coverage: ElectionCoverageRecord[] = coverageRows.map((row) => ({
        measure: row.measure,
        allocationPhase: row.allocation_phase,
        scopeKey: row.scope_key,
        state: row.state,
        issues: row.issues,
      }));
      const record: ElectionResultRecord = {
        occurrenceKey: request.occurrenceKey,
        eventKey: anchor.value.event_key,
        office: request.office,
        contest: contestRecord,
        place:
          found.reportedPlaceName === undefined
            ? place
            : { ...place, name: found.reportedPlaceName },
        tallies: found.tallies,
        turnout: found.turnout,
        coverage,
      };
      return ok(record);
    });
  },

  listResultScopes: async (request) => {
    if (!enabled) return err(disabled());
    return readOnly(db, async (trx) => {
      const anchor = await occurrenceAnchor(trx, request.occurrenceKey);
      if (anchor.isErr()) return err(anchor.error);
      if (anchor.value === null) return ok(null);
      const scope: FigureScope = {
        publicationId: anchor.value.publication_id,
        occurrenceKey: request.occurrenceKey,
        office: request.office,
        contestKey: request.contestKey,
        includeCandidate: request.includeCandidate === true,
      };
      const contest = await contestIn(trx, scope);
      if (contest === null) return ok(null);
      const own = contest === undefined ? null : contest.jurisdiction_key;
      const scopes = figureScopeKeys(scope, request.scopeType);
      const children = sql`
        select s.scope_key from (${scopes}) as s
        ${own === null ? sql`` : sql`where s.scope_key <> ${own}`}`;
      // Filter the whole population before counting and paging. Current names,
      // county and SIRUTA codes and the name printed on a historical return are
      // searchable. The kind in a key is searched only by a term that begins with
      // one ("county:NT"): "nt" and "at" are inside every "county:" and "uat:".
      const term = request.placeSearch
        ?.trim()
        .toLowerCase()
        .normalize('NFD')
        .replace(/\p{M}/gu, '');
      const searchedKey = /^(?:county|uat):/u.test(term ?? '')
        ? sql`s.scope_key`
        : sql`regexp_replace(s.scope_key, '^(county|uat):', '')`;
      const matches = (value: RawBuilder<unknown>) =>
        sql`strpos(translate(lower(${value}), 'ăâîșşțţĂÂÎȘŞȚŢ', 'aaissttaaisstt'), ${term}) > 0`;
      const filtered =
        term === undefined
          ? children
          : sql`
        select s.scope_key from (${children}) s
        where ${matches(searchedKey)}
          or s.scope_key in (
            select case when ${request.scopeType}='county' then 'county:'||r.county_code else 'uat:'||r.siruta_code end
            from core.territories r
            where r.privacy_class = 'public'
              and ((${request.scopeType}='county' and r.county_code is not null and ${matches(sql.ref('r.county_name'))})
               or (${request.scopeType}='uat' and r.siruta_code is not null and ${matches(sql.ref('r.name'))}))
          )
          or s.scope_key in (
            select t.scope_key from elections.result_tallies t
            where t.publication_id=${scope.publicationId}::bigint and t.occurrence_key=${scope.occurrenceKey}
              and t.office=${scope.office} and ${contestIs(sql.ref('t.contest_key'), scope.contestKey)}
              and t.scope_type=${request.scopeType} and ${matches(historicalPlaceLabel)}
          )`;
      const total = (
        await sql<{
          total: string;
        }>`select count(*)::text as total from (${filtered}) as c`.execute(trx)
      ).rows[0]?.total;
      const count = exactCount(total);
      if (count.isErr()) return err(count.error);
      const keys = (
        await sql<{ scope_key: string }>`
          ${filtered} order by s.scope_key collate "C" ${page(request)}
        `.execute(trx)
      ).rows.map((row) => row.scope_key);
      const figures = await figuresOf(trx, scope, keys, request.scopeType);
      if (figures.isErr()) return err(figures.error);
      const places = await placesOf(trx, keys);
      const items: ElectionScopeFiguresRecord[] = [];
      for (const key of keys) {
        const place = places.get(key);
        const found = figures.value.get(key);
        if (place === undefined || found === undefined)
          return err(databaseError('Elections scope vanished mid-read.'));
        items.push({
          place:
            found.reportedPlaceName === undefined
              ? place
              : { ...place, name: found.reportedPlaceName },
          tallies: found.tallies,
          turnout: found.turnout,
        });
      }
      return ok({
        items,
        total: count.value,
        occurrenceStatus: anchor.value.status,
        contestStatus: contest?.status ?? null,
      });
    });
  },

  uatTable: async (request) => {
    if (!enabled) return err(disabled());
    return readOnly(db, async (trx) => {
      const anchor = await occurrenceAnchor(trx, request.occurrenceKey);
      if (anchor.isErr()) return err(anchor.error);
      return anchor.value === null ? ok(null) : readUatRows(trx, anchor.value, request);
    });
  },

  listCompetitors: async (request) => {
    if (!enabled) return err(disabled());
    return readOnly(db, async (trx) => {
      const publication = (
        await sql<{ publication_id: string }>`
          select a.publication_id::text as publication_id from elections.serving_active a
          where a.event_key = ${request.eventKey}
        `.execute(trx)
      ).rows[0]?.publication_id;
      if (publication === undefined) return ok(null);
      const kinds = inValues(request.filter, 'kinds');
      const where = sql`
        where k.publication_id = ${publication}::bigint
        ${kinds === undefined ? sql`` : sql`and k.competitor_kind = any(${[...kinds]}::text[])`}`;
      const total = (
        await sql<{ total: string }>`
          select count(*)::text as total from elections.serving_competitors k ${where}
        `.execute(trx)
      ).rows[0]?.total;
      const count = exactCount(total);
      if (count.isErr()) return err(count.error);
      const rows = (
        await sql<{
          competitor_key: string;
          competitor_kind: string;
          actor_key: string | null;
          display_label: string;
          reported_labels: string[];
        }>`
          select k.competitor_key, k.competitor_kind, k.actor_key, k.display_label, k.reported_labels
          from elections.serving_competitors k ${where}
          order by k.competitor_key collate "C" ${page(request)}
        `.execute(trx)
      ).rows;
      const items: ElectionCompetitorRecord[] = rows.map((row) => ({
        competitorKey: row.competitor_key,
        kind: row.competitor_kind,
        actorKey: row.actor_key,
        label: row.display_label,
        reportedLabels: row.reported_labels,
      }));
      const result: ElectionRecordPage<ElectionCompetitorRecord> = { items, total: count.value };
      return ok(result);
    });
  },
});
