# Tool discovery across datasets

The work starts with a public task, the appropriate operation and a plausible alternative. [Naming](mcp-tool-metadata.md) covers the four original comparisons. [Company statements and profiles](mcp-company-tools.md) covers the next two. Keep the callable IDs and both public URLs stable. A display title can be edited without breaking saved calls. The five widget titles and bindings are preserved. Text-only hosts can still call the same handlers.

The [execution study](mcp-execution.md) tests arguments, retrieval, citations and answer quality on the remaining 113 operations. The [optional surfaces pilot](mcp-optional-surfaces.md) checks bilingual prompts, scoped discovery and text fallback for all five widgets.

## What to check for each operation

1. Read the source and find its closest alternative. Check which arguments it actually accepts and what unavailable, absent, withheld or unconfirmed data means.
2. Keep the purpose, unit, period, required scope and decision-changing limits clear. A short Romanian term helps with local names. Shared caveats should stay in a shared constant. Exact formats can live in field help. Optional prompts, resources and UI must never carry an essential limitation alone.
3. Review the offline comparison for the individual descriptor and the full set. Recheck misses with the neighboring operations and a new question. A word rank is a debugging aid. It is separate from application routing and does not measure answer accuracy.
4. Examine the decision and the citation on sensitive or ambiguous cases. Compare median and total input, extra calls, unavailable results and wrong answers. Log a first failure even if a subsequent trial passes.
5. Keep existing identifiers, input schemas, return types, disclosure logic, auth checks, routing packs and widget links fixed. Changes to these need separate evaluation. Roll back a wording change by restoring that operation’s title or description and its applicable shared caveat. The previous labels are for offline tests only.

## Run locally

Run from the server root with installed project dependencies. The following commands need no account or external data.

```sh
pnpm eval:mcp
python3 -B -m unittest discover -s scripts/mcp-eval
node --import tsx scripts/mcp-eval/route-metrics.ts
python3 -B scripts/mcp-eval/routing.py --model flash --plan
python3 -B scripts/mcp-eval/routing.py --model glm --holdout --plan
```

[The offline report](../../scripts/mcp-eval/route-metrics.ts) emits an `MCP_ROUTES` JSON line. The catalog comes from an injected MCP request. The standard size report includes both copies of each title in the serialized array and measures the top-level titles separately. For each of 122 entries, the report records the rank before any change, with that single label and description changed, and with the full set changed. A null rank means no word overlap. The app’s initial visibility and reachability use the real selector. Reachability is an upper bound because a model must still ask for the right expansion.

The fixed reference is the public wording from `803707de`. The [two company labels](../../tests/fixtures/mcp-eval/company.json) and [other labels](../../tests/fixtures/mcp-eval/previous-labels.json) change no schemas. A new operation needs a baseline and one pair of questions. Later changes should keep a dated baseline or pin the commit so each comparison can be reconstructed.

## OpenCode comparisons

These commands spend provider quota on the existing OpenCode plan. The runner is opt-in. It needs Python 3.10 or later, the installed OpenCode CLI, macOS sandbox-exec and an existing provider login. Run a single process at a time. Repeat each command with both `--model flash` and `--model glm`. The [general guide](mcp-tool-selection.md) explains the sandbox, fingerprints, usage fields and retry policy.

```sh
python3 -B scripts/mcp-eval/routing.py --model flash
python3 -B scripts/mcp-eval/routing.py --model glm --panels companies purchases
python3 -B scripts/mcp-eval/routing.py --model glm --only list_procurement_da_purchases
python3 -B scripts/mcp-eval/routing.py --model flash --holdout
```

- **[Family questions](../../tests/fixtures/mcp-eval/routing.json).** Ten panels of 13–22 definitions. Compare the original and revised target descriptions and display titles together, keeping other families’ distractors fixed. The same model sees identical question order in each pair. The two optional SEAP searches are included in the purchasing family and the extended offline fixture. The four previously revised tools are controls in their families.
- **Single-tool replay.** `--only` keeps the same questions and family, restoring the original metadata for only the named operation in the baseline arm. This tests that change against the currently installed neighbors.
- **[Held-out questions](../../tests/fixtures/mcp-eval/routing-holdout.json).** A separate batch with all 120 standard definitions. Both complete catalogs are compared. The 18 pairs are for checking transfer after the first draft. Keep them out of tuning.
- **Scoring.** OpenCode requests each actual catalog from the local simulator. Each numbered question asks for the most relevant registered name, even if a filter or ID would need resolution. The expected IDs remain local. The control is an edit that requires no data. Calls are unexpected in this exercise. Unrecognized or missing selections get no credit. Sessions share the context across their questions, so a session’s input cannot be divided into per-tool token savings. These tests measure selection only.

The first line of the output is a schedule header. Send a complete log to `python3 -B scripts/mcp-eval/routing.py --summarize` on standard input. The report separates paired gains, losses and ties from unavailable answers and lists selections by tool and language. Inspect losses even when the process exits successfully. A comparison can exit nonzero when choices differ. The summary rejects incomplete logs and mixed schedules. For a stopped run, use `--skip` only with the completed prefix and matching `--resume-fingerprint`, then combine logs from the same schedule. Keep logs outside Git.

## Purchases with citations

```sh
python3 -B scripts/mcp-eval/metadata.py --model flash --direct list_procurement_da_purchases
python3 -B scripts/mcp-eval/metadata.py --model flash --direct get_procurement_da_purchase
python3 -B scripts/mcp-eval/metadata.py --model flash --direct aggregate_procurement_da_totals
```

Each of the [purchase comparisons](../../tests/fixtures/mcp-eval/direct-purchases.json) changes the relevant label alone. The same portal price can have a confirmed or unknown VAT basis. Other questions separate an item line from the counted value and a total purchase count from its contributing rows. The default comparison requires the exact projected arguments to receive a record. Extra optional parameters count as a miss, even if a real server could accept them. Each answer has to cite its result and choose a supported interpretation. The scorer sees only synthetic cases and returns fixed labels. Send the JSONL log to `python3 -B scripts/mcp-eval/summarize.py` on standard input for these answer trials.

The optional first-page check models a single record with an exact code, one result and no further pages. It also accepts page 1 and integer page sizes from 1 through 100. Other pages, missing or different codes, additional filters and non-integers are rejected. This is a new paired comparison. It does not change any earlier scores.

```sh
python3 -B scripts/mcp-eval/metadata.py --model flash --direct list_procurement_da_purchases --first-page
```

Repeat with `--model glm`. The schedule identifies the mode. `pageMatched` means at least one valid lookup used the additional paging fields. `inputMisses` reports only fixed categories for a rejected request to an operation with a fixture. A call may omit a required field, use a different value, supply extra paging fields or add other arguments. An attempt can encounter several categories across its calls. The log omits the actual arguments.

Keep raw prompts from real users, source captures, private endpoints, provider output, CLI transcripts and login material outside the repository. Public descriptions and invented examples are enough to replay these tests.

## Catalog measurements

On 22 December 2026 we compared the labels from `803707de` with the revised server at `f5e21eda`. The first four tools in the [naming pilot](mcp-tool-metadata.md) stayed as controls. We edited 116 of 120 standard descriptions, including the two [company operations](mcp-company-tools.md), plus two optional procurement searches. The five widgets kept their display titles. All callable names, input schemas and resource bindings matched the baseline.

| Standard catalog                        | Previous | Revised |
| --------------------------------------- | -------: | ------: |
| Description bytes                       |   62,224 |  33,403 |
| Title bytes, counted once               |    3,091 |   3,474 |
| Complete tool array, compact JSON bytes |  222,966 | 194,729 |

The 46% drop in description bytes translates to a 13% drop in serialized catalog size. Parameter definitions and other metadata still take space. Provider input counts below include the host instructions and questions. A client with deferred discovery may send only selected definitions.

### Individual discovery checks

For each question, we replaced the target's wording alone, then checked the complete revision. A top-three match includes any rank from one through three in the [word-overlap diagnostic](../../scripts/mcp-eval/discovery.ts).

| Questions     | Previous | One change at a time | All changes together |
| ------------- | -------: | -------------------: | -------------------: |
| Romanian /122 |       19 |                   68 |                   63 |
| English /122  |       59 |                   87 |                   90 |
| Combined /244 |       78 |                  155 |                  153 |

No previous top-three match fell out in either comparison. There are still 91 questions outside the first three results with all changes together. The in-app selector indexes the callable names separately. It offered 149/244 targets immediately in both versions. All 244 were reachable with one expansion. Those figures say nothing about whether a particular host or model will request the expansion.

### Model selection

Opus 5.6 drafted bilingual questions and reviewed ambiguous operations. We checked them against the handlers. OpenCode 2.6.4 ran DeepSeek V4.1 Flash and Z.ai Coding Plan GLM 5.4 High. Arrows compare the previous and proposed wording on the same questions. Input is the median first-step token count per session, including cache reads and writes. The ten families cover 122 questions per language. Matched comparisons exclude a question from both columns if one session did not finish. The held-out panel has 18 questions per language. Gains and losses count switches between scorable IDs across both languages.

| Screen         | Model |       Romanian |        English | Gains | Losses |         First input |
| -------------- | ----- | -------------: | -------------: | ----: | -----: | ------------------: |
| Initial        | Flash | 119 → 120 /122 | 118 → 120 /122 |     4 |      1 |     9,747.5 → 8,037 |
| Initial        | GLM   | 120 → 118 /122 | 118 → 118 /122 |     1 |      3 |       9,237 → 7,536 |
| Second         | Flash | 121 → 119 /122 | 109 → 108 /109 |     0 |      3 |       8,802 → 7,889 |
| Second         | GLM   | 121 → 121 /122 | 121 → 122 /122 |     2 |      1 |     9,254.5 → 7,564 |
| Final families | Flash | 121 → 121 /122 | 122 → 122 /122 |     1 |      0 |       9,752 → 8,086 |
| Final families | GLM   | 121 → 122 /122 | 122 → 122 /122 |     1 |      0 |   9,256.5 → 7,584.5 |
| Held out       | Flash |    16 → 17 /18 |    16 → 17 /18 |     2 |      0 | 60,485.5 → 53,372.5 |
| Held out       | GLM   |    17 → 17 /18 |    17 → 17 /18 |     0 |      0 |     57,826 → 51,099 |
| Full repeat    | Flash |    17 → 17 /18 |    16 → 17 /18 |     1 |      0 | 60,488.5 → 53,440.5 |
| Full repeat    | GLM   |    16 → 17 /18 |    17 → 17 /18 |     1 |      0 |     57,827 → 51,165 |

Across the company and catalog work, 511 of 512 planned sessions finished, with four additional attempts before a first step. A missing ID earns no credit in the language columns. Each operation has at least one Romanian and one English choice test. Five operations also have separate cited answer tests in this round. A correct choice alone cannot show whether the model supplies valid arguments, interprets the record correctly or cites it. The committed fixtures reproduce the final comparison. Earlier drafts and rejected questions are historical results.

Both models lost the Romanian question about one NGO in the first draft. GLM also lost the county breakdown for PNRR and the annual approved budget series. The revision distinguishes an organization from dataset coverage, county counts from project filters and a sequence of laws from totals for one law. Review also identified ambiguous questions about NGO coverage, PNRR counties, legal analytics and subject references. We corrected those four pairs before repeating both arms. The first draft is historical. Compare within each row and use the revised fixtures to reproduce the current test.

The second Flash test lost the supplier breakdown, a direct purchase total and the company tax ID. GLM also lost the supplier breakdown. Flash timed out after a step in the original English procurement session. That left 109 matched English choices. The unmatched session with the revised wording selected 13/13. We preserved both logs and repeated the whole panel.

The county question lacked a required filter in both languages. Both of GLM’s gains in the second test were on that question, so they cannot establish success on a valid request. The county grouping accepts a county, status, caenCode or onrcCaen condition. We added ONRC status 1048 to both translations. The lookup now mentions the tax ID (cod fiscal), and the purchase tools distinguish supplier breakdowns for one scope from the total for direct purchases.

The held-out test ran before the last two purchase edits. Separate retrieval failures led us to clarify the portal code and purchase counts. We then ran the full repeat and retested the six affected families. The full repeat uses the same held-out questions and is not independent.

**The final family comparison uses the complete wording at `f5e21eda`, including both purchase edits.** We reran every group containing any of the five revised entries, even as a distractor. That covers 77 targets per language. The remaining four groups cover 45 targets. Their questions, order and definitions were identical to the final version, so we used their second test. The two sets are disjoint.

We verified the saved schedule fingerprints for both models against the final catalog and checked the unchanged groups job by job. The full repeat and six-group run used the runner from `053a7fba`. The later optional first-page check in `61de8ec9` changes the runner fingerprint even with that option off. Run at `f5e21eda` to reproduce the final comparison from scratch. A resume fingerprint only applies to the original code and schedule.

```sh
python3 -B scripts/mcp-eval/routing.py --model flash --panels entities recovery local budgets purchases companies
python3 -B scripts/mcp-eval/routing.py --model flash --panels elections legislation parliament justice
```

Repeat with GLM or run all families together. Even with the same schedule, model responses can vary.

Both models matched all 90 questions per wording in the four untouched groups. Flash improved on the Romanian public-hospital directory question. It returned no scorable ID for the Romanian company overview in the final six groups. That counts as a miss, recorded separately from a switch to an incorrect tool. It finished the session, so it did not get a retry. The scorer retains only recognized choices, so we cannot tell whether it omitted the line, gave an unregistered name or used a different format. GLM improved on the Romanian NGO profile.

All matched family and held-out sessions chose no tool for the editing control. No session in these tests attempted a tool call. There were five timeouts across four sessions in the second family screen. Four interruptions happened before any model step or call. They qualified for retry and the sessions completed. One timeout followed a model step and stayed unscored. There were no interruptions in either full-catalog test.

We isolated `company_hub_stats` with `--only company_hub_stats`. Each model matched all 20 company choices per wording and both editing controls, including the Romanian overview. This follow-up leaves the original miss in the final family score. Holding neighbors fixed is useful when a family changes several descriptions at once.

Across the 20 final family sessions per model and wording, total input fell from 185,898 to 171,734 tokens for Flash and from 175,806 to 162,416 for GLM. Median savings within matched pairs were 389.5 and 367 tokens, respectively. These differ from subtracting the medians in the table because the families have different sizes and savings.

On the 120-tool test, the median paired first input fell by 7,113 tokens on Flash and 6,727 on GLM. Only two sessions per model and wording underlie those medians. Flash improved on the county question in both languages. Both providers chose `get_budget_timeseries` for the one-year deficit question in both languages and both versions. We retained the original key, `get_budget_entity_snapshot`. The time series accepts a yearly `BALANCE`, so the alternative is reasonable if the year is present. The strict mismatch cannot establish that the final answer would be wrong. The repeat saved 7,048 input tokens on Flash and 6,662 on GLM at the median. Each model gained one exact match, with no new loss. Both versions again had the same two choices of the time series.

### Cited purchase decisions

The table compares the original and tested wording in 14-tool sessions. VAT has two cases per language. The item and count tests each have one. Language columns count decisions supported by retrieved evidence and a matching citation. First evidence counts successful initial lookups across both languages. Calls and tool retries are totals. The last two columns give median input tokens at step one and across all steps per session.

| Test           | Model |    RO |    EN | First evidence |  Calls | Retries |       First input |         Total input |
| -------------- | ----- | ----: | ----: | -------------: | -----: | ------: | ----------------: | ------------------: |
| VAT, initial   | Flash | 2 → 1 | 2 → 2 |          4 → 1 | 4 → 10 |   0 → 4 | 6,640.5 → 6,545.5 | 13,509.5 → 20,281.5 |
| VAT, initial   | GLM   | 1 → 0 | 2 → 2 |          3 → 2 | 5 → 10 |   1 → 4 | 6,195.5 → 6,102.5 |   12,631.5 → 18,802 |
| Count, initial | Flash | 0 → 1 | 0 → 0 |          0 → 1 |  8 → 5 |   2 → 2 |     6,655 → 6,584 | 32,360.5 → 21,032.5 |
| Count, initial | GLM   | 1 → 0 | 0 → 1 |          0 → 1 |  9 → 7 |   6 → 2 |     6,213 → 6,142 |   22,818 → 16,119.5 |
| Items, initial | Flash | 1 → 1 | 1 → 1 |          2 → 2 |  2 → 2 |   0 → 0 | 6,646.5 → 6,572.5 |     13,681 → 13,497 |
| Items, initial | GLM   | 1 → 1 | 1 → 1 |          2 → 2 |  2 → 2 |   0 → 0 |     6,193 → 6,122 |   12,720 → 12,517.5 |
| VAT, revised   | Flash | 0 → 1 | 2 → 2 |          2 → 3 | 10 → 8 |   2 → 2 | 6,669.5 → 6,616.5 |   20,770 → 17,029.5 |
| VAT, revised   | GLM   | 1 → 2 | 2 → 2 |          3 → 4 |  8 → 7 |   2 → 0 | 6,222.5 → 6,167.5 |   16,445 → 19,356.5 |
| Count, revised | Flash | 1 → 1 | 1 → 1 |          2 → 2 |  2 → 2 |   0 → 0 |     6,671 → 6,633 |   13,626 → 13,496.5 |
| Count, revised | GLM   | 1 → 1 | 1 → 1 |          2 → 2 |  3 → 2 |   0 → 0 |     6,231 → 6,188 |     12,768 → 12,556 |
| Items, repeat  | Flash | 1 → 1 | 1 → 1 |          2 → 2 |  2 → 2 |   0 → 0 | 6,691.5 → 6,620.5 |   13,746.5 → 13,634 |
| Items, repeat  | GLM   | 1 → 1 | 1 → 1 |          2 → 2 |  2 → 2 |   0 → 0 |     6,237 → 6,169 |   12,764 → 12,623.5 |
| VAT, page one  | Flash | 2 → 2 | 2 → 2 |          4 → 4 |  4 → 4 |   0 → 0 | 6,668.5 → 6,614.5 |   13,551.5 → 13,428 |
| VAT, page one  | GLM   | 2 → 2 | 2 → 2 |          4 → 4 |  4 → 4 |   0 → 0 | 6,220.5 → 6,168.5 |     12,637 → 12,539 |

The first VAT experiment found an important distinction. Both models selected the right tool on every first call. Together they got evidence on seven of eight first calls with the original wording, but only three of eight with the initial shortened wording. Both models made more calls and used more cumulative input despite a smaller first input. The revision distinguishes the exact DA code in `code` from the independent source identifier in `nativeId`. A DA code alone identifies the filter in this fixture. The totals tool now separates all purchases from counted purchases and the symbolic-price subset. Grouping adds breakdowns to the overall totals.

The simulator records no argument values. We added a category for otherwise matching inputs with extra paging arguments after the initial trials. Every failed VAT session in the strict repeat included such a call. A category alone cannot establish that the values were valid. We tested the single-record first-page rule separately and kept the strict results.

The strict repeat yielded 13/16 cited decisions with the original wording and 15/16 with the revised wording across the three purchase operations. The two versions each scored 8/8 on line items and totals. On the VAT subset, one of four revised Flash sessions missed the fixture. GLM passed all four revised cases, though its median cumulative input rose by 2,911.5 tokens.

With valid first-page arguments allowed, all 16 VAT sessions across both models and both versions retrieved the record on the first call, chose the supported answer and cited it. Four used pagination. Flash did so once with the original wording and twice with the revision. GLM did so once with the revision. These were fresh sessions. They show that a strict simulator can reject a valid call, without establishing the validity of any earlier missed call.

### Decision

Keep the shorter descriptions, stable IDs and conditional company notes. The revised catalog used about 12% fewer input tokens on the full-catalog prompts. Tool choice was already strong, and the sample does not establish a general accuracy gain. Correct argument selection and faithful answers still need separate tests, especially when two operations can supply the evidence. Keep the existing automatic selection, prompts, reference guide and widget contracts unchanged. No new alias or host setting is required.

For a new operation, add plausible alternatives, a pair of questions and at least one projected result that could change the conclusion. Record the previous public wording before editing. Repeat the two languages with each provider and investigate new losses. Prefer another valid question over adjusting the answer key to fit the result.
