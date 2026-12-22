# Naming and describing MCP tools

A caller needs a stable identifier. A person choosing between tools needs a clear label. The model needs enough information to tell similar operations apart and interpret the result.

Keep the existing callable names. The revised titles and descriptions below reduced calls on the full catalog from 31 to 20 across both models. The minimum answer checks went from 20/20 to 19/20. We retained the factual boundaries, corrected misleading parameter help and kept additional material optional. The [results](#what-the-pilot-measured) include the failed check and its separate follow-up.

## Writing a tool

- **Name.** For a new operation, use a short verb and the object it acts on. Add the domain where it removes ambiguity. Match the existing lower-case underscore style, such as `count_legal_acts`. Avoid version numbers, vendor prefixes and internal abbreviations unless the term is familiar to the user. An existing name is a public contract used by clients, skills and saved calls.
- **Title.** Use a natural label. For example, “Municipal disclosure records” and “Municipal disclosure coverage” distinguish individual rows from a ratio. The HTTP registry sends the title in two places for different hosts. Some model adapters only see the name and description.
- **Description.** Say what comes back and what the answer can mean. A short factual boundary such as “Domains can overlap” prevents a misleading total. An article locator yields a position without the provision text. Leave the choice of workflow to the caller.
- **Parameters.** Put valid values, defaults, units and filter examples in the schema. Keep a material limitation in the description if omitting it could change the choice of operation. A short description is useful only while the result stays understandable.
- **Optional context.** Prompts are reusable questions a user can choose. Resources hold reference material that the host can surface. Neither grants access, registers a missing tool or replaces an authorization check. Keep a usable text answer when a widget is unavailable.

The [MCP tool specification](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) separates the callable name, display title and description. Its recommended identifier range is 1–128 ASCII letters, digits, dots, underscores or hyphens, unique within a server. [OpenAI’s plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines) favor specific action names, accurate limits and fair discovery. [OpenAI’s testing guide](https://developers.openai.com/plugins/guides/optimize-metadata) recommends direct, indirect and negative examples and changing one field at a time. The data and scope tell a caller where an operation applies. [Anthropic’s evaluations](https://www.anthropic.com/research/writing-tools-for-agents) found model-dependent effects from placing the domain before or after the action.

## Four operations under test

The 120 standard identifiers at `b2d1914e` were unique and within the recommended character set. The longest was 45 characters. All titles were distinct. The following alternative IDs appeared only in isolated test catalogs, with a single identifier for each operation.

| Callable ID                       | Experimental ID  | What the shorter description preserves                                                                     |
| --------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------- |
| `count_legal_acts`                | `legal_counts`   | Domains can overlap, some groupings omit unknown values, and results can be truncated.                     |
| `get_legal_node`                  | `legal_locator`  | An exact path locates a node. Its position and link can be missing. The response omits the provision text. |
| `list_primarii_entities`          | `list_primarii`  | A page of municipal records differs from the filtered total. Territory filters depend on availability.     |
| `aggregate_primarii_transparency` | `primarii_stats` | Coverage is a fraction of recorded checks. A blocked check differs from a missing disclosure.              |

The four descriptions went from 1,948 to 788 UTF-8 bytes. The entire standard catalog went from 224,067 to 222,966 bytes, including display titles and parameter help. The difference is about half a percent of the catalog. For large reductions in the first request, test deferred loading or the [agent’s smaller selection](mcp-tool-selection.md).

## How to test changes

Start with the [server selection checks](mcp-tool-selection.md). Establish the question, expected evidence and a confusing neighboring intent before editing a descriptor. Include Romanian and English, an unrelated editing request, and a fresh comparison that stays out of tuning. Preserve failed attempts.

```sh
pnpm eval:mcp
python3 -B -m unittest discover -s scripts/mcp-eval
python3 -B scripts/mcp-eval/metadata.py --model flash --plan
```

These three commands run offline. In the first command’s report, compare `metadata.discovery` and `metadata.confirmation.discovery`. Each gives `previousRank` and `rank` on the same catalog. A null means the word match did not find the intended tool. Only the current selector is used for the availability check. The confirmation set reports first-call misses and fails on lost reachability.

The remaining commands use the configured OpenCode plan on macOS and spend provider quota. Run sequentially, once with `flash` and once with `glm`. Keep JSONL output outside Git. The [summary tool](../../scripts/mcp-eval/summarize.py) accepts it on standard input and exits unsuccessfully for incomplete or failed trials.

```sh
python3 -B scripts/mcp-eval/metadata.py --model flash
python3 -B scripts/mcp-eval/metadata.py --model flash --confirmation --full --arms original wording
python3 -B scripts/mcp-eval/metadata.py --model flash --confirmation --full --cases article --repeats 2 --arms original wording
python3 -B scripts/mcp-eval/metadata.py --model flash --confirmation --cases domains coverage --arms wording exposed prompt guide
```

The [fixture](../../tests/fixtures/mcp-eval/metadata.json) freezes the previous labels, the comparison questions and a separate confirmation set. All arms use the corrected parameter help for legal node paths. The current and legacy repositories both require an exact path within the document. Article numbers can repeat in annexes. The default comparison uses 17 real definitions for legislation, municipalities and nearby operations. The full catalog excludes only the two optional legacy searches. The same [simulator](../../scripts/mcp-eval/metadata_records.py) returns invented records in every condition.

| Condition     | Change                                                               |
| ------------- | -------------------------------------------------------------------- |
| `original`    | Previous titles, descriptions and names                              |
| `description` | Description only                                                     |
| `name`        | One replacement ID per target in the simulator only                  |
| `wording`     | Description and display title, including the annotation              |
| `exposed`     | Same wording with a prompt and reference guide available to the host |
| `prompt`      | Same wording plus a user-selected request to explain evidence limits |
| `guide`       | Same wording plus the current bilingual reference text               |

The [MCP prompt](https://modelcontextprotocol.io/specification/2026-07-28/server/prompts) and [resource](https://modelcontextprotocol.io/specification/2026-07-28/server/resources) conditions model a host that includes the selected text. Only the exposed condition advertises these capabilities in the simulator. The prompt and guide conditions insert the selected text directly. Editing controls never receive extra text. The simulator records list and retrieval requests separately. A list request alone cannot establish what reached the model.

Measure the first operation, whether its arguments obtained evidence, later calls, source references, answer checks and tokens across all steps. An evidence miss can mean the fixture lacks a valid alternative. The [scorer](../../scripts/mcp-eval/metadata.py) checks minimum content and cannot detect every unsupported claim. Never substitute a later answer for a completed miss. Repeats show variability on a fixed question. They cannot establish accuracy on unseen datasets.

For new work, preserve the current catalog as the baseline for the specific operations under test. Update the synthetic records and expected outcomes together. The catalog byte report helps prioritize long entries. Provider measurements establish whether the change actually saves input.

## What the pilot measured

On 22 December 2026, OpenCode 2.6.4 ran DeepSeek V4.1 Flash and GLM 5.4 High in separate fresh sessions. Opus 5.6 proposed the initial questions before seeing the descriptions. We then added an exact legal path because the repository requires one. The second set used different questions. One observation per task, language and condition makes these results directional.

### Finding the right record

For each of eight factual questions, a first choice means the first call used the intended tool. First evidence also requires that call to match the synthetic record. The 17-tool experiment measured discovery while we corrected the answer checker. The table excludes preliminary answer grades. All 16 editing controls made zero data calls. One Flash session timed out before its first step and restarted.

| Variant               | Flash first choice | Flash first evidence | GLM first choice | GLM first evidence | Median paired change in first input, Flash / GLM |
| --------------------- | ------------------ | -------------------- | ---------------- | ------------------ | ------------------------------------------------ |
| Previous wording      | 6/8                | 4/8                  | 8/8              | 6/8                | Baseline                                         |
| Short ID only         | 8/8                | 7/8                  | 7/8              | 7/8                | −6 / −7 tokens                                   |
| Description only      | 8/8                | 8/8                  | 8/8              | 8/8                | −293 / −272 tokens                               |
| Title and description | 7/8                | 7/8                  | 8/8              | 8/8                | −294 / −274 tokens                               |

Shorter IDs gave mixed results across models and saved few initial tokens. Keep the callable names stable. Display titles help distinguish records from coverage in a picker. This trial cannot show which title fields OpenCode forwarded to either model.

With the revised text, a simple word match put the desired tool in the top three for 7/8 initial questions and 6/8 fresh questions, up from 5/8 and 3/8. The earlier discovery panel held at 7/14. For municipal lists, changing only the description lost one earlier match. The new title restored it.

The in-app selector still offered all 124 earlier first operations in its opening set. For the eight fresh questions, the automatic mode improved from 6/8 to 7/8. Explicit selection stayed at 7/8. Both missed the Romanian question about ranking legal topics by count. The operation remained available through expansion. The model still has to request that expansion.

### Answers with the full catalog

Both models retrieved the requested record and cited its synthetic source in all eight factual questions per condition. A factual pass also required minimum content checks. Each language had four lookups and one rewrite. The checker was fixed before these runs. A Flash session that timed out without a step or answer restarted once.

| Model | Wording  | RO passes | EN passes | First evidence | Calls | Retries | Median first input | Median cumulative input | Median seconds |
| ----- | -------- | --------- | --------- | -------------- | ----- | ------- | ------------------ | ----------------------- | -------------- |
| Flash | Previous | 5/5       | 5/5       | 6/8            | 15    | 2       | 60,354             | 121,002                 | 13.7           |
| Flash | Revised  | 4/5       | 5/5       | 7/8            | 9     | 1       | 60,060             | 120,405.5               | 13.9           |
| GLM   | Previous | 5/5       | 5/5       | 7/8            | 16    | 4       | 57,686             | 115,732.5               | 17.4           |
| GLM   | Revised  | 5/5       | 5/5       | 7/8            | 11    | 2       | 57,412.5           | 115,077                 | 20.2           |

Median paired first input fell by 293 tokens on Flash and 273 on GLM. Median paired cumulative input fell by 571 and 643.5 tokens respectively. Paired changes compare the same question and language before taking the median. Input includes cache reads and writes. Cumulative usage counts a prefix again on later steps. Fewer calls did not reliably lower elapsed time.

Flash missed the Romanian article answer check with the revised wording despite retrieving and citing the record. The log cannot distinguish a wording variation from an omitted fact. Each model then repeated both article questions twice per condition with the full catalog. All 16 repeats passed in one call each. Keep the original miss in the comparison. Repetition on two questions cannot establish equal answer quality.

### Optional context

The same two factual questions in both languages used 17 definitions. Each model answered four questions per condition. First-input changes are paired medians against the revised wording alone.

| Extra material     | Flash passes | GLM passes | Calls, Flash / GLM | Retries, Flash / GLM | Initial tokens added, Flash / GLM |
| ------------------ | ------------ | ---------- | ------------------ | -------------------- | --------------------------------- |
| None               | 4/4          | 4/4        | 6 / 7              | 1 / 1                | Baseline                          |
| Advertised to host | 4/4          | 4/4        | 4 / 9              | 0 / 2                | 1 / 1                             |
| Selected prompt    | 4/4          | 4/4        | 8 / 16             | 2 / 7                | 26 / 26.5                         |
| Included guide     | 4/4          | 3/4        | 6 / 7              | 0 / 1                | 221 / 209.5                       |

OpenCode listed prompts in all eight advertised trials. It never fetched the prompt, listed resources or read the guide. The selected prompt raised combined calls from 13 to 24. With the guide, GLM missed the Romanian legal-count answer check. None of the additions improved on the baseline, which already passed all eight checks. Keep the existing guide and user-selected examples optional. Evaluate actual retrieval separately in each supported client.

### Company tools

[Company profiles and statements](mcp-company-tools.md) covers the next comparisons. The tests hold neighboring tools fixed and check cited decisions about financial qualifications, registry coverage and public flows. Changes to a callable identifier still need a compatibility plan for existing clients.

### Catalog evaluation

[Discovery across datasets](mcp-catalog-discovery.md) explains the bilingual catalog checks, per-tool replay, separate full-catalog sample and direct-purchase answer tests.
