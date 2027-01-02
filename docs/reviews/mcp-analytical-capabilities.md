# Comparing public records with MCP

A comparison needs a common population, reporting period, unit and counting rule. The examples below use invented records. The [guide to five other datasets](mcp-analytical-domains.md) covers enterprise ownership, election geography, INS series, municipal disclosures and NGO identity.

## Place a municipality in a spending comparison

`benchmark_budget_expenses` and GraphQL `budgetExpenseBenchmark` calculate one authority's position among reporting UAT executive authorities before taking a page. Example in Romanian, “Unde se situează primăria față de celelalte autorități cu 4.100–7.185 locuitori din regiunea Centru?”

```json
{
  "cui": "8300133",
  "year": 2024,
  "regions": ["Centru"],
  "minPopulation": 4100,
  "maxPopulation": 7185
}
```

- The measure is annual detailed execution of expenses, all creditors, transfers included, in nominal RON per inhabitant. Population is by domicile on 1 January. This read does not disclose the original population observation year.
- County abbreviations, development regions and inclusive population bounds restrict the comparison. The target CUI does not. County councils are excluded. Bucharest and its sector halls are separate reporting authorities. Never sum their populations to infer a unique service population.
- The rank is one plus the number strictly above the target. Ties use unrounded values and include the target. The median weights each eligible authority once. A missing or nonpositive population cannot enter the denominator. A reported zero with eligible population can.
- `targetSourceMonths` describes only contributors to the target. The amounts have no certified cutoff. The operation does not check the other authorities' reporting months or establish comparable full years. Higher spending alone cannot establish service quality or efficiency.
- An absent target has no position. The result gives no individual exclusion reason. Use the institution link for the reported figure. The list link is related navigation. Neither page certifies the derived rank.
- The ranking link preserves the period, filters, sort field, direction and page size. Within the encoded filter, commas and colons can appear literally. Keep the whole returned address, including encoded quotes. An address missing a quote can open an unfiltered list or fail to load.

In the [bilingual synthetic example](../../tests/fixtures/mcp-eval/expense-benchmark.json), three authorities occupy position 112 among 238. The unweighted median is 2,440.005 RON per inhabitant. A lookup outside the selected region gives an unavailable position and retains the region's own median. Run `pnpm exec vitest run tests/unit/budget/expense-benchmark.test.ts tests/unit/agent/tool-turn.test.ts` to replay both examples.

## Find the largest budget changes

“La capitolul 65, ce categorii economice au crescut sau au scăzut cel mai mult față de anul trecut, fără transferuri?” asks about the size of changes. `compare_budget_lines` ranks signed differences by their magnitude across two complete selections. `aggregate_budget_by_classification` ranks totals within one selection.

```json
{
  "from": { "entityCui": "91001111", "year": 2023 },
  "to": { "entityCui": "91001111", "year": 2024 },
  "groupBy": "economic",
  "functionalPrefix": "65",
  "accountCategory": "EXPENSE",
  "reportType": "EXECUTION_DETAILED",
  "excludeTransfers": true,
  "order": "absolute",
  "limit": 2
}
```

In this example, code `20.01` rises from 20 to 770 lei and `20.02` falls from 500 lei to a reported zero. Across **all** comparable groups, the net change is +261.97 lei. The two displayed changes alone sum to +250 lei. Both exclude a code with a changed label and a code observed only in 2024.

- Change either the institution or the year. Both sides use one report type and the same category, classification filters and transfer rule. `functional` groups by purpose, `economic` by economic classification and `pair` by both codes.
- Both reads share a read-only snapshot. An oversized selection fails the completeness check. Ranking takes place before the result limit. `more` and `tiedAtLimit` describe the displayed slice.
- Amounts are nominal RON. `changeRon` equals the second amount minus the first. A percentage requires a positive starting value. `matchedChangeRon` covers comparable groups only.
- Each selection includes matching annual rows across reporting creditors. An end month is an observed cutoff. Equal cutoffs do not certify complete periods, roles or sector coverage. Different, mixed or unknown cutoffs prevent ranking.
- A reported zero is a value. A code found on only one side, a shared code with conflicting labels and a group without a usable code are separate cases. `fromOnly` and `toOnly` include exact counts and at most three examples per side. Further detail may require the underlying selections.
- The two links point to the source line selections. Neither is a published ranking of changes. A numeric difference alone does not explain its cause.

For national budgets, `get_budget_approved_series` distinguishes each year's own approval from different editions' forecasts for the same target year. `get_budget_national_execution_series` covers a separate consolidated budget series. Keep budget credits, commitment credits, cumulative execution and period differences separate. A shared printed label does not establish a denominator for an execution rate.

### Explain the net movement

`compare_budget_lines` reports signed increases and decreases in `meta.reconciliation` across **all** matched codes, even for an increases-only result with a display limit. Add `positiveChangesRon` and `negativeChangesRon` to recover `matchedChangeRon`. The second amount already carries its negative sign. The two unpaired amounts include one-sided items, missing codes and uncertain labels. They describe each selection separately. A measured zero is different from null, which means there are no unpaired rows on that side. With no safe match or incompatible reporting cutoffs the entire breakdown is null.

In the [bilingual example](../../tests/fixtures/mcp-eval/expense-changes.json), the largest rise is 650 RON. Across all paired groups the signed changes are +1,570 and −1,520 RON, leaving +50 RON. Unpaired amounts are 700 and 930 RON respectively. This reconciles the observed totals, 6,670 and 6,950 RON, without treating any missing code as a zero or attributing a policy cause.

Run `pnpm exec vitest run tests/unit/budget/compare-lines.test.ts` to check both the reconciliation and a September versus December comparison.

### Split a reported change into two amounts

“Cum se împarte diferența dintre cheltuielile raportate în 2023 și 2024 între schimbarea populației și cea a sumei pe locuitor?” For this calculation add `explainPopulationChange: true` to `get_budget_timeseries` with `cui`, `yearFrom` and `yearTo`. The defaults select annual, detailed expenses including transfers for all creditors in nominal RON. A different scope requires a separate analysis. Omitting the option preserves the ordinary series.

In the [bilingual example](../../tests/fixtures/mcp-eval/population-change.json) reported expenses rise by 5,432,361.56 RON while population by domicile on 1 January falls by 1,450. The population term is −3,129,081.23 RON. The amount per inhabitant term is +8,561,442.79 RON. Both terms describe the total change in lei. They cannot establish its causes.

- `meta.populationChange` uses the change in population times the arithmetic mean of the two unrounded per-person amounts. Round this term to bani with ties to even. The remainder is the per-person term. No intermediate year enters the calculation.
- See the [annual reporting checks](mcp-budget-lines.md#how-far-does-an-annual-figure-run) for reasons a split can be unavailable. The standard `components` need distinct direct observations for their respective years and matching source months. A carried population, a territory sum without verified membership, a missing value or conflicting dates leaves `components` null. Check each `appliedPopulation` for its original year and provisional status.
- `reportedArithmetic` is a separate calculation on reconciled reported amounts when both source periods are unknown because no period matched. Keep the coverage caveat with the amounts. For example, “Sumele lunare coincid cu totalurile raportate. Nu putem confirma că anii au aceeași acoperire.”
- The reported amounts can lag the source reports. Equal months cannot establish equal reporting coverage. `meta.fromLink` opens the first selection and `link` opens the last. The calculation itself is derived.

Run `pnpm exec vitest run tests/unit/budget/population-change.test.ts` to check both signed terms, unknown observations, incompatible requests and unchanged default calls.

## Compare firms and purchases

`aggregate_companies` and `aggregate_procurement` use shape-specific options. A valid option belonging to another shape can change the meaning of the request. The handlers identify incompatible fields without echoing their contents. An unsupported combination must be corrected before any figure is used.

### Company populations

A company breakdown uses one fiscal year. A series uses one measure. One unambiguous entry in `metrics` can supply that measure. Conflicting or multiple measures require separate reads. A year without that measure cannot be replaced by another year.

“How did turnover change in each county for firms that filed in 2021?” selects one group of companies. The example pins the release returned by `get_company_analysis_release`. The county comes from that release's registry edition.

```json
{
  "shape": "series",
  "release": "7",
  "metric": "TURNOVER",
  "dimension": "COUNTY",
  "scope": { "county": { "in": ["AR", "BH", "BC", "SB", "NT"] }, "fiscalYear": 2021 },
  "cohortMode": "REFERENCE_YEAR",
  "fromYear": 2021,
  "toYear": 2025
}
```

- A series with `dimension` set to `COUNTY` compares two to five named county codes over at most five consecutive years. It returns a group for each requested code. The link identifies the analytics release. It cannot reproduce the individual selections.
- A series without a dimension pools the selected counties. Use that shape for a combined result or a single county. A one-year county ranking is a breakdown.
- `REFERENCE_YEAR` selects filers using the reference year's criteria, then follows them. The number reporting the measure can change. In the [synthetic example](../../tests/fixtures/mcp-eval/company-cohorts.json), AR turnover falls from 50 million lei with 1,000 contributors to 31 million with 500. Those totals cannot establish how each continuing firm performed.
- `EACH_YEAR` reapplies the filters to each year. Omit the reference fiscal year for this question. It measures the filers meeting the criteria in each period.

Equal contributor counts alone cannot identify firms. The registry edition supplies location and activity attributes across fiscal years. An ONRC observation with a CAEN revision, an ANAF fiscal code and an assumed main activity are different evidence. Missing filings and filings without a reported measure both leave gaps. Neither implies a zero balance.

### Supplier rankings

For “Which supplier led each year?”, a single ranking spanning several years cannot identify each year's leader. Use the same grain, purchaser, value basis and build for each annual breakdown. A `bucket` option on a breakdown would silently change this question if treated as a time series.

The direct-purchase operator `aggregate_procurement_da_totals` can group a year of purchases by supplier. A complete supplier page with a known counted-value basis can support a ranking on that basis. A capped page cannot establish an arbitrary ranking. The two procurement routes in the synthetic tests agree because all purchases are counted, all suppliers are public and there are no corrections. That equivalence cannot be assumed across releases. A counted acquisition or award is insufficient to confirm cash settlement.

## Check Parliament and legislation

| Question                        | Evidence                                                                                                                                                                 | Important limit                                                                                                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What did the Chamber decide?    | `get_parliament_law_lineage` identifies related votes and their roles. `get_parliament_vote` reads a public `voteKey` and its reported tally and public group positions. | A motion may concern an amendment or a rejection report. Non-voting does not establish absence. Report any mismatch.                                                                  |
| How often does a phrase appear? | `search_parliament_speeches` with `recent` reports applied search depth, record population and whether the count reached a cap.                                          | The search uses a literal accent-sensitive substring. Titles and summaries can match by themselves. A mandate or a window of at most 92 days permits searching available transcripts. |
| Is the first act unique?        | `search_legal_acts` can supply `moreVerifiedActs: true` for a further distinct public act beyond the displayed page.                                                     | An omitted indicator leaves additional matches unknown. It never certifies uniqueness or an exact corpus total.                                                                       |

For a published law, [find the article and paragraph in the chosen edition](mcp-law-public.md#verify-wording-in-a-named-edition). The vote and the published text answer different questions.

Vote links lead to the exact division when available. A missing chamber link says only that the tool supplied none. The speech listing and legislative search links provide navigation. They cannot substantiate a filtered count on their own.

Legacy speech records can split a speaking turn. A canonical-preferred read retains an older record without a public redirect to a public sitting. Overlap remains possible. Even an exact fraction of matching records describes the stated search rule only. A share of speeches about a topic requires an agreed definition and comparable, uncapped observations over the same population. Ranked results alone cannot supply either total.

## Inspect PNRR captures

`resolve_pnrr_filters` with `{ "dim": "county", "q": "mures" }` gives priority to the full county label Mureș, including Romanian spelling variants. A wider page may also contain Maramureș. Check the selected label and SIRUTA code in the same release. A county name need not identify a unique project.

`get_pnrr_project_history` returns its records by default. The optional `view` value `progress` gives the observed boundary dates and values, with at most six captures. Source ratios use 1 for 100 percent. A movement from 20 percent to 100 percent is 80 percentage points.

A capture date records the observation. It cannot date the work. The tool withholds an unsupported change for tied observations, an unconfirmed project identity, a single date or the history bound. A missing baseline for one measure keeps that measure's change unknown. The oldest-first 2,000-record bound can hide later captures.

The progress view includes `contractNumber` and `retrievedAt` for each displayed observation. Compare them with the source record before treating another document as a correction. The link opens the project. A zero physical rate in one capture cannot rule out delivery before or after it.

Financial progress is distinct from beneficiary receipts and supplier invoices. The projection preserves reported payment fields including zeros and nulls. Full physical progress alone does not certify completion.

## Check a budget bulletin revision

A selection records which file the service used for a month. Its predecessor can point to an older version of the same month. A later selection may even restore an earlier file. This history alone cannot date a Ministry publication. For a company, the [ONRC comparison](mcp-company-money.md#check-onrc-changes) instead uses two source publication dates.

The optional `compare-bulletin-selections` example works in Romanian or English. In a tool-only host these shorter questions can be asked in ordinary chat.

> **RO** · Pentru buletinul BGC din iunie 2025 există o selecție anterioară legată direct de cea curentă? Dacă da, verifică în același instantaneu valoarea veniturilor totale din ambele selecții. Citează fișierele și celulele. Ce se poate stabili despre variație?

> **EN** · Does the June 2025 BGC bulletin have a directly linked prior selection? If it does, check both cumulative revenue amounts against the same snapshot. Cite the available documents and cells. What change can be established?

1. `get_budget_execution_releases` with `input.months` set to `{"type":"MONTH","selection":{"dates":["2025-06"]}}` and `input.revisionsPerMonth` set to 3 shows the current selection and up to two predecessors. Match `previousSelectionId` to the selection ID, not to the release ID. Stop if that link is missing. The preceding calendar month answers a different question.
2. `list_budget_execution_observations` accepts one `input.source.selectionIds` value and the returned `expectedSnapshot` at the top level. Read each of the two identified selections separately for `inputs: "BGC"`, `itemIds: "mfin.bgc.revenue.total"`, `periodRoles: "CURRENT"`, `measures: "AMOUNT"` and `dispositions: ["FACT", "BLANK", "UNRESOLVED", "NONFINANCIAL"]` inside `input`. A stale snapshot requires a fresh chain. A fact-only result cannot establish that a cell was blank. A grouped read omits structured locators. A workbook address may still be visible in its key. A PDF key need not contain a page number.
3. The BGC catalog identifies current amounts for the general consolidated budget. The row label can also occur in a GDP share or in Sinteza. Those cells have a different scope. Check the report family, measure, accounting period, component and unit. Record finality and source changes separately. If rows are ambiguous, incomplete, unpriced or cover different intervals, withhold a like-for-like delta. Report a printed zero as a value.
4. Subtract the predecessor from the current amount using exact decimal strings. The [synthetic cases](../../tests/fixtures/mcp-eval/bulletin-revisions.json) include a five-place result, a restored file and two unchanged amounts whose evidence differs. The month is illustrative. No particular live revision is assumed.

### Replay the evidence checks

```sh
node_modules/.bin/vitest run tests/integration/budget/national-api.test.ts tests/unit/shared/mcp-optional-surfaces.test.ts
python3 -B -m unittest discover -s scripts/mcp-eval -p 'test_bulletin_evidence.py'
node --import tsx scripts/mcp-eval/optional-surfaces.ts
```

For the fixed synthetic workbooks, `scripts/mcp-eval/bulletin_evidence.py` reads `{"task":"blank","attempt":...}` on standard input. Each attempt includes `status`, `calls` and `answer`. Each call wraps the structured reply as `{"observation":{"code":"ok","content":...}}`. Run with only the question in `ro` or `en`, then separately with the matching `method`. The checker counts source observations, file links, cell evidence and snapshot preconditions without printing the reply. `more` means a page indicated additional rows. Check later pages and any conflicts manually. No count establishes the quality of the answer or the association of a link with the correct statement. See the [synthetic examples](../../scripts/mcp-eval/test_bulletin_evidence.py) for the expected shape.

## Reproduce the checks

The [bilingual cases](../../tests/fixtures/mcp-eval/comparisons.json) contain synthetic user questions, possible routes and answer criteria. A correct alternate route must retain the same population and evidence. The checks run locally with the project's installed dependencies.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval -p test_comparison_evidence.py
node --import tsx scripts/mcp-eval/run.ts
node --import tsx scripts/mcp-eval/check-execution.ts
node_modules/.bin/vitest run tests/unit/budget/compare-lines.test.ts tests/integration/companies/analytics-surfaces.test.ts tests/integration/companies/analytics-cohorts.test.ts tests/unit/parliament/ranked-speech-search.test.ts tests/unit/parliament/usecases.test.ts tests/unit/legal/v2-search.test.ts tests/unit/pnrr/project-surfaces.test.ts
```

For one exercise from `comparisons.json`, pass a JSON object with `task`, `replies` and `answer` on standard input to `python3 -B scripts/mcp-eval/comparison_review.py`. Supply structured tool results in order, including any earlier result given in the question. Use only artificial examples. The program reports missing evidence and literal link discrepancies. It cannot verify the prose or the destination of a URL.

Reviewers check the figures, effective query, interpretation, unsupported additions and citation scope separately. A well-qualified answer can still lack requested evidence. A correct number retrieved for the wrong buyer is unsupported. Compare the same task and language before changing an interface. Count retries, full-session input tokens and structured UTF-8 bytes separately. Repeating a development question is a regression check. It cannot replace a fresh question.

### Failed attempts and linked amounts

Keep a row for every scheduled attempt. For the comparison reviewer an alternative input is `{"task":"supplier","attempt":{"status":"timeout","calls":[{}]}}`. An attempt can include `started`, `listed`, `over_limit`, `interrupted` and `answer`. Each call contains `observation.code` and `observation.content`, the structured result. The reviewer recomputes evidence using successful observations only. An absent observation counts as an error. A later successful call only establishes recovery when the intended scope is supported. Preserve the earlier attempts when retrying.

[Trial evidence](../../scripts/mcp-eval/trial_evidence.py) also provides an optional cell check for the [fixed 2023 and 2025 balance tables](../../scripts/mcp-eval/test_trial_evidence.py). Pass the language, ordered expected rows and successful time-series results to `balance_table`. It checks each displayed amount against its own source, including entity, year, units and selection. Score rank separately. A reversed ranking can still cite the right numbers. URL coverage alone cannot catch swapped citations. Other formats return `needs_review`. Check surrounding claims separately even if the table passes.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval -p 'test_trial_evidence.py'
```

### Reporting dates and PNRR evidence

The [bilingual regression questions](../../tests/fixtures/mcp-eval/reporting.json) use invented records. Each scenario is independent. Give the reader just `ro` or `en` with up to four calls. Keep `check` for grading. Repeat with the same model, language and data in the other condition. Preserve failed attempts.

- [Annual execution](mcp-budget-lines.md#how-far-does-an-annual-figure-run) uses separate snapshots for the current case and the June and September delays. The later source reports can disagree with the stored summary. Score the numbers and the conclusion separately. Keep monthly and quarterly movements available for follow-up.
- [County payments](mcp-pnrr-participation.md#county-payment-evidence) include two counties with five payment rows each, four dated and four with lei, both netting to 1,000 lei. In `0711` the undated row reports 200 lei. In `0732` it has no lei value. The two counts alone cannot identify which row is missing each field. A correct answer can use the explicit count or reconcile the entire dated subset.

These cases test the evidence available to an answer. They do not measure live data coverage. A link to a general map earns navigation credit only.

## Check discovery and argument coverage

Run these checks locally from the server root. Neither command needs an account or a live source.

```sh
node --import tsx scripts/mcp-eval/route-metrics.ts
node --import tsx scripts/mcp-eval/check-execution.ts
```

The first command compares the original labels with the current ones on the same catalog. New operations use their introductory titles and descriptions as their first reference. The bilingual [routing cases](../../tests/fixtures/mcp-eval/routing.json) distinguish initial selection, reachability through expansion and a separate word ranking. None measures an actual answer.

The second checks example arguments against the advertised schemas and sends them through the local HTTP handler with dummy backends. It also checks the optional fiscal year, population calculation and short article. An expected connection failure tells us the input reached a backend boundary. Supplier disclosure remains enabled. The direct-acquisition probe accepts its specific unreadable-publication failure. An unrelated unavailability still fails. Use the domain tests for the actual evidence, arithmetic and privacy decisions.

## Check which filters reach a tool

The server can validate only the arguments it receives. A provider request can contain a field the client drops. An existing lookup may then return an ordinary success for a different scope.

The optional macOS check uses an isolated OpenCode client, a scripted model on loopback and one synthetic operation. It covers `false`, `null`, undeclared top-level and nested fields, and a pair of rows where only the second buyer condition changes. It uses no account or external service.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval -p test_refresh_probe.py
python3 -B scripts/mcp-eval/startup_probe.py --arguments
```

- `preserved` means the fixture received the same decoded fields, values and types. Key order is ignored. The check distinguishes an integer from its decimal representation. The fixture accepts the valid controls and rejects intact invalid requests.
- `stripped` means a request with an extra field arrived as its corresponding valid control. The server cannot recover the missing restriction.
- `changed` means another transformation. `unobserved` and `multiple` cannot prove delivery of one intact request. A client can reject invalid input before sending it.

A nonzero exit means at least one path failed to demonstrate intact delivery. In a local OpenCode 2.6.4 run (`warm` with the legacy protocol), all three valid requests arrived intact. The undeclared top-level, nested and second-row keys were stripped. All six delivered requests were accepted by the fixture. The three invalid inputs would have been rejected if delivered intact. The rejection case runs separately in the protocol tests. Treat this as a host diagnostic. A direct SDK rejection tests a different boundary. Always score the returned selection and answer separately.

The batch control distinguishes two legitimate requests. In `batch-valid` each row selects a different buyer. In `batch-wide` the second row intentionally selects the supplier across buyers. In `batch` the second row instead uses the unsupported `buyerCui`. A `stripped` outcome means only that condition disappeared, making the request indistinguishable from `batch-wide`. A successful first row tells you nothing about the second.

The buyer’s total and the supplier’s total alone do not tell you how much this buyer awarded this supplier. For a joint selection, check each result against the question.

| Tool                           | Requested fields                                                     | Returned evidence                                                                                         |
| ------------------------------ | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `aggregate_procurement_totals` | `requests[].filters.buyerCode` and `requests[].filters.supplierCode` | Match each row in `items` by `id`. Read its `filtersApplied.buyerCode` and `filtersApplied.supplierCode`. |
| `aggregate_procurement`        | `scope.authorityCui` and `scope.supplierCui`                         | Read `query.scope.authorityCui` and `query.scope.supplierCui`.                                            |

A `withheld_d6` note on a totals row means the supplier selection could not be served. The supplier code is hidden. That row cannot confirm a supplier amount. A null supplier code alone cannot establish that the client removed a filter.

For example, `get_company_financials` accepts `fiscalYear`. If a client drops an unsupported `year`, the method returns history. A 2024 claim still needs a reported 2024 filing.

## Check an OpenCode menu change

This optional macOS check requires the local OpenCode CLI at `~/.opencode/bin/opencode`. Use the version printed by the check in any comparison. A temporary client and a loopback responder simulate a model that selects a fixture operation whenever the next request offers it. No model account is required.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval -p test_refresh_probe.py
python3 -B scripts/mcp-eval/startup_probe.py --refresh
```

- `initial` checks that an operation available at startup can be called.
- `reply-first` returns the expansion result before announcing a changed list. A client can request the next completion with the earlier menu. This is a timing control.
- `list-first` announces the change and waits up to 1.5 seconds for a fresh list request before returning the expansion result. A missing refresh fails the check. The time bound is for this local experiment.

Inspect `offered` and `events` together. A client can request a list after submitting the next completion. Only an offer at the expected step and a successful scripted read establish the path. This tests the local host and simulator. The public HTTP catalog and the in-process agent have different ways of exposing tools. The diagnostic cannot measure a model's choices or answer quality.
