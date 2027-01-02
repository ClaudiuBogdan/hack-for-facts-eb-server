# Eurostat pilot

The standalone redesign API includes [Eurostat](../../src/modules/eurostat/index.ts)
only when `EUROSTAT_ENABLED=true`. Leave it off until the [rollout](#rollout)
conditions are met. The API makes no upstream requests. The serving connection stays read-only.
A separate login can submit a public code to the raw queue.

## Romanian catalogue text

Search and describe preserve Eurostat's English title and category paths.
`metadata.unofficialRo` contains the unofficial Transparenta.eu title, paths
and review digest for that publication. The plain-text description is included
only on the dataset read when available. REST, GraphQL and MCP use the same
reader. A missing migration, missing SELECT access to `eurostat.dataset_ro`
or a release with no translation keeps the English response and search index.

The scraper publishes one complete, immutable translation per catalogue.
The bilingual index includes English and Romanian in the same row so a
mixed-language query still uses the trigram index. Load and verify it before
opening discovery to users. Send the first page's `searchVersion` alongside `publication` on every later
page. This pins the original search or a specific translation digest even if
translations are activated during a visit. Older clients without this argument
should restart pagination at activation.

## Releases

The catalogue can be published before the datasets with values are ready.
`eurostat.publication.kind` says what a release holds.

| Kind | Holds | Pointers it moves |
| --- | --- | --- |
| `full` | catalogue, values, explorer series | `current_release` and `current_catalogue` |
| `catalogue` | catalogue only | `current_catalogue` |

Without `publication`, the explorer reads `current_release` and every other read
uses `current_catalogue`. With `publication`, a read uses exactly that published
release. No read falls back to another release or mixes two of them.

`available` describes only the release that was read. It is always false in a
catalogue release, even when an older full release has the values.

| State | REST | GraphQL code |
| --- | --- | --- |
| The pointer for the read is not set | 503 `ServiceUnavailable` | `SERVICE_UNAVAILABLE` |
| The explorer has only a catalogue, by default or by pin | 404 `CATALOGUE_ONLY` | `CATALOGUE_ONLY` |
| The pinned release is not published | 404 `NotFound` | `NOT_FOUND` |
| The full release has no explorer series | 503 `ServiceUnavailable` | `SERVICE_UNAVAILABLE` |

REST puts the name in `error`, beside `ok: false`, `message` and `requestId`.
After `CATALOGUE_ONLY` a client can still offer the catalogue. The explorer
counts as having only a catalogue when `current_release` is not set but
`current_catalogue` is. With neither, it returns 503. The access log records
`CATALOGUE_ONLY` as `OTHER`.

## Reads

Use GET under `/api/v1/eurostat/`. GraphQL exposes the corresponding fields
under `Query`. The MCP server registers five read tools.

| REST | GraphQL | MCP |
| --- | --- | --- |
| search | eurostatDatasets | search_eurostat_datasets |
| describe | eurostatDataset | describe_eurostat_dataset |
| members | eurostatDimensionValues | list_eurostat_dimension_values |
| series | eurostatSeries | get_eurostat_series |
| compare | eurostatComparison | compare_eurostat_series |
| explorer | eurostatExplorer | UI projection only |

A search page has these fields on all three transports:

| Field | Meaning |
| --- | --- |
| `publication` | The release the items were read from. |
| `fullPublication` | The latest full release, whichever release was searched. Null when none is published. It is an id to pin; the items do not come from it. |
| `total` | The exact number of public datasets in `publication`. Given only on the first page (`after` is 0) of a search without text. Null otherwise, which means not counted, never zero. |
| `items` | The datasets, each with its own `available`. |
| `next` | The `after` of the next page. Null on the last page. |

1. Search with `q=șomaj` or a code; an exact code comes first. Omit `q` to
   browse the whole catalogue by page, datasets with values first. Read
   `available` before requesting values. Catalogue coverage by country does not
   establish an observation. If `available` is false and `fullPublication` is
   set and differs from `publication`, search again with `publication` set to
   `fullPublication`, and send that id in the next steps. Otherwise read the
   values at `sourceUrl`. The MCP tools give the same guidance. Only search
   returns `fullPublication`.
2. Describe `code=UNE_RT_A` and inspect `axis=age` with members. Keep the
   returned `publication` for subsequent requests. Use `next` as `after`
   until null. A positive cursor needs a pin.
3. For series use a subset of dimension pins. For comparison pin every axis
   including geo and pass another geography in peer. REST takes URL-encoded
   JSON in filters. GraphQL takes a list of axis and member pairs. MCP takes
   an object. For example, the following arguments compare annual balances.

```json
{
  "code": "GOV_10DD_EDPT1",
  "filters": {"freq":"A","sector":"S13","na_item":"B9","unit":"PC_GDP","geo":"RO"},
  "peer": "EU27_2020",
  "period": "2025"
}
```

A missing cell retains its flag and null. An absent series has no cells.
Decimal observations and differences are strings. The explorer alone reads
a small numeric chart projection. Observations are never summed or converted
between currencies.

### Ranges of periods

Series accept `fromPeriod` and `toPeriod`, both included, or one `period`, not
both. Either end can be left out.

- The range runs from the first day of `fromPeriod` to the last day of
  `toPeriod`. The two can have different frequencies.
- It returns the periods wholly inside, of every frequency in the dataset.
  From `2020-03` the year `2020` is left out, because its value also covers
  January and February. A week counts by its Thursday, as in ISO 8601.
- The ends need not exist in the dataset. `range.periods` in the answer says
  what was covered. A range with no period at all is a 400 that names the
  periods the dataset has.
- `LTAA`, Eurostat's long-term annual average, has no dates. No range includes
  it; `range.undated` names it, and `period=LTAA` reads it. Without a period or
  a range it is returned with the rest.

A shorter range also allows more series on one page. `next` is set whenever a
series was left out. Keep the same filters and range on every page.

### Members that go together

Members accept the same `filters` as series. The list then has only members of
series that match, and `total` counts those. Leave the listed axis out of the
filters; with it pinned, the list has at most that one member. With `axis=time`
the list has the periods where a matching series has a value or a flag. An
empty list has a `note`. Without filters the answer is unchanged.

## Limits and qualification

When the filters leave at most 1,000 possible series, each is looked up by its
exact key. Broader filters use the general index or a scan and can reach the
statement timeout, which is an error, never a partial list. Filtered members
of a very large dataset are the most exposed.

Each process keeps up to 16 MiB (as JSON) of series pages, filtered member
lists and explorer series. This is safe because a published release cannot be
edited. The release pointer, the public status of the dataset and its
translation are still read from the database every time. These paths have not
been measured or run against a database yet.

Each read uses a read-only repeatable-read transaction. The gate admits four
active reads and sixteen queued per server process. Statements time out at
five seconds. REST and GraphQL share a caller limit of 240 reads per minute.
MCP uses the host limiter. Page sizes are 1 to 100. The series reader also
bounds cells and encoded bytes. The MCP payload budget is 256 KiB. Transfer
limits and rate settings need a concurrency rehearsal before deployment.

On 31 December 2026 a disposable database supplied all six reads. The
five MCP handlers, GraphQL schema and private Fastify plugin were exercised.
That run came before catalogue releases, `fullPublication` and `total`, so it
does not cover them. The deployed MCP endpoint, grants and external clients remain unqualified.
Source-side receipt checks and measurements are in the scraper's Eurostat
pilot runbook. No automatic refresh is scheduled.

## Rollout

Each step needs the one before it. Migrations and publishing belong to the
scraper; deployment and activation need their own approval.

1. Migrate the database: add `publication.kind` (default `full`), create
   `current_catalogue`, and point it at the existing full release, if any.
2. Give the API role read access to `publication`, `current_release`,
   `current_catalogue`, `dataset`, `product` and `series`. Search reads both
   pointers.
3. Publish a validated release with approved rights. A catalogue release is
   enough to start; the explorer then returns `CATALOGUE_ONLY`.
4. Deploy this API version and set `EUROSTAT_ENABLED=true`. Without step 1 its
   reads fail.
5. Check the running API: an empty search returns `total`, `fullPublication` is
   an id or null as expected, and the explorer returns series or
   `CATALOGUE_ONLY`.
6. Release the client that uses `fullPublication`, `total` and `CATALOGUE_ONLY`.

To roll back, take back the client first, then the API. Keep the new column and
table while this API version runs.

Check these cases before activation: only a catalogue, a catalogue newer than
the full release, both pointers on one release, a pin to an older release, and
no release at all.

## Before expansion

The disposable pilot uses numeric keyset positions for series and offsets
for catalogue and member pages. The release pin is required on continuation.
A position is not signed or bound to the rest of the filters. Bind cursors to
the release, query and access scope before introducing restricted series.
Keep the six-product public allowlist until that work and the source review
are complete.

The all-sources fixture opts into Eurostat so schema and paging inventory
checks can discover it. The standalone runtime still defaults to off.

When the client URL is configured, MCP search hits and dataset descriptions
also include `datasetUrl`. It opens the site's dataset page at the publication
that answered the query, even when only catalogue metadata is available.
`sourceUrl` still points to Eurostat. Use `metadata.unofficialRo` for Romanian
labels and retain the original English title for attribution.

## Demand cache on shared dev

Search only reads the catalogue. When values are missing, `cacheStatus=pending`
means that readers can check again. Only `admission=accepted` confirms that the
inbox recorded a request or already had active work for the code. The optional
`admission` field has the same meaning in REST and MCP.

| Admission | What the reader knows |
| --- | --- |
| `accepted` | Check again shortly for verified values. Extraction may still fail. |
| `declined` | The inbox refused this attempt or the API throttled it. Previous work may still finish. |
| `unknown` | Confirmation was unavailable. The request may still commit. Retry the same code after a delay. |
| Absent | No receipt is available. Older servers and reads without a new submission omit it. |

An eligible cold read waits up to 500 ms after the read transaction ends.
Concurrent callers for one code share the attempt. The 15-second cooldown
limits submissions and says nothing about earlier results. Stale reads return
saved figures immediately and can trigger a background check. An explicit
`snapshot` never requests work, even when it is the current version and due
for a check. A current catalogue ID alone still permits a request.

The API sends only the public code through one of two channels.

- With no queue URL it uses PostgreSQL `eurostat_demand` notifications. A later
  request must retry if the listener was offline.
- With `EUROSTAT_QUEUE_DATABASE_URL` it calls only
  `eurostat_raw.enqueue_demand(text)`. Use a separate login with CONNECT,
  schema USAGE and function EXECUTE only. Include the port and no URL options.
  Set `EUROSTAT_QUEUE_DB_CA_FILE` to the database CA, and for an IP address
  set `EUROSTAT_QUEUE_DB_TLS_SERVERNAME` to the certificate DNS name.
  The two-connection pool is independent of the serving pool. An admitted
  request survives worker downtime. Admission is bounded and may be refused.
  Check `eurostat_demand` log events for delivery failures. The API does
  not retry via notifications when this connection fails.

Roll out readers before publishing a catalogue that references earlier cached
series. Deploy the independent worker and verify its queue before setting the
URL. Remove the three queue settings to restore notification delivery, keeping
the old listener available until the new delivery path has been verified.

The scraper checks Eurostat on a hit when 24 hours have elapsed since the
last successful check. The serving snapshot stays readable while checking and
on failure. A new snapshot becomes visible only after validation. The six
curated datasets continue to use their immutable publication.

For cached figures carry both `publication` and `snapshot` on all subsequent
queries, including page two. The snapshot is the compressed source digest.
Search order stays stable as the cache fills. Member filters, period ranges
and the version are part of the key for repeated series reads. A database
without the cache tables or reader grants still serves the published catalogue.
