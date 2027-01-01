# Optional MCP prompts and resources

**Keep the current tools and make examples optional.** A user-selected prompt supplies a question. It grants no permissions and cannot make an unavailable tool callable. A host with tools alone can ask the same question directly and use the text result. Keep scope, reporting period, missing values, access limits and citations in the tool's own result wherever relevant.

See [MCP Apps](../../widgets/README.md) for the current tool bindings. The measurements below describe the earlier catalog and its five widgets.

## Offline discovery

The original [pilot](../../scripts/mcp-eval/optional-surfaces.ts) retrieved the seven prompts available at the time in both languages through the local HTTP fixture. It ran the in-process selector on each returned question, with a second trial adding the published English title. The explicit trial scoped each question to its [primary dataset](../../tests/fixtures/mcp-eval/optional-prompts.ts). No model chose a tool or wrote an answer.

Each cell counts questions with **all example dependencies** available initially or after at most one permitted expansion. This measures a routing ceiling. A usable answer can require fewer tools, especially when the first step is clarification. Conversely, an agent has only four data reads per turn even if six operations are available.

| Selection             | Language | Initially | Within one expansion | Median description bytes | Median descriptor bytes |
| --------------------- | -------- | --------: | -------------------: | -----------------------: | ----------------------: |
| Full offline registry | Both     |     14/14 |                14/14 |                   33,884 |                 196,812 |
| Adaptive              | RO       |       5/7 |                  6/7 |                    1,336 |                   8,956 |
| Adaptive              | EN       |       6/7 |                  7/7 |                    1,458 |                   9,551 |
| Adaptive with title   | RO       |       6/7 |                  6/7 |                    1,336 |                   9,141 |
| Adaptive with title   | EN       |       6/7 |                  7/7 |                    1,458 |                   9,551 |
| Explicit dataset      | RO       |       5/7 |                  5/7 |                    1,207 |                   6,071 |
| Explicit dataset      | EN       |       5/7 |                  5/7 |                    1,207 |                   6,071 |

The last two columns measure compact UTF-8 JSON arrays of description strings and complete initial MCP descriptors. They exclude the expansion helper, subsequent calls, host instructions and optional results. The all-sources fixture used for this measurement had 122 tools. The in-process selector starts with at most five data tools. These measurements do not establish inference token usage, answer quality or how an external host manages its catalog.

- **Locality.** The title brought `search_entities` into the initial Romanian selection. It was already reachable. There is no demonstrated gain in overall reach.
- **Law.** In Romanian the missing operations fell into two different packs, legal links and Gazette publications. In English one Gazette expansion sufficed. The staged trial below separates these questions.
- **Explicit scopes.** Annual filings exclude registry resolution. Ask for the CUI when needed. Legislation excludes Gazette publication lookup. A host limited to that scope should identify the missing evidence and offer a separate, user-selected scope where available. Do not silently widen access. These gaps concern the example dependencies, not upstream availability.

## National budget bulletins

The optional [bulletin example](mcp-analytical-capabilities.md#check-a-budget-bulletin-revision) is the eighth question. It requires the release chain and the observation reader. It is absent when either is unavailable to the model. The seven-question comparison above predates this addition. Listing and reading a prompt make no data calls.

## A law across two user questions

**Keep the four-read limit.** A user who needs the full trail can start with the article and changes, then ask about publication and the adoption vote. A shorter first answer should identify the checks it omitted. The pilot gives no reason to split every legal query, launch another turn automatically or change the search service.

The [scripted trial](../../scripts/mcp-eval/law-stages.ts) used the real in-process router and validated the six argument objects against the current offline catalog. It then used successful stand-ins for data tools and selected a suitable expansion when one existed. The [questions](../../tests/fixtures/mcp-eval/law-stages.json) cover one invented law with three bilingual pairs in the pilot and three more in confirmation. Each cell counts completed routes out of three. These are optimistic limits. No model selected arguments or evaluated the evidence. The script passes the step number with an empty step history, so it cannot exercise invalid model calls or recovery.

| Requested checks                                   | Pilot RO | Pilot EN | Confirmation RO | Confirmation EN |
| -------------------------------------------------- | -------: | -------: | --------------: | --------------: |
| Six reads in one question                          |        0 |        0 |               0 |               0 |
| Four reads, omitting node and incoming references  |        2 |        3 |               2 |               3 |
| Four reads, then two on a user follow-up           |        3 |        2 |               3 |               3 |
| Same follow-up with the verified citation repeated |        3 |        3 |               3 |               3 |

Five combined requests needed more than one expansion. The other seven reached the four-read cap. The shorter route can surface a section hit, publication and vote. It cannot verify the exact node or list incoming references through the omitted operations.

Repeating the citation rescued one English pilot follow-up. It added no completions in confirmation and increased the sum of initial follow-up descriptor sizes across those six questions from 25,318 to 59,349 bytes. Across all twelve follow-ups it increased expansions from seven to eleven. Keep the citation available for disambiguation. Avoid injecting it into every follow-up.

The [separate evidence checks](../../scripts/mcp-eval/test_law_stages.py) replay the same arguments against synthetic projections. They match the verified act ID, document and main-text path. They reject ambiguous citations, another year, an annex or a duplicate match. The node supplies a location. The references include a repeated source, an unresolved source and another page. The publication record lacks a verified printed issue number. The adoption vote concerns the law. Nothing here proves that a particular vote changed the paragraph. These tests establish no live API limitation.

The [older synthetic records](../../scripts/mcp-eval/legislation_advanced.py) accept a narrow set of questions and arguments. For example, the section fixture accepts “Art. 8 Legea 57/2091” but misses “Art. 8 alin. (2) din Legea 57/2091”. It omits ballot-count variants that the voting handler supports. The synthetic publication also lacks the handler’s warning that the issue key is internal and the act date is separate from the publication date. A fixture miss establishes no absence of votes or articles. Check the same inputs through the handlers before changing an API or scoring an argument as invalid.

The staged projections use simplified links. They do not prove that the correct public document or vote page opens. Separate [legal and Gazette handler tests](../../tests/unit/legal/mcp-links.test.ts) check document and node parameters, conditional section anchors and missing issue details. [Lineage tests](../../scripts/mcp-eval/test_lineage.py) check each chamber’s vote link separately from the act page. Verify the actual destinations before relying on them for live answers.

## Model check with the older fixtures

**Fix the simulator before tuning the tools.** On 25 December 2026, 16 independent OpenCode sessions tested one synthetic law. All sessions finished. None produced a fully supported answer under the criteria below. This result cannot estimate live reliability.

| Question                                           | Required evidence retrieved | Call attempts | Retries | Cumulative input tokens |
| -------------------------------------------------- | --------------------------: | ------------: | ------: | ----------------------: |
| Combined investigation                             |                         0/4 |            17 |       0 |                  63,786 |
| Article and amendments                             |                         0/4 |            16 |       0 |                  58,504 |
| Publication and vote with citation                 |                         1/4 |            15 |       0 |                  47,467 |
| Publication and vote with citation and verified ID |                         2/4 |            13 |       2 |                  44,669 |

No combined or article session reached the exact paragraph. Of eight publication and vote questions, three retrieved both records. All three misstated the printed issue number or date. The other five treated a failed lookup as evidence that no vote was documented. Each had an unsupported ballot-count variant in the simulator. The actual handler accepted that option with synthetic records. Across the 13 sessions that retrieved the publication, every answer included its exact fixture URL, yet ten used the internal key as a printed number or the act date as the publication date. A correct URL alone does not establish support.

Each question ran once in Romanian and English on DeepSeek V4.1 Flash and GLM 5.4 High. The [OpenCode driver](../../scripts/mcp-eval/opencode.py) exposed only the six current definitions named in the law fixture. It used the first bilingual triplet, the [base law](../../scripts/mcp-eval/legislation_cases.py) from `pilot(False)` and the advanced projections. The last two conditions prefixed the follow-up with the citation alone or with the citation and verified ID 991057. These were separate sessions with supplied context. They did not measure a conversation continuing from the model’s own lookup.

A complete answer needed the correct main-text location and limited references for the article, the publication and adoption evidence for the follow-up, or both for the combined task. Claims also needed supporting links and appropriate uncertainty. Input totals include provider-reported cache reads and writes. One fifth attempt was stopped. Retries count repeated operations after failure. The offline commands below reproduce the contract checks. Historical session metrics and manual judgments require the private archive.

## Law evaluator controls

**Keep the historical runs separate.** The old combined retrieval check required five distinct results in four calls. Its 0/4 cannot measure model ability. The saved traces also contain 16 unlabeled attempts, including one blocked fifth call. Seven sessions recorded a ballot option mismatch. The logs lack exact arguments, so reconstructing every failed call or rescoring the original answers would be unreliable.

The [handler pilot](../../scripts/mcp-eval/law_evidence.py) runs [six handlers](../../scripts/mcp-eval/law-evidence.ts) over synthetic repositories through the local dispatcher. It uses the same first bilingual questions and four-call budget. Search accepts a bounded set of probes. The offline controls below measure the evaluator and handler contracts only.

| Offline control                                        | Old projection | New pilot |
| ------------------------------------------------------ | -------------: | --------: |
| Paragraph-qualified search in Romanian and English     |            0/2 |       2/2 |
| Vote retrieval across four valid argument combinations |            1/4 |       4/4 |
| Wrong article 88 or decree incorrectly matched         |            2/2 |       0/2 |
| Gazette explicitly reports missing printed details     |             No |       Yes |

In both languages, four scripted calls returned a main-body locator, incoming references, publication evidence and an adoption vote. The search result can supply the locator directly. An annex or an act card alone cannot. The combined structured results measured 4,238 bytes in Romanian and 4,213 in English as compact UTF-8 JSON, excluding transport and duplicate text.

The trace separates rejected inputs, unmodeled requests, successful empty results and budget stops. A retry is another execution of the same tool after failure. The first successful execution ends that sequence, including an empty result. Recovery measures execution only. Treat fixture gaps as inconclusive. Keep the attempt count and review whether a gap affected the answer.

Review each claim against its source. A matched URL is a signal only. Check the document and paragraph, unresolved or repeated references, chamber and tally, and uncertainty about the printed issue and date. The vote needs its own link. An act page can identify a search hit without proving an amendment to that paragraph. Review additional URLs and claims of absence by hand.

## Handler pilot with GLM High and Flash

**Keep the publication and voting handlers. Investigate paragraph retrieval next.** On 25 December 2026 both models retrieved and cited both sources in all eight follow-ups. Six answers met the full review criteria. One Romanian answer called the law by its internal ID. Another described the single returned publication as the only publication. Both gave the correct vote and distinguished unavailable printed details. The earlier projections yielded both records in 3/8 follow-ups. Changed fixtures and scoring prevent a causal comparison.

| Task                                    | Required sources retrieved | All required links matched | Supported after review | Calls | Cumulative input tokens |
| --------------------------------------- | -------------------------: | -------------------------: | ---------------------: | ----: | ----------------------: |
| Combined                                |                        0/4 |                        0/4 |                    0/4 |    16 |                  68,680 |
| Article and amendments                  |                        0/4 |                        0/4 |                    0/4 |    16 |                  51,509 |
| Follow-up with citation                 |                        4/4 |                        4/4 |                    4/4 |    14 |                  51,336 |
| Follow-up with citation and verified ID |                        4/4 |                        4/4 |                    2/4 |    10 |                  36,899 |

The author reviewed the answers and traces against criteria set before the run. GLM 5.4 High and DeepSeek V4.1 Flash each had 3/8 supported answers. Romanian had 2/8 and English 4/8. With one run per cell on one synthetic law, these differences cannot establish a better model, language or default prompt. Keep the ID optional.

Six of eight article or combined sessions retrieved incoming references. None reached the exact paragraph. Seven encountered unmodeled inputs across six node calls and four searches. One links call was rejected. The eighth session had no fixture miss and returned act-level evidence only. Before changing the API, compare section search and document paths against a broader set of known locators and competing annexes. The new trace distinguishes query, filter, document and path gaps without storing arguments. Earlier traces cannot resolve those categories.

Across 16 completed sessions, 56 calls included one retry with no recovery and no budget stops. OpenCode reported 208,424 cumulative input tokens including cache, 4,918 median peak input tokens and 4,691 output tokens. Two launches stopped before any model step and resumed serially. A local database error interrupted the Romanian GLM citation session after two calls and 3,519 input tokens. It remains outside the table. The other 15 completed sessions yielded five supported answers. The separately approved replacement added one supported answer, three calls and 12,440 input tokens.

**Scoring correction.** The original parser counted closing parentheses as part of a URL. Offline rescoring recovered 20 source matches across 11 answers, moving complete citation coverage from 1/16 to 8/16. Manual review still determines support. Adding diagnostic labels left five catalog listings and 19 scripted call responses byte-identical to the frozen bundle. No model was rerun for the scoring change.

For an authorized repeat, run one combination at a time to avoid local database contention. For example, use `python3 -B scripts/mcp-eval/law_evidence.py --run flash ro combined`. Cross `glm` and `flash` with `ro` and `en` and the four arms `combined`, `article`, `citation`, `identifier`. Keep output outside Git. Group only runs with the same bundle hash. Preserve unfinished attempts separately. The [offline checks](../../scripts/mcp-eval/test_law_evidence.py) need no provider access.

## Paragraph lookup investigation

The original evaluator recorded operation names and outcomes. The local OpenCode archive retained the inputs for the eight article and combined sessions. Matching the synthetic title, pilot interval and frozen questions recovered 32 calls. Replaying them with the original fixture reproduced the original outcomes. The archive and raw arguments remain outside Git.

| Observed input                                | Calls | What the original fixture did                          |
| --------------------------------------------- | ----: | ------------------------------------------------------ |
| Display label supplied as a node path         |     6 | Missed despite the right document ID                   |
| Citation followed by the article or paragraph |     3 | Accepted only the reverse word order                   |
| Citation alone with a matching year filter    |     1 | Missed after the filter bypassed the citation shortcut |
| Citation alone without a filter               |     2 | Returned the act without a paragraph                   |

The [search use case](../../src/modules/legal/core/usecases.ts) can answer a bare citation directly. A section hit can supply both a document ID and a node path. Both [original](../../src/modules/legal/shell/repo/outline-repo.ts) and [v2](../../src/modules/legal/shell/repo/v2/outline-v2.ts) outline readers look up the exact path. Five sessions used a display label instead. Separately, one incoming-reference request omitted both the act ID and the citation.

The expanded fixture accepts either word order for the same law, keeps searches for the law alone at act level and models the two known outline entries for D57. A label with no matching path returns an empty result. It cannot establish that the provision is absent. Contradictory filters, other years and competing annexes cannot supply the requested paragraph.

Replaying the **same calls** against the expanded fixture yielded a main-body hit in 3/8 sessions and both a hit and incoming references in 2/8. All 32 responses were identical across the two description variants. This replay holds later calls fixed, so it cannot show how a model would respond to a different first result.

### Paired description trial

**Keep the current public descriptions.** The candidate explains that search can return `documentId` and `nodePath` and that the node tool reads that exact path. It found more paragraphs in English, but the preselected criterion required gains in both languages and both models without losing a supported answer.

On 25 December 2026 we ran the same article and combined questions on GLM 5.4 High and DeepSeek V4.1 Flash in Romanian and English. Each of the eight matched pairs used the expanded fixture. The arms differed only in two descriptions. We alternated order across pairs. Each session used four calls. There were no retries after errors or budget stops.

| Metric                                        |   Current | Candidate |
| --------------------------------------------- | --------: | --------: |
| Exact main-body hit                           |       4/8 |       7/8 |
| English / Romanian hits                       | 1/4 · 3/4 | 4/4 · 3/4 |
| Flash / GLM hits                              | 2/4 · 2/4 | 4/4 · 3/4 |
| Hit on the first call                         |       2/8 |       4/8 |
| Article tasks with all required sources cited |       2/4 |       4/4 |
| Fully supported article answers               |       2/4 |       3/4 |
| Fully supported combined answers              |       0/4 |       0/4 |
| Sessions with unmodeled calls                 |       2/8 |       1/8 |
| Serialized six-tool list, UTF-8 bytes         |    10,563 |    10,507 |
| Cumulative input tokens including cache       |   127,895 |   121,858 |
| Median peak input tokens                      |     5,878 |   5,719.5 |
| Output tokens                                 |     2,840 |     2,900 |

Four pairs gained a hit and one lost it. Two gained a supported answer and one lost it. In the Romanian Flash article pair, both answers found the paragraph but only the control explicitly addressed the version limit. The author reviewed the answers with model and arm labels hidden. We required a scoped body location, version limits, grounded amendment references and exact links. Combined answers also needed publication and vote evidence. These judgments are specific to one fictional law. Token use rose in four pairs and fell in four.

A search hit can cite its own returned search page. After the run we verified exact URLs from the local archive and credited two additional locator citations. Complete article citations rose from 3/4 to 4/4 for the candidate and stayed at 2/4 for the control. The evaluator now compares a digest of that URL instead of storing its query in the trace. Adding the digest changed the bundle hash after the trial. Twelve listings and 46 scripted calls gave identical responses before and after the scoring change.

To repeat after provider approval, add `--panel law-control` or `--panel law-paths` to the [runner](../../scripts/mcp-eval/law_evidence.py). Use `article` and `combined` for each language and model. Keep the panel name alongside the bundle hash because both arms use the same bundle. Omitting the flag preserves the original fixture. Run `python3 -B -m unittest discover -s scripts/mcp-eval -p 'test_law*.py'` offline.

The [held-out investigations](mcp-law-holdout.md) use independent laws with different provision structures and a repeated annex definition. They prepare a comparison between a user-requested follow-up and a single turn. This trial establishes no live API limitation.

## Host compatibility

The [dispatcher tests](../../tests/unit/shared/mcp-optional-surfaces.test.ts) exercise all eight minimal registries. Removing each required operation or making it app-only hid the affected prompt and prevented direct retrieval in all 46 cases. Disabled examples and unsupported languages also failed safely. No prompt ran a data handler.

With eight examples and nine widgets, the prompt list measured 1,936 bytes, one selected prompt 155–585 bytes, the resource list 5,284 bytes and the bilingual evidence guide 951 bytes. The nine individual HTML reads totaled 4,584,359 bytes. These are compact JSON result sizes without transport envelopes. Fetch a widget only for rendering. Avoid putting its HTML in model context.

The full fixture verified all nine tool-to-resource bindings. The original fallback trial used entity search, entity snapshot, budget ranking, classification breakdown and timeseries. [Existing controls](../../tests/unit/shared/mcp-apps-ui.test.ts) cover legacy addresses, aliases and widget network restrictions. With counting fakes, tools/list and all five text and structured responses stayed identical with optional surfaces on or off. A missing resource returned a protocol error. Hosts can still display the original text without repeating the data call. Refused tool calls returned `AUTH_REQUIRED` without executing the handler. This checks transport behavior with synthetic data. It does not test browser rendering or real source responses.

## Reproduce

Run from the repository root with dependencies installed. No login or live database is required.

```sh
node --import tsx scripts/mcp-eval/optional-surfaces.ts
node --import tsx scripts/mcp-eval/law-stages.ts
python3 -B -m unittest discover -s scripts/mcp-eval -p 'test_law_*.py'
python3 -B -m unittest discover -s scripts/mcp-eval -p test_lineage.py
node_modules/.bin/vitest run tests/unit/legal/mcp-links.test.ts tests/unit/legal/v2-mcp-links.test.ts
node_modules/.bin/vitest run tests/unit/shared/mcp-apps-ui.test.ts tests/unit/shared/mcp-optional-surfaces.test.ts tests/integration/paging-guard.test.ts
```
