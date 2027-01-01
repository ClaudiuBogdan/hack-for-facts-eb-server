# 16 — Elections

> Conforms to [`00-foundation-shared-kernel.md`](./00-foundation-shared-kernel.md),
> with the one deviation stated in §6. Module: `src/modules/elections/`. Flag:
> `ELECTIONS_ENABLED` (default `false`; `true` only in the Chronos dev overlay).

## 1. Summary & data status

Romanian election results, party-level: votes and mandates per competitor, turnout
and coverage at UAT, county, diaspora and national scope, for every event the
scrapper has published in its serving model (scrapper
`prod-db/elections-strategy/SERVING_MODEL_DESIGN.md`, prod migration
`20261020T140000__elections_serving_generations`). On 2026-10-21 these are
`ro:local:2024` and `ro:parliamentary:2020`; further events arrive as the scrapper
publishes them. The legacy `elections.result_rows` table and the catalog and county
source report over it were retired on 2026-10-21 (user decision; scrapper prod
migration `20261021T090000`).

The scrapper owns the data and the decisions behind it. Each event has one active,
audited generation; the server reads only that generation.

## 2. Schema → domain model

| Source                                                 | Model (`core/types.ts`)                                                  |
| ------------------------------------------------------ | ------------------------------------------------------------------------ |
| `serving_active` (event, publication, activation time) | `ElectionEvent.publication`                                              |
| `serving_occurrences` + contest counts per office      | `ElectionOccurrence` (one ballot day; round and kind are attributes)     |
| `serving_contests` + `core.territories` names          | `ElectionContest`, `ElectionPlace`                                       |
| `serving_competitors`                                  | `ElectionCompetitor` (party and minority keys are the spine `actor_key`) |
| `result_tallies`                                       | `ElectionTally` (votes, and mandates per allocation phase)               |
| `serving_candidacies` + `candidate_tallies`            | `ElectionTally.candidate` (printed public ballot name)                   |
| `turnout_figures`                                      | `ElectionTurnoutFigure`                                                  |
| `figure_coverage`                                      | `ElectionCoverageCell`                                                   |

A result read first resolves the active publication of its event (through the
`active_*` views), then reads that publication's rows by `publication_id`, in one
read-only, repeatable-read transaction with a 5 s statement timeout. An event's
family and year are parts of its key (`ro:<family>:<year>[:<first ballot date>]`).
Place lookups, searches and place sitemap entries use public rows of `core.territories`.
Diaspora and national places have no reference name. A historical UAT can retain the
name printed on a presidential, European Parliament or referendum return carrying
`HISTORICAL_UAT_BOUNDARIES`. Place search includes that printed name.

The public candidate projection contains only the ballot label. Candidacy keys, candidate-level
vote totals, decision ids, source pointers, source selections, manifests, `attrs` and inactive
generations stay internal.

## 3. Figure rules

- Values are non-negative integers served as decimal strings; 0 means the source
  printed 0, and a missing figure has no row. Every figure keeps its status
  (`VERIFIED`, `UNCHECKED`, `SUSPECT`), construction, source level, finality,
  completeness, diaspora inclusion and issues.
- Issues are public codes (`ELECTION_ISSUE_CODES`): only `MISSING_SCOPE` keeps its
  detail, a place key. Any other detail can name an internal decision and is
  dropped; an unknown code fails the response.
- A vote share is of the same scope's valid votes, only when both count the same
  voters (completeness, missing places, diaspora inclusion, all voters).
- Participation (voted / registered) only when both are complete, unflagged and not
  SUSPECT, and never for the diaspora (its registration does not bound it). One flag
  does not withhold it: `HISTORICAL_UAT_BOUNDARIES` at a locality, which is about
  comparing elections, not about the place's own two counts.
  The 2016, 2020 and 2024 parliamentary returns, the 2024 local election and the 2021 and 2025 local by-elections include supplementary lists in item a. The result reader adds `PROTOCOL_LIST_TOTAL` to this registered figure and withholds the participation percentage.
- A race (leader, runner-up, margin in votes and points, tie) only inside a
  contest, only when every vote tally of the place counts the same voters and none
  is SUSPECT; it carries their status, completeness, finality and issues. A leader
  is never a winner; votes are never mandates; mandate phases are never summed.
- A source can mark attendance with `TURNOUT_INCLUDES_SUPPLEMENTARY_VOTERS` when all attendees at a place are compared with its local permanent roll. The public response preserves the counts and valid-vote shares and withholds the computed participation rate. In the 2009 referendum some BEC published locality ratios exceed 100%.
- A published zero at every field of an ordinary station can qualify its local and county registration figures with `ZERO_ORDINARY_STATION_RETURN`. Preserve those source values. Report no race when every competitor has zero votes.
- All arithmetic is integer (BigInt); percentages round half-up to two decimals.

## 4. Surfaces

| REST (`/api/v1/elections`)                                                   | GraphQL                     | MCP                           |
| ---------------------------------------------------------------------------- | --------------------------- | ----------------------------- |
| `GET /issue-descriptions`                                                    | `electionIssueDescriptions` | —                             |
| `GET /events`                                                                | `electionEvents`            | `list_election_events`        |
| `GET /events/lookup?eventKey`                                                | `electionEvent`             | `get_election_event`          |
| `GET /contests?occurrenceKey&offices&statuses&jurisdictionTypes&countyCodes` | `electionContests`          | `list_election_contests`      |
| `GET /contests/lookup?contestKey`                                            | `electionContest`           | —                             |
| `GET /results/lookup?occurrenceKey&office&scopeKey[&contestKey]`             | `electionResult`            | `get_election_result`         |
| `GET /results?occurrenceKey&office&scopeType[&contestKey][&placeSearch]`     | `electionResultScopes`      | `list_election_result_scopes` |
| `GET /uat-table?occurrenceKey&office[&countyCode][&actorKeys]`               | `electionUatTable`          | —                             |
| `GET /competitors?eventKey&kinds`                                            | `electionCompetitors`       | `list_election_competitors`   |

All three call the same usecases. REST decodes the query, checks it against a
TypeBox schema per route, and answers with the shared envelope and
`Cache-Control: no-store`.

### Result detail and scope lists

For Chamber and Senate, a county or diaspora request without a contest first uses the published
office aggregate at that place. If either tallies or turnout exist there, that aggregate supplies
the entire row, including any missing measures. Otherwise the reader uses the figures of the
unique constituency contest whose jurisdiction equals that place in the active publication,
occurrence and office. Both the list and the detail preserve the contest's tallies, turnout
and participation. `contest` and `race` stay null on the office aggregate. A place enters the
list only when it has figures. A national minority contest has a different jurisdiction.

`placeSearch` keeps the places whose name, printed historical name, county code or SIRUTA
contains the text, without diacritics. The kind in a key (`county:`, `uat:`) is searched only
by a text that begins with one, so a full key finds its own place.

For each office, the event catalogue’s `firstCountyTotal` is the first place key in that same
county list, ordered with PostgreSQL’s `"C"` collation. An edition with figures only for Alba
returns `county:AB`. An office with no eligible county figures returns null.

On REST and GraphQL, a vote tally inside a mayor, general mayor, county council president or
president contest can carry `candidate: { label }`. Both the candidacy and its tally must be public
and match the publication, contest and competitor. The tally must also match the occurrence,
office and requested scope. An alliance recorded as a `list` can sponsor one candidate in a single-seat
contest. Zero or multiple public matches yield null, even when printed names coincide. Mandates,
aggregate buckets, office aggregates and all multi-seat contests also yield a null candidate.
Only the REST and GraphQL result detail and scope list read ballot names.

`electionIssueDescriptions` and `GET /api/v1/elections/issue-descriptions` return the same
unpaged public glossary with one Romanian description per accepted issue code. For a qualified
issue such as `MISSING_SCOPE:county:AB`, look up the portion before the first colon.

### UAT table

`electionUatTable(occurrenceKey: ID!, office: String!, countyCode: String, actorKeys: [String!])`
and its REST mirror serve one unpaged public analysis read. Anonymous clients can read the entire
table with paging enforcement enabled. Page two of `electionResultScopes` still requires sign-in.
The office must occur on that ballot, the county must exist in the public territory reference,
and the request may include at most 12 actor keys. Repeat `actorKeys` in the REST query string.
Use the public actor spine's lowercase ASCII letters and digits, with single hyphens between
words (for example `partidul-a`). The API rejects contest-local keys and runs of 11 or more digits.
A well-formed actor key with no tally yields null cells. Each GraphQL operation may select up to
four distinct `electionUatTable` response names, including selections through fragments.

The table carries `publicationId`, `occurrenceKey`, `office` and the nullable filter
`requestedCountyCode`. The `siruta`, `name` and `countyCode` columns describe today's public
UAT roster in SIRUTA order, including each București sector. A published tally or turnout
scope whose SIRUTA has **no row at all** in `core.territories` appears once in
`unmatched.placeKeys` (for example `uat:9010`). `unmatched.count` is the length of this list.
A restricted territory is absent from both the roster and the unmatched inventory. The nationwide
inventory includes places with unknown county. A county cut includes historical scopes identified
by a contest with that county jurisdiction. These keys have no index in the aligned columns.

For each UAT the reader first looks for a published contest at that jurisdiction. Sânger’s 2026
referendum, for example, uses its commune contest. If there is no UAT contest, a county-constituency
office uses the county contest. For other offices, a sector can have its own figures in its parent
municipality's contest, as in the 2024 București referendum. The national contest is the fallback
for every office. Each figure must match both the selected contest and the row's own scope.
The reader pins the active occurrence once and fetches figures by distinct contest key in one
read-only transaction.

Within one jurisdiction, an explicit replacement on that occurrence supersedes the earlier
contest. If several candidates remain, a sole held contest applies. Unresolved duplicates yield
null figures and a place-level `MISSING_SCOPE:uat:<SIRUTA>` quality exception on each figure
column. Other UATs retain their figures.

- Every figure column aligns with `siruta`. Missing values are null. Published zero counts are
  `"0"`. Counts and percentages use the same decimal strings as result detail.
- `registered`, `voted`, `valid` and `participationPercent` use the detail turnout rules,
  including the occurrence-specific registration caveat.
- `leader`, `runnerUp`, their vote counts, `marginVotes`, `marginPoints`, `tied` and
  `competitorCount` use the detail race calculation. A tie has `tied: true`, both display
  slots with their votes and a vote margin of `"0"`. Its points margin is `"0.00"` when
  comparable shares exist and null otherwise. All race cells are null when detail has no race,
  including incomplete or suspect vote rosters. A counted annulled contest keeps the same race
  as detail, carries `CONTAINS_ANNULLED_CONTEST` in its quality, and always has a null `awarded`.
  A single comparable competitor has no runner-up or margins.
- `awarded` requires one positive, published, final, non-suspect `mandates/final` tally of
  exactly one at the UAT jurisdiction of a held single-seat contest. It can identify an award
  on an incomplete vote roster. A lead in votes supplies no allocation evidence.
- `leader`, `runnerUp` and `awarded` are zero-based indices into `competitors`. Its public
  fields are `kind`, `actorKey` and the display `label`, including independent ballot names.
  `actorVotes` contains aligned `votes` and `share` vectors per distinct requested actor, in
  first-requested order.
- `actorVotes.share` and `optionVotes.share` carry the percentage from the corresponding detail
  tally. A share requires an all-voter tally and a positive valid-vote count from the same
  contest at the same scope, with matching geographic completeness, missing places and diaspora
  inclusion. An unqualified share is null even when the table supplies both counts.
- `reportedVotes` sums every reported `votes/none` tally for the place, including actors outside
  the request and competitors without an actor key. It is null for an empty return or when the
  vote rows differ in counted population or geographic coverage. The sum can be available
  even when the valid-vote denominator is missing.
- For a `referendum:*` office, `optionVotes` lists the question's two ballot options in printed
  order (Da, Nu). Tallies are matched by the reviewed keys `option:yes` and `option:no` across
  variations in the stored labels. Each option has a `label` and aligned `votes` and `share`
  vectors, including nulls for missing returns. Other offices return an empty list. REST
  returns the full table and GraphQL returns the selected columns and subfields.
- `qualityDefaults` gives the most frequent quality among rows with unambiguous or absent contests
  for the turnout, race and award columns and for each `actorVotes:<actorKey>` count.
  Apply each `qualityExceptions` entry at its zero-based `placeIndex`
  for `quality.column`. Derived columns carry the least certain status, partial completeness
  if any input is partial, unknown finality for mixed inputs, and the union of public issues.
  `coverageState` is the published state when the relevant coverage cells agree. A place-specific
  cell overrides the UAT default. A default usable state can coexist with a missing figure.

Each request resolves the active publication and the public territory roster. The roster and its
privacy decisions can change independently of an elections publication. Caching this projection
would also require a territory revision or invalidation signal.

### GraphQL tally selections

Both `ElectionResult.tallies` and `ElectionScopeFigures.tallies` accept optional
`measures: [String!]` and `allocationPhases: [ElectionAllocationPhase!]`. Omitting both returns
the full ordered list. An empty list selects no rows. Supplying both selects their intersection,
for example `tallies(measures: ["mandates"], allocationPhases: [final])`. Each field alias filters
the already-computed figures independently. Shares, race, turnout and participation retain their
full-result values.

## 5. Tests

- Unit: `tests/unit/elections/` (figure rules, keys, usecases, compiled SQL over a
  capturing driver).
- Integration: `tests/integration/elections/` (REST, GraphQL and MCP parity over an
  in-memory repository; the real composition mount).
- Real DDL: `tests/e2e/elections-results.test.ts` with
  `vitest.elections-e2e.config.ts`. It applies the two digest-pinned scrapper
  migrations on an external fixture database (`TEST_DATABASE_URL`,
  `ELECTIONS_TEST_FIXTURE_ID`, `SCRAPPER_REPO_ROOT`) and seeds an active
  generation, an inactive sealed generation and an unactivated event.

## 6. Deviation: offset pages on every surface

Foundation §5.3 lets each endpoint choose offset or cursor pagination and §14.4
admits offset with a total where the count is cheap; §6.2 asks GraphQL lists for
Relay connections backed by the REST cursor. Every paginated elections list is a bounded
collection of one active generation with an indexed, exact count (events: a
handful; contests of one occurrence, places of one office, competitors of one
event: at most a few thousand), so REST uses offset pages: `page` ≥ 1, `pageSize`
from 1 to 100, exact `total`. GraphQL and MCP expose the same offset page instead
of a Relay connection, so one page means the same items on all three surfaces.
This is the module's one deviation; a cursor would replace it if a list grows
beyond a cheap exact count.
