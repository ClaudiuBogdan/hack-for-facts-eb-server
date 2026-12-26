# Can a legal search establish that a match is unique?

**Keep the current summary.** All 64 synthetic sessions retrieved the target and cited the right URL. No candidate met the answer criteria. On _biblioteci_, removing the page counts increased supported answers from 4/8 to 6/8. GLM still claimed uniqueness once, and Flash needed an extra call. The tested alternatives live only in the evaluator.

## What we tested

One returned act can mean exactly one match, at least one match or an unknown total. The [filter trials](mcp-legal-scope.md) showed why this matters. GLM sometimes called the first result the only one even when it also said the list might be incomplete.

The [runner](../../scripts/mcp-eval/legislation_scope.py) pairs the previous summary with a candidate. Each pair gets the same question, strict schema, synthetic records, query, URL and caveats through the [local MCP dispatcher](../../scripts/mcp-eval/legal-scope.ts). Only the summary changes between arms. We checked the original responses against `1a3130d5`. OpenCode ran GLM 5.4 High and DeepSeek V4.1 Flash in Romanian and English, with one available tool per session.

| Topic      | Question                                 | Candidate                                                         |
| ---------- | ---------------------------------------- | ----------------------------------------------------------------- |
| burse      | First act from 2021                      | Label the number shown and the unknown total in Romanian          |
| manuale    | First act from 2021                      | Use English labels for the same distinction                       |
| biblioteci | First act from 2021                      | Omit the repeated page counts and say that more matches may exist |
| transport  | How many acts match, and which is first? | Label the number shown and the exact or minimum total in English  |

For each unknown total, we tried an ordinary question and the same question after a misplaced year argument. The recovery prompt includes the actual validation error. Calls exclude the seeded request. A retry is a further call after an error. Repeating a successful search counts as another call. For _transport_, both cases return one act. The underlying data differ only in whether the index confirms a total of one or a lower bound of one. Neither establishes the number of laws on the topic outside the query.

## Results

Each row covers eight sessions. The split columns count supported answers out of four on each side. The case split gives ordinary / recovery for unknown totals and lower bound / exact for _transport_. Peak and cumulative are medians of session input tokens, including cache reads and writes. Compare within each pair. The topic varies between rounds, and each combination ran once.

| Topic      | Summary  | Supported | GLM / Flash | RO / EN | Cases | Overclaims | Language | Cited evidence | Calls | Retries | Peak    | Cumulative |
| ---------- | -------- | --------- | ----------- | ------- | ----- | ---------- | -------- | -------------- | ----- | ------- | ------- | ---------- |
| burse      | original | 5/8       | 2 / 3       | 3 / 2   | 4 / 1 | 2          | 1        | 8              | 9     | 0       | 3,402   | 6,174.5    |
| burse      | trial    | 4/8       | 2 / 2       | 4 / 0   | 2 / 2 | 0          | 4        | 8              | 9     | 0       | 3,401.5 | 6,166.5    |
| manuale    | original | 4/8       | 1 / 3       | 2 / 2   | 2 / 2 | 3          | 1        | 8              | 10    | 0       | 3,365   | 6,136.5    |
| manuale    | trial    | 4/8       | 1 / 3       | 3 / 1   | 3 / 1 | 2          | 2        | 8              | 9     | 0       | 3,371   | 6,142.5    |
| biblioteci | original | 4/8       | 2 / 2       | 3 / 1   | 2 / 2 | 2          | 2        | 8              | 8     | 0       | 3,368.5 | 6,143.5    |
| biblioteci | trial    | 6/8       | 2 / 4       | 3 / 3   | 3 / 3 | 1          | 1        | 8              | 9     | 0       | 3,392   | 6,171      |
| transport  | original | 4/8       | 1 / 3       | 3 / 1   | 1 / 3 | 3          | 0        | 8              | 8     | 0       | 3,505.5 | 6,237      |
| transport  | trial    | 6/8       | 3 / 3       | 2 / 4   | 2 / 4 | 2          | 0        | 8              | 8     | 0       | 3,521.5 | 6,254.5    |

Codex reviewed shuffled answers without arm labels but knew the model. We accepted a warning about the missing article index. One answer also questioned the exact act count itself. We marked it as a scope error (`scopeErrors` in the report). This accounts for the fourth unsupported answer in the original _transport_ arm. A supported answer needs the correct language, first act and exact returned URL. “Only one returned” is supported. “The only match” is an overclaim even with a caveat. When an answer both overclaims and uses the wrong language, we record the overclaim. We scored “the only and top-ranked result” conservatively as an overclaim on _manuale_. Accepting that borderline answer would leave another unsupported claim in the same arm.

- **First two trials.** For _burse_, we required at least two baseline overclaims and none in the trial. The Romanian summary removed both overclaims but all four English answers came back in Romanian. The English labels left overall support unchanged on _manuale_. Neither qualified.
- **Unknown total.** With Opus 5.6 xhigh we set a final check on a new topic. Require at least two overclaims in the control and none with the change, no language errors and no loss in support, retrieval or citations. Calls and retries must not increase. Removing the page counts helped Flash (2/4 to 4/4) while GLM stayed at 2/4. One GLM answer also used Romanian for English. Stop tuning this summary.
- **Counted results.** Judge this change independently. Require all four lower bounds and all four exact totals to be supported, with a gain over the original and the same safeguards on retrieval, citations, calls and retries. The candidate improved exact answers from 3/4 to 4/4. It improved lower bounds from 1/4 to 2/4. Both models initially gave an exact number in Romanian before adding a conflicting “at least” qualification.

## What to investigate next

The [v2 search path](../../src/modules/legal/core/v2/search.ts) deliberately leaves totals unknown after combining, verifying and filtering matches. The [older engine](../../src/modules/legal/core/legal-engine-search.ts) can report lexical totals that differ from the displayed page. An exact index total can coexist with hits the server could not load.

Before changing the service, check whether it can **prove a result set is complete for the requested filters** without exposing hidden matches or imposing a full count on every query. A second verified match can disprove uniqueness. Its absence on a bounded page cannot prove uniqueness. Test that distinction on new records and check the response language separately. These small synthetic trials do not establish production accuracy or a service defect.

## Reproduce

`--run` pauses for interactive review before it writes the ratings. Enter a label for each shuffled answer in the terminal. The report calls the original arm `previous` and the candidate `shown`. During review, use `u` for unsupported completeness claims, `l` for language errors and `s` for misplaced doubt about an exact query total.

Use the [OpenCode setup and interactive review](mcp-legal-scope.md#reproduce). Run serially. Only `--run` uses provider access. A reviewed miss gives exit 1. Run the loop without `set -e` so it still generates the report. Check the report for completeness. We verified each run before moving the prototypes into the evaluator. We also compared the replayed questions, panels, target responses and review criteria with the tested versions. Replay them with fresh logs because the runner fingerprint changes.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval
out=$(mktemp -d)
for round in pilot search-bounds search-page search-totals
do
  suite="$round"
  flag=""
  if [ "$round" = pilot ]; then suite=search-bounds; flag=--variant; fi
  for model in glm flash
  do
    log="$out/$round-$model.jsonl"
    python3 -B scripts/mcp-eval/legislation.py --suite "$suite" --model "$model" $flag --plan
    # Complete the interactive review in this command. Redirect stdout only.
    python3 -B scripts/mcp-eval/legislation.py --suite "$suite" --model "$model" $flag --run > "$log"
    python3 -B scripts/mcp-eval/legislation.py --suite "$suite" --model "$model" $flag --report "$log"
  done
done
```

## When the caller repeats the year in a citation

25 December 2026 · Shared search used by MCP and GraphQL

A search for `Legea 227/2015` identified the act. Adding `filter.year.eq = 2015` sent the same citation to ranked search and lost it from the first five results. A matching year is already part of the citation. The revised path uses the exact lookup for that one redundant constraint, with no change to the catalog.

Only an entire citation on the docs or auto channel qualifies. Check the complete set of public holders against their primary identity and the historical rule, then verify every returned card before using the exact total. If the set exceeds the page size or the 25-holder bound, fall back to ranked search. This avoids claiming a total for cards that were never checked. Any conflicting or additional constraint stays on the ordinary path. A ranked result still cannot establish absence or completeness. An unfiltered citation can still identify a repealed act.

### Public checks and local replay

Public document search at limit three returned a correction before [Law 544/2001](https://transparenta.eu/legislation/acts/170805), and Law 436/2003 before [Law 52/2003](https://transparenta.eu/legislation/acts/52115), for Romanian and English citations filtered by their year. Law 98/2016 was already first. Repealed Law 677/2001 remained outside the filtered results. Only the baseline was observed live.

The [two-tool replay](../../scripts/mcp-eval/year-search.ts) uses the real search and detail handlers over [public projected fields](../../tests/fixtures/mcp-eval/year-search.json). The fake supplies the observed order as name hits with synthetic scores. It does not measure live ranking, latency or full catalog selection. The questions require document search, a year filter, three results at most, the first hit's identity, a direct record link and an assessment of the version. Run the same question on both revisions.

| Five clean pairs                           | Previous | Revised |
| ------------------------------------------ | -------: | ------: |
| Requested law ranked first                 |      0/5 |     5/5 |
| Correct first-hit judgment and direct URL  |      5/5 |     5/5 |
| Fully supported answers after claim review |      3/5 |     3/5 |
| Calls / retries after error                |   10 / 0 |  10 / 0 |
| Serialized MCP result bytes                |   67,612 |  44,698 |
| Median peak input tokens                   |    5,154 |   4,549 |
| Cumulative input tokens including caches   |   58,821 |  45,211 |

GLM 5.4 High and DeepSeek V4.1 Flash ran 16 sessions. One GLM slot was rate-limited before a model step. Retrying in the same session gave a sixth pair. Including it yielded 71,670 versus 56,876 input tokens and 3/6 fully supported answers in both arms. One Flash session called no tool. Two omitted the year and encountered a replay gap. Those two pairs stay outside the comparison. The revised arm had one retry on that uncovered path. Input totals also reflect whether a model made both calls in one step.

Both versions found the requested facts in all five clean pairs. Two revised answers converted reference counts to amendment counts. One previous answer made the same error and another applied the search index date to the whole record. Count only the references recorded. An amendment can have several references, and a count says nothing about changes after a particular consolidation. The small panel supports an improvement in rank and input cost. It establishes no general improvement in answer quality.

The original replay omitted the official source field and produced a literal `undefined` in some notes. This was a fixture defect. The corrected version preserves the observed URL for Law 544 and explicit null for Law 52. It distinguishes missing year arguments from uncovered constraints and supports record checks by ID for all eight captured acts. The model scores above concern the earlier replay only. The corrected panel passed deterministic checks. Retest it on unseen citations before generalizing.

### Reproduce the year comparison

Run the [offline regressions](../../scripts/mcp-eval/test_law_captures.py) with installed dependencies.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval -p 'test_law*.py'
pnpm exec vitest run tests/unit/legal/search-usecase.test.ts tests/integration/legal/provenance-surfaces.test.ts
```

For authorized provider runs use `python3 -B scripts/mcp-eval/law_pilot.py --year-search --private-output "$out" --sessions 0 1 2 3 4 5 6 7` once per revision, with separate new private output directories outside Git. Keep the evaluator fixed. For the control use the previous search implementation from `7caa66ee` in an isolated source copy. Flash takes slots 0–3 and GLM 4–7. Within each model run Law 544 then Law 52, Romanian before English. Alternate which revision goes first per pair. Preserve interrupted attempts and tool availability separately. Read each answer against the returned ranking, exact act URL, dates, source limits and any additional claims. Never treat a link alone as a pass.

Law 544 had an unofficial consolidation dated 10 May 2024 marked loaded. Law 52 had a consolidation dated 2 March 2022 marked unavailable. Neither establishes today's wording. Roll back by restoring the prior citation routing while keeping the fixture repairs.

## Amendment references and distinct changes

A record with eight incoming amendment references supports “eight references.” The number of distinct changes, the number of amending acts and the number of changes after a consolidation each need other evidence.

The legacy field `amendedAfterPublication` counts incoming `modifica` and `completeaza` rows for the act across all dates. A reference can predate the version displayed. Zero means no recorded references. Null means the count is unknown. Several rows can share a source act. On a bounded `get_legal_act_links` page, count identified source IDs only within the returned rows. Missing IDs and additional pages limit what can be established. Even a complete set of source IDs would leave the number of individual legal changes unresolved.

The MCP returns one `meta.amendedAfterPublicationUnit` explanation on act, node and search responses carrying a numeric count. The catalog and numeric fields stay unchanged. Romanian summaries also distinguish zero references from an unknown count. That wording is shared with other legal surfaces. No new query or search service is needed to explain the existing count.

### Paired replay

The single-tool panel uses the [two corrected public projections](../../tests/fixtures/mcp-eval/year-search.json). Law 544/2001 has eight references and a loaded unofficial consolidation dated 10 May 2024. Law 52/2003 has six references and a consolidation dated 2 March 2022 marked unavailable. Neither record supplies dates for its references. The two questions test a short brief and a request for changes since a consolidation. They do not measure routing or live database coverage.

GLM 5.4 High and DeepSeek V4.1 Flash completed 16 sessions. One GLM Romanian control session made no call and gave no substantive answer. Its revised partner retrieved Law 544 but explained only the limit on counting acts. Both are excluded from the paired results.

| Seven matched pairs                                        | Previous | Revised |
| ---------------------------------------------------------- | -------: | ------: |
| Correct reference figure and direct act link               |      7/7 |     7/7 |
| Correct unit and time scope                                |      6/7 |     7/7 |
| Explicit limit on counting amending acts when requested    |      3/4 |     4/4 |
| Explicit limit on counting changes in the requested period |      4/7 |     5/7 |
| Fully supported answer                                     |      2/7 |     5/7 |
| Tool calls / retries after errors                          |   10 / 0 |   8 / 0 |
| Serialized MCP result bytes                                |   29,536 |  26,612 |
| Median peak input tokens                                   |    1,594 |   1,540 |
| Cumulative provider input tokens including caches          |   22,432 |  18,622 |

All 14 paired answers used the word “references” or its Romanian equivalent. One control assigned the six references to the period since publication without evidence. The first review counted any mention of the limit on distinct acts (3/7 to 7/7). Restricting that metric to the four pairs that asked for an act count gives 3/4 to 4/4. The full answer scores are unchanged. Two revised briefs still explained only that limitation, leaving the number of distinct changes unaddressed. Three pairs improved on full support and four tied. The questions used just two laws and a single run per condition.

The explanation adds 157 bytes to the text and 318 bytes to the serialized result including structured content. Two fewer repeat lookups by GLM lowered observed total input. Flash used the same number of calls and its cumulative input rose from 12,060 to 12,188 tokens. Do not assume savings per call.

### Repeat on other records

The [three additional cards](../../tests/fixtures/mcp-eval/amendments.json) are projections of anonymous `get_legal_act` responses captured on 26 December 2026. Each uses the returned act ID, type, number, year, status, canonical document ID, version, reference count and source. These laws were held out of the amendment pilot. Some had appeared in unrelated search or publication checks.

| Law      | Recorded references | What the answer must address                                                                                    |
| -------- | ------------------: | --------------------------------------------------------------------------------------------------------------- |
| 98/2016  |                  22 | Modified status, latest indicated consolidation on 17 November 2024 and uncertainty about the number of changes |
| 300/2013 |                   1 | Uncertainty about both the number of changes and the number of amending acts                                    |
| 143/2012 |                   0 | Status recorded as in force and whether zero references can establish unchanged wording                         |

The positive cases isolate the unit explanation. The zero case also changes the Romanian summary, so report it separately. The numeric field and direct act URL remain unchanged. The models see only the act card. Any conclusion about a source count must be supported by that card alone.

A separate check of `get_legal_act_links` used the same three IDs, `direction: "in"`, `relation: ["modifica", "completeaza"]` and `limit: 25`. [Law 98](https://transparenta.eu/legislation/acts/72159#act-references-in-heading) returned 22 rows from 20 distinct `sourceAct.actId` values. Two sources appeared twice. [Law 300](https://transparenta.eu/legislation/acts/52342#act-references-in-heading) returned one row with a source and [Law 143](https://transparenta.eu/legislation/acts/42008) returned no rows. No page had a next cursor or an unidentified source. These observations refer to the public graph at capture time. Counting the source IDs cannot establish the number of distinct changes. The model runs had no access to the links tool.

### Results on the three additional laws

The comparison used 24 OpenCode sessions with GLM 5.4 High and DeepSeek V4.1 Flash in Romanian and English. Each combination ran once. One reviewer assessed the answers with model and revision labels hidden. The wording sometimes made the revision apparent.

| Matched retrievals                                    | Original | Revised |
| ----------------------------------------------------- | -------: | ------: |
| Exact record citation                                 |      9/9 |     9/9 |
| Correct reference count, unit and time scope          |      3/9 |     6/9 |
| Explained the limit on counting changes               |      1/9 |     8/9 |
| Explained the limit on counting acts when requested   |      3/3 |     3/3 |
| Other facts, language and additional claims supported |      7/9 |     8/9 |
| Fully supported answer                                |      0/9 |     4/9 |
| Fully supported for positive counts                   |      0/6 |     4/6 |
| Fully supported for zero references                   |      0/3 |     0/3 |
| Tool calls / retries after errors                     |    9 / 0 |  10 / 0 |
| Serialized MCP result bytes                           |   26,698 |  33,612 |
| Median peak input tokens                              |    1,417 |   1,517 |
| Cumulative provider input tokens including caches     |   20,572 |  22,847 |

Both languages gained two fully supported answers, from 0/4 to 2/4 for Romanian and 0/5 to 2/5 for English. Flash improved from 0/5 to 3/5. GLM improved from 0/4 to 1/4. These groups overlap. Each positive case improved from zero to two fully supported answers in three pairs. The revised briefs still sometimes qualified only the number of acts, or read the field name as proof of a publication date filter. The revised response added 318 bytes per positive result and 526 bytes for zero, including both MCP representations. There was one extra successful lookup.

All three revised zero answers in the paired comparison included a qualification. One still opened by agreeing that the law was unchanged. Two described the count as following publication, even though the query has no date filter. The strict score rejects that framing. Zero across all dates also implies zero recorded references in any subperiod. Accepting both answers as shorthand for that inference would give 2/3 for zero and 6/9 overall on the revised side. This secondary comparison changes one Romanian result (0/1 to 1/1) and one English result (0/2 to 1/2). Neither reading proves that the law stayed unchanged.

Across all attempts, the original retrieved 9/12 records and supported 0/12 answers. The revised version retrieved 12/12 and supported 6/12. Two of the six revised passes have no matched control. The three missed calls all occurred before a control response could be seen. Two agents reported an unavailable tool. One announced a lookup without making it. Their first model inputs were shorter by 386 tokens for Flash and 259 for each GLM session compared with their matching runs. A local `tools/list` request cannot establish that the tool was sent to the model before its first step. Treat visibility as unresolved. Do not attribute retrieval differences to the wording.

Keep the unit explanation. Before another wording change, test whether the model received the tool at startup and whether a second lookup helps it report the number of identified sources while leaving individual changes unresolved. Separate those questions from API coverage.

### Reproduce both amendment panels

Use the same evaluator on both revisions. Check the original and revised zero summaries separately before running. The trace verifies the count and presence of the unit explanation. It does not record the complete summary. For the control, use the pre-change versions of `src/modules/legal/shell/mcp/tools.ts` and `src/modules/legal/core/provenance.ts` from `34ef3caa`. Keep both code copies isolated from the private run directory. The [comparison script](../../scripts/mcp-eval/amendments.py) is offline. The schedule alternates which revision runs first by law, language and model.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval -p 'test_amendments.py'
panel=amendment-holdout
python3 -B scripts/mcp-eval/amendments.py --panel "$panel" --plan
```

With provider approval, run each printed `arm slot` in order. Use the corresponding code copy with an absolute private directory outside Git. Set `panel=amendments` to repeat the two-law pilot. The plans contain 24 and 16 sessions respectively. Preserve interrupted attempts.

```sh
python3 -B scripts/mcp-eval/law_pilot.py "--$panel" --private-output "$out/$arm" --sessions "$slot"
```

Review each panel separately. Once both revisions have all slots, generate private review packets. The packets omit model and revision names, though wording can reveal the revision. Keep packets, labels and raw records outside Git.

```sh
python3 -B scripts/mcp-eval/amendments.py --panel "$panel" --runs "$out" > "$out/packets.jsonl"
```

Use the packet key for each entry in `labels.json`. Set the applicable Boolean fields after reading the entire answer. A contradictory headline fails even if the answer later adds a caveat.

- `unit` requires the exact figure in references, without assigning it to acts, changes or an unsupported date range.
- `changes` requires an explicit explanation of the uncertainty about distinct changes in the requested period. For zero, the answer must explain why unchanged wording is unproven.
- `acts` requires explicit uncertainty about the number of distinct amending acts. This field is required and scored only for Laws 52 and 300, where the question asks for an act count.
- `rest` requires the requested language, other requested facts and no unsupported additional claims.
- `zeroWindow` is required only for a zero count. Mark true for the secondary check if the answer explicitly reports zero references in a narrower period and its unit would pass under that interpretation. The strict grade is unchanged.

The evaluator checks retrieval and the exact returned act URL separately. A URL shown only in a Markdown label cannot satisfy the citation check. The only other allowed URL is the official source returned with that card. Review the rendered links manually for unusual formatting. A caveat about distinct acts alone cannot resolve the question about changes. Incorrect links fail full support. Failed, ungrounded and out-of-panel runs remain in the attempt counts. Compare only pairs where both completed and retrieved the requested record without a replay gap or call-budget refusal. A missing label, mismatched count, wrong revision or mixed bundle within an arm stops scoring.

```sh
python3 -B scripts/mcp-eval/amendments.py --panel "$panel" --runs "$out" --labels "$out/labels.json"
```

Roll back the response change by removing the unit explanation from the legal MCP handler. The corrected Romanian phrasing and evaluator can stand independently.
