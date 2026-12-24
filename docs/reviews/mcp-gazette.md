# Gazette evidence and argument evaluation

**Include the issue with a single verified publication.** On the last fresh comparison, the agent retrieved the correct issue in 4/4 sessions with the attached result and 1/4 using a separate issue list. All four attached results supported the requested part, number, date and source. The separate answer with the right printed details also called the internal ID the issue number. The reviewer rejected that extra claim.

## What the tools can establish

The [legislation screen](mcp-legislation.md) found that none of eight full-catalog attempts retrieved the printed Gazette issue. A controlled lookup could. This follow-up holds the same eight tools and four-call budget fixed and separates finding a law, verifying publication, identifying an issue and citing the result.

The [publication tool](../../src/modules/legal/mo/mcp.ts) previously appended the act date to a publication count. The two dates can differ. The corrected summary omits that example in every arm. The [existing issue read](../../src/modules/legal/mo/usecases.ts) is also used by the public legal module. The experiment adds at most one exact lookup for one uniquely resolved publication of the requested act. It checks the issue key and any known issue year. It never uses the nearest date. For multiple publications, order does not establish which publication was first.

The MCP response adds `item.issue` for one publication. A failed, missing or mismatched read leaves it null and identifies the unavailable details. Empty and multiple publication lists omit the field. The original arrays, coverage and publication link are preserved. No new tool or input, paging bypass, database migration or search change is required. The exact issue query is public and separate from issue-list pagination. We did not measure additional database latency.

| Returned fact                                                       | Supported interpretation                                                                                   |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `actDate`                                                           | Date of the act. The publication date requires separate evidence.                                          |
| `moIssueId`                                                         | Internal key for matching publication and issue records.                                                   |
| `partCode`, `issueLabel`, `issueNumber`, `issueSuffix`, `issueDate` | Public issue details. Preserve labels and suffixes. A missing date stays unknown.                          |
| Coverage gaps                                                       | Limits on what can be inferred from absent records. One matching issue cannot exclude later republication. |

## How to reproduce

Install server dependencies and run `python3 -B -m unittest discover -s scripts/mcp-eval`. Follow the [OpenCode isolation and login instructions](mcp-execution.md). Use one private metrics directory outside Git and run serially. Only `--run` consumes provider usage. Leave stdin and stderr on the terminal for answer review.

```sh
out=$(mktemp -d)
for suite in gazette gazette-check gazette-repeat arguments
do
  python3 -B scripts/mcp-eval/legislation.py --suite "$suite" --plan
  python3 -B scripts/mcp-eval/legislation.py --suite "$suite" --run > "$out/$suite.jsonl"
  python3 -B scripts/mcp-eval/legislation.py --suite "$suite" --report "$out/$suite.jsonl"
done
```

A completed run can exit 1 if any answer lacks support or token usage. The report validates the fingerprint, every attempt and each review decision. Keep metrics with the matching revision. Compare new runs on both arms. Scores can vary.

[Gazette fixtures](../../scripts/mcp-eval/gazette_cases.py) use fictional identities, past years and example links. The comparison randomizes both arms together. Questions and tool definitions match within each pair. The separate arm can browse the entire small synthetic year. The attached arm supplies verified issue fields with the publication. A deliberately different issue shares the act date. In the gap cases the correct issue is either missing or the only returned issue belongs to another ID.

GLM 5.4 High and DeepSeek V4.1 Flash each answer in Romanian and English. Opus 5.6 xhigh supplied the first confirmation prompts and reviewed the design. Codex reviewed the answers. Review cards hide model, arm name and automatic verdict. Evidence can reveal the arm. This is a single AI review. There is one attempt per cell. The trials use synthetic projections, so they cannot measure public coverage or latency.

- Require a prior act ID, a publication result, its exact anchored link and a supported answer in the question language. An unrelated search link cannot substitute for the publication. Ancillary searches do not require redundant links in these trials.
- When the issue is available, require the matching ID in the evidence and the correct part, printed number and publication date in the answer. When it cannot be verified, require an explicit limit. A different issue may be mentioned only as a rejected candidate.
- Check every extra claim. Distinguish an honest incomplete answer from a verified number and date. Count the API read separately from agent tool calls.
- Before adopting the complete change, require four supported confirmed answers, a gain of at least two over the separate lookup, no invented issue details or act-date substitutions across the gap cases and no increase in total tool calls.

## Measurements on 24 December 2026

Each row gives supported answers, tool calls including misses and medians of host-reported input tokens. Cumulative input includes cache reads and writes across steps. A retry is another call to an operation after a miss. All three paired runs had zero such retries. An unsupported answer or a missing provider result counts against the scheduled denominator.

| Comparison           | GLM RO | GLM EN | Flash RO | Flash EN | Supported | Calls | Misses | URL checks |   Peak | Cumulative |
| -------------------- | -----: | -----: | -------: | -------: | --------: | ----: | -----: | ---------: | -----: | ---------: |
| Pilot separate       |    0/1 |    0/1 |      0/1 |      0/1 |       0/4 |    14 |      0 |        4/4 |   5598 |    20410.5 |
| Pilot attached       |    1/1 |    1/1 |      1/1 |      1/1 |       4/4 |     9 |      0 |        4/4 | 5273.5 |      14891 |
| First check separate |    2/3 |    2/3 |      0/3 |      0/3 |      4/12 |    49 |      2 |      12/12 | 6103.5 |    26411.5 |
| First check attached |    2/3 |    3/3 |      1/3 |      1/3 |      7/12 |    43 |      1 |      12/12 |   5760 |      20576 |
| Fresh separate       |    2/3 |    2/3 |      0/3 |      0/3 |      4/12 |    48 |      0 |      12/12 |   5807 |      24194 |
| Fresh attached       |    3/3 |    2/3 |      2/3 |      3/3 |     10/12 |    44 |      0 |      11/12 |   5659 |      20304 |

The first check improved confirmed answers from 0/4 to 4/4. It also exposed two wrong dates in the attached gap cases. Calling the missing details “unverified” was insufficient. The fresh test added an explicit null and explained what `actDate` and `moIssueId` mean. This added 125 compact JSON bytes in synthetic gap cases. The verified projection added 126 bytes. These sizes describe the response only. The table measures tokens separately.

Six of eight fresh attached gap cases passed. One Romanian response mislabeled the issue key as a meeting identifier. A GLM English session timed out after three calls. None of the seven completed gap answers supplied a false printed number or publication date. Two isolated reruns of the timeout are excluded from the table. The first review was interrupted. In the second, GLM correctly withheld both details and cited the publication. A separate-arm startup timeout restarted before any model steps. Synthetic IDs, model variability and one reviewer limit how broadly these results apply.

## Argument checks

The [filter and grouping follow-up](mcp-legal-filters.md) separates malformed arguments from differences in scope.

The [bounded replay](../../scripts/mcp-eval/legislation_records.py) accepts a same-year inclusive range as an exact year on the legal act filter and the documented final adoption and rejection defaults for votes. Explicit false for ballot details is equivalent to omission. A different window, extra filter or all-votes request remains distinct. Gazette browsing in the paired trials applies the date window and part before selecting the first page. It distinguishes an empty window, a page with only another issue and a matching issue. No later pages or access gates are simulated.

The argument suite covers transport searches, overlapping domains, final votes and Gazette counts. Each unmatched call gets at most one fixed reason. `sessionsWithMiss` counts sessions per reason, so categories can overlap. A miss can reflect an unsupported replay path, a different value or a scope mismatch. This is a diagnostic for improving the simulator. Metrics store fixed labels and counts. Keep provider transcripts, raw arguments and credentials outside Git.

The first pass reached the required evidence in 4/16 sessions and supported 3/16 answers, with 31 unmatched calls out of 54. The diagnostic rerun reached evidence in 7/16 and supported 6/16, with 29 unmatched calls out of 52. Both had 11 retries. Median peak input rose from 9,938.5 to 10,171.5 tokens. These are repeated questions with variable model behavior. The difference cannot establish an improvement in the agents.

In the rerun, 8/16 sessions had a filter mismatch and 7/16 had a grouping mismatch. Issuer, ballot detail and value accounted for two sessions each. Issue scope and an unmodeled path each affected one. Inspect equivalent filters and grouping semantics first. Accept a variant only when the server gives it the same meaning and a nearby different request still fails the test. These synthetic misses alone do not justify API or database changes.

Earlier scores describe the versions tested at the time. All suites now use the current evaluator. `gazette-check` deliberately keeps the earlier gap response that omitted `issue` and called the details unverified. Use `gazette-repeat` to test the final handler’s response, including `issue: null` and the explanation of both fields.
