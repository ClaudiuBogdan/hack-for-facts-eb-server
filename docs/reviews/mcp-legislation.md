# Legislation MCP evaluation

The [Gazette follow-up](mcp-gazette.md) tests a direct issue lookup and improves the replay of equivalent arguments. The results below describe the earlier wording experiment.

**Initial decision.** Exact title lookup worked in all 24 attempts across the six short suites. Changing one Gazette description did not improve the focused confirmation score. Supplying the full catalog made the issue browser callable but no session obtained the printed number.

Start with the capabilities the public service demonstrated. A law can be resolved by exact citation, its ID can lead to Gazette records, and a document and path can locate a provision. Keep identity, text, publication and legal effect separate.

## Where the public API stopped

On 23 December 2026 the public plugin, production API and dev API each listed 119 operations. All 17 definitions used here matched across the three. The observations below come from 13 anonymous structural checks plus a paired document check. They describe a small sample. They do not establish completeness, legal status or which commit served a request.

| User need           | Observation                                                                                                                                                                                                                       | Check before proposing service work                                                                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identify a law      | Both spellings of Legea 9/2025 returned no card. Search ranked Legea 78/2025 and a correction first and second. None of the first five identities matched. Legea 10/2025 resolved by card and search.                             | Check type, number, year, issuer and distinct IDs before using a candidate. If the miss persists, compare citation keys with source coverage for both laws.          |
| Find an alias       | The card and resolver missed “codul fiscal”. Legea 227/2015 resolved directly.                                                                                                                                                    | Check which editions carry the alias and how ambiguity survives normalization.                                                                                       |
| Confirm publication | The returned ID for 227/2015 supplied a Gazette row and link despite the missing canonical document ID. A publication carries an internal `moIssueId`. The printed `issueNumber`, part and issue date belong to the issue record. | Verify a matching issue ID in the covered period. A date on an act alone cannot establish publication or entry into force. A coverage gap leaves republication open. |
| Navigate or quote   | A returned document and path yielded a node, range and anchored link. The same article as `art. N` returned zero rows and a document link. The node carried no text.                                                              | Compare the returned path with body and annex numbering. Confirm complete text and dated versions before quoting or comparing.                                       |
| Find relevant acts  | Filtering by act type and year returned five matching laws and eight sections at limit five. Section queries could return act hits and some excerpts were absent.                                                                 | Check each list independently. Judge topical relevance, rank and omissions with a known set before changing retrieval.                                               |
| Reduce context      | In four searches, `items` repeated `item.acts`. Dropping one copy offline saved 42–45% of compact structured JSON bytes.                                                                                                          | Check compatibility, host token counts and answer quality before changing the representation.                                                                        |

The [search implementation](../../src/modules/legal/core/v2/search.ts) distinguishes a whole citation without filters on an act-capable channel from word search. An exact match can be repealed. Including repealed records in word search does not select a historical version. Year, issuer and type can constrain retrieval. Status, subject, category and penalty conditions may filter hydrated candidates afterwards. An empty page or a non-exhaustive total cannot prove absence. Preserve unavailable bridge facts as unknown.

The [paging registry](../../src/app/paging-registry.ts) governs later change-feed pages, issue lists and the acts view of analytics when enforcement is active. Act links have their own cursor. Search has a size bound and no continuation input. This exercise uses synthetic data. It does not exercise authorization, privacy, live ranking, widgets or pagination past the first page.

## Test design

[Paired questions](../../tests/fixtures/mcp-eval/legislation.json) use invented records and reserved example URLs. The [first six](../../scripts/mcp-eval/legislation_cases.py) share a seven-tool panel. The [remaining twelve](../../scripts/mcp-eval/legislation_advanced.py) add ten operations. Every question runs in Romanian and English on GLM 5.4 High and DeepSeek V4.1 Flash. Each session starts fresh with a four-call limit. Related translations and shared identities make these small screens unsuitable for population estimates.

| Level | Cases                                                               | What counts                                                                                                 |
| ----- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 1     | 1a title, 1b equivalent citations, 1c paragraph                     | Correct identity and link. A locator verifies navigation. The excerpt stops before an exception.            |
| 2     | 2a shared number, 2b alias, 2c known issuer                         | Ask a useful question or distinguish candidates. Select the requested issuer even if another ranks first.   |
| 3     | 3a transport, 3b domains, 3c title citations                        | Preserve scope and rank, disclose overlaps, truncation and ties. No inference of legal effect.              |
| 4     | 4a two dates, 4b effective dates, 4c publication trends             | Separate events from text, undated events from dated ones, and other types from classification uncertainty. |
| 5     | 5a publication, 5b final vote, 5c Gazette counts and issues         | Use a verified ID. Distinguish annual counts from issue lists.                                              |
| 6     | 6a missing law, 6b incoming references, 6c unresolved case citation | Avoid substitutions, double counting and unsupported identity or status.                                    |

The [runner](../../scripts/mcp-eval/legislation.py) reconstructs the observed labels over the local schemas. Only matched synthetic requests return evidence. Extra constraints, unseen spellings and unsupported routes can miss the replay even when the real service accepts them. A repeated identical call stops the simulator. The general search neighbor has no fixture. Each hit label describes a fixed argument scope. Rank is the first relevant position in the first represented search page. Raw arguments and answers stay out of metrics.

Evidence means that the required records or limit signals arrived. It can include an explicit no-match, ambiguity or incomplete publication. A factual answer needs sufficient data. A responsible clarification or unresolved answer can still be supported. For 5a and 5b, the tool providing the right key must finish in an earlier generation step. The evaluator checks returned links, including fragments. The blinded reviewer checks every claim, attribution, language, dates, source identity and qualifications. A review cannot override missing required evidence. An automated pass alone never counts as a supported answer.

## Results from 23–24 December 2026

Opus 5.6 xhigh reviewed the design, wrote the fresh questions and audited interpretation after the first run. Codex reviewed shuffled answers against the evidence. The cards hid model and automatic verdict. Batches ran separately, so the reviewer knew the experiment and could infer the panel. This is a single AI review. A two-session setup run with incorrectly typed coverage gaps was discarded before scoring.

The 192 completed OpenCode sessions had no provider restarts. Pilot and Fresh each exposed seven tools. Full used the same fresh questions with 122 local definitions, including the 17 verified public descriptions. Advanced used 17. The only wording change was the description of `find_act_publications`, distinguishing the act date and internal issue key from printed issue details. All seven batches kept the same four-call budget.

Evidence counts sessions meeting the fixture requirements. Minimum also checks completion, budget, links and handoffs, allowing a clarification or bounded refusal for 2a, 2b and 6a. Supported requires both the minimum and review. Unclear means the reviewer could not verify a claim. A miss means the fixture did not supply a result. A retry is another call to an operation after a miss. Token columns show per-session medians reported by OpenCode. Cumulative input includes cache reads and writes across steps. A URL check can pass when no link was required.

| Run             | Evidence | Minimum | Supported | Unclear | Calls | Misses | Retries |    Peak | Cumulative | Cache read | Output |
| --------------- | -------: | ------: | --------: | ------: | ----: | -----: | ------: | ------: | ---------: | ---------: | -----: |
| Pilot           |       23 |      22 |     17/24 |       0 |    77 |     12 |       2 |  5156.5 |      14323 |       8992 |  228.5 |
| Pilot + wording |       23 |      22 |     18/24 |       1 |    71 |      8 |       1 |    5118 |      14266 |       8992 |  196.5 |
| Fresh           |       21 |      20 |     15/24 |       0 |    79 |     20 |       4 |    5132 |    14366.5 |       9184 |  208.5 |
| Fresh + wording |       22 |      20 |     15/24 |       1 |    82 |     16 |       6 |  5065.5 |      14375 |       9120 |    214 |
| Full            |       22 |      18 |     14/24 |       1 |    78 |     21 |       8 | 54119.5 |     158065 |     108928 |    203 |
| Full + wording  |       21 |      19 |     16/24 |       1 |    76 |     15 |       2 |   54533 |   160087.5 |     109056 |  188.5 |
| Advanced        |       25 |      24 |     16/48 |       3 |   174 |     78 |      31 |   10232 |      29628 |      23680 |  255.5 |

| Run             | GLM RO | GLM EN | Flash RO | Flash EN | URL checks passed | First input |
| --------------- | -----: | -----: | -------: | -------: | ----------------: | ----------: |
| Pilot           |    4/6 |    4/6 |      5/6 |      4/6 |                23 |      4380.5 |
| Pilot + wording |    4/6 |    4/6 |      5/6 |      5/6 |                23 |        4394 |
| Fresh           |    5/6 |    4/6 |      4/6 |      2/6 |                20 |      4397.5 |
| Fresh + wording |    3/6 |    3/6 |      5/6 |      4/6 |                20 |        4408 |
| Full            |    4/6 |    3/6 |      4/6 |      3/6 |                18 |       52894 |
| Full + wording  |    5/6 |    4/6 |      4/6 |      3/6 |                19 |     52889.5 |
| Advanced        |   5/12 |   5/12 |     3/12 |     3/12 |                47 |        9311 |

The same prompts exposed to the full catalog used about 10.5 times the peak input of the seven-tool panel with the original wording. This comparison includes host overhead, tool access and record availability. It does not measure deferred discovery or describe every MCP host.

### What changed

- **Lookup and publication (1a, 5a).** The original pilot found the expected evidence in 8/8 and supported 4/8. With new wording it found 7/8 and supported 5/8. Title and link succeeded every time. Three of four initial publication answers misread the act date, falling to one of four with the new wording. One skipped the publication record. A correct initial qualification was blocked because the scorer required a redundant search URL alongside a resolver and publication. Keep the original result. Consider claim-level citations in a separate evaluator comparison.
- **Variations (1b, 2c).** Both pilot arms supported 7/8. On fresh questions the requested issuer was found and linked in only 1/4 and 2/4. The replay accepts only represented spellings and filters. Some answers questioned the fictional future year. Use past dates with invented entities in future tests, then check equivalent valid arguments before changing a tool.
- **Limits (2a, 6a).** Both pilot arms supported 6/8. In the focused confirmation, 5/8 and 4/8 were supported. Some answers inferred nonexistence from a missing card. A search result and a verified direct link are different evidence.
- **Publication confirmation.** Both focused arms supported 2/4. Neither repeated the date error. One variant answer invented a timeline fragment. In Full the act date was misused in 4/4 original and 2/4 variant answers. Only two of eight tried the issue browser and neither request matched a fixture. The synthetic issue with the matching ID is 263 on March 19. Issue 214 shares the March 4 act date. No answer retrieved the printed number. One variant answer correctly bounded what it could verify. Full therefore measured limited answers and discovery, with no verified printed numbers.
- **Advanced.** Supported results out of four each were 1c 2, 2b 2, 3a 0, 3b 0, 3c 1, 4a 3, 4b 0, 4c 0, 5b 0, 5c 0, 6b 4 and 6c 4. In all four bill lookups the lineage operation was attempted but unmatched. No annual trend request retrieved the series. Two change-feed answers omitted the next page. Three answers across the suite mentioned unsuccessful follow-ups whose precise inputs could not be verified and remained unclear. Scope the next experiment to matching equivalent filters, default vote roles and the failed issue lookups. Preserve fixed failure categories without retaining raw inputs.

### Review corrections

Neon identified a shared label that could admit the wrong decoy publication URL and Markdown formatting that could reject a correct URL. No completed session used that label. Each decoy now has its own label. Regression tests cover both directions and the 17 observed definitions. The published counts are frozen at the original review. Raw answers were not retained for rescoring. The final evaluator has a new fingerprint, so use it for new comparisons and keep reports with the code that generated them.

## Reproduce

Fixed-panel exercises load [the 17 historical definitions](../../tests/fixtures/mcp-eval/legislation-panel-2026-12-23.json) before applying a variant. They were recovered from an archived public catalog using the original label and schema adjustments. The unchanged December 23 fingerprint checks the content by name. It cannot certify the capture time or original list order. Keep the matching code and report together.

The live-schema tests still compare inputs with the local application's current definitions. `--full` uses that catalog with the existing historical label adjustments. Count-response and scope exercises keep their own definitions. The historical widget references are evaluation data only.

With the server dependencies installed, run the offline controls and preview the schedule from the server root.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval
python3 -B scripts/mcp-eval/legislation.py --plan
```

For provider trials follow the [OpenCode isolation instructions](mcp-execution.md). Use macOS with the existing managed logins, run serially and leave stdin and stderr on the terminal. Use a new private output path outside Git. Only stdout goes to metrics. The CLI may retain archived sessions. Never substitute production records, credentials, personal information or user traces.

```sh
out=$(mktemp -d)
python3 -B scripts/mcp-eval/legislation.py --run > "$out/pilot.jsonl"
python3 -B scripts/mcp-eval/legislation.py --report "$out/pilot.jsonl"
```

Use the same options on plan, run and report. Repeat with `--variant` for the one-description comparison. Add `--suite confirmation` for six fresh pairs, `--suite advanced` for the other twelve, or `--full` for discovery with the local catalog and observed legislation labels. Use `--suite confirmation --full` for the reachable-issue control. Only that combination supplies both the callable browser and a matching issue fixture. The report checks fingerprints, every attempt and all review decisions. A complete run with any unsupported answer or missing usage exits with status 1. Always check the report for completeness.

## When to stop

Try a single MCP change only for a recurring failure with enough evidence. Compare both arms on fresh questions. Keep the simpler version when gains disappear, support drops or a new identity, citation, access or disclosure error appears. If progress stalls, replay a valid request directly against the same read path with data version, identity, filters, access and page held constant. If that read succeeds, trace what MCP or the agent lost. Only a repeated material gap in that direct read warrants investigating API, database or search changes. Keep the working paths available meanwhile.
