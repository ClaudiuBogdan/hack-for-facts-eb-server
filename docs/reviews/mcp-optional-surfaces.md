# Optional MCP prompts and resources

**Keep the current tools and make examples optional.** A user-selected prompt supplies a question. It grants no permissions and cannot make an unavailable tool callable. A host with tools alone can ask the same question directly and use the text result. Keep scope, reporting period, missing values, access limits and citations in the tool's own result wherever relevant.

## Offline discovery

The [pilot](../../scripts/mcp-eval/optional-surfaces.ts) retrieved all seven published prompts in both languages through the local HTTP fixture. It ran the in-process selector on each returned question, with a second trial adding the published English title. The explicit trial scoped each question to its [primary dataset](../../tests/fixtures/mcp-eval/optional-prompts.ts). No model chose a tool or wrote an answer.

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

The last two columns measure compact UTF-8 JSON arrays of description strings and complete initial MCP descriptors. They exclude the expansion helper, subsequent calls, host instructions and optional results. The all-sources fixture has 122 tools. The in-process selector starts with at most five data tools. These measurements do not establish inference token usage, answer quality or how an external host manages its catalog.

- **Locality.** The title brought `search_entities` into the initial Romanian selection. It was already reachable. There is no demonstrated gain in overall reach.
- **Law.** In Romanian the missing operations fell into two different packs, legal links and Gazette publications. In English one Gazette expansion sufficed. The staged trial below separates these questions.
- **Explicit scopes.** Annual filings exclude registry resolution. Ask for the CUI when needed. Legislation excludes Gazette publication lookup. A host limited to that scope should identify the missing evidence and offer a separate, user-selected scope where available. Do not silently widen access. These gaps concern the example dependencies, not upstream availability.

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

## Host compatibility

The [dispatcher tests](../../tests/unit/shared/mcp-optional-surfaces.test.ts) exercise all seven minimal registries. Removing each required operation or making it app-only hid the affected prompt and prevented direct retrieval in all 42 cases. Disabled examples and unsupported languages also failed safely. No prompt ran a data handler.

The prompt list measured 1,663 bytes, one selected prompt 155–228 bytes, the resource list 2,920 bytes and the bilingual evidence guide 951 bytes. The five individual HTML reads totaled 2,246,355 bytes. These are compact JSON result sizes without transport envelopes. Fetch a widget only for rendering. Avoid putting its HTML in model context.

The full fixture verified the tool-to-resource bindings for entity search, entity snapshot, budget ranking, classification breakdown and timeseries. [Existing controls](../../tests/unit/shared/mcp-apps-ui.test.ts) cover legacy addresses, aliases and widget network restrictions. With counting fakes, tools/list and all five text and structured responses stayed identical with optional surfaces on or off. A missing resource returned a protocol error. Hosts can still display the original text without repeating the data call. Refused tool calls returned `AUTH_REQUIRED` without executing the handler. This checks transport behavior with synthetic data. It does not test browser rendering or real source responses.

## Reproduce

Run from the repository root with dependencies installed. No login or live database is required.

```sh
node --import tsx scripts/mcp-eval/optional-surfaces.ts
node --import tsx scripts/mcp-eval/law-stages.ts
python3 -B -m unittest discover -s scripts/mcp-eval -p test_law_stages.py
python3 -B -m unittest discover -s scripts/mcp-eval -p test_lineage.py
node_modules/.bin/vitest run tests/unit/legal/mcp-links.test.ts tests/unit/legal/v2-mcp-links.test.ts
node_modules/.bin/vitest run tests/unit/shared/mcp-apps-ui.test.ts tests/unit/shared/mcp-optional-surfaces.test.ts tests/integration/paging-guard.test.ts
```
