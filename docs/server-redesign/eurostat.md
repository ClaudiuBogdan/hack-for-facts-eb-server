# Eurostat pilot

The standalone redesign API includes [Eurostat](../../src/modules/eurostat/index.ts)
only when `EUROSTAT_ENABLED=true`. Leave it off until the scraper owns a validated
release, the API reader has restricted read access, and rights are approved.
The API makes no upstream requests. There is no write path or extraction
queue in the server. An unavailable current release returns 503. An unknown
pin returns 404.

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

1. Search with `q=șomaj` or a code. Read `available` before requesting values.
   Catalogue coverage by country does not establish an observation.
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
a small numeric chart projection. No implicit total or currency conversion
is applied.

## Limits and qualification

Each read uses a read-only repeatable-read transaction. The gate admits four
active reads and sixteen queued per server process. Statements time out at
five seconds. REST and GraphQL share a caller limit of 240 reads per minute.
MCP uses the host limiter. Page sizes are 1 to 100. The series reader also
bounds cells and encoded bytes. The MCP payload budget is 256 KiB. Transfer
limits and rate settings need a concurrency rehearsal before deployment.

On 31 December 2026 a disposable database supplied all six reads. The
five MCP handlers, GraphQL schema and private Fastify plugin were exercised.
The deployed MCP endpoint, grants and external clients remain unqualified.
Source-side receipt checks and measurements are in the scraper's Eurostat
pilot runbook. No automatic refresh is scheduled.

## Before expansion

The disposable pilot uses numeric keyset positions for series and offsets
for catalogue and member pages. The release pin is required on continuation.
A position is not signed or bound to the rest of the filters. Bind cursors to
the release, query and access scope before introducing restricted series.
Keep the six-product public allowlist until that work and the source review
are complete.

The all-sources fixture opts into Eurostat so schema and paging inventory
checks can discover it. The standalone runtime still defaults to off.
