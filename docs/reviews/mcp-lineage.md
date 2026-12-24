# Bills and votes behind a law

## What the evidence supports

`get_parliament_law_lineage` starts with a numeric act ID from a legal lookup. Its main link opens the act. Each returned vote has a separate vote page. The two pages support different claims.

- A bill listed for the act may be the Chamber counterpart of a Senate bill. Use the vote's `billKey` for attribution. The [shared use case](../../src/modules/parliament/core/usecases.ts) uses the vote's own key when present and falls back to the link's bill key. It can be null. The previous MCP summary placed an arbitrary first bill next to a selected adoption vote.
- By default the result covers final adoption and rejection. `roles: ["all"]` includes other linked votes. A procedural vote does not establish adoption. A filter with no matching votes, a bill with no linked votes and a missing act mapping are different results. An empty role array uses the defaults. A missing mapping leaves voting history unknown.
- The [repository](../../src/modules/parliament/shell/repo/parliament-repo.ts) checks public votes and linked edges. Multiple paths can return the same vote. For several rows the summary reports rows and distinct vote keys within the returned selection. All rows remain available with their roles and confidence. Summing repeated tallies would double count votes.
- A null tally means unreported. Zero is a reported count. `includeBallots` adds recorded positions and positions with a mandate key. This gives no individual voting choices or proof of a unique person match.
- Year and chamber are unsupported as top-level arguments. Both MCP and the in-process agent reject such fields. The tool still accepts open-ended role labels.

## Public checks on 24 December 2026

The public `resolve_legal_filters` tool with `dim: "act"` returned a single ID for `Legea nr. 423/2023`, namely `145905`. Two anonymous MCP reads for act `145905` with all roles and ballot counts returned two bill records (`12760` and `senat:317-2012`) and two identical rows for [vote cdep:29892](https://transparenta.eu/parlament/voturi/camera/cdep%3A29892). Both rows identified bill `12760`. This is a single example. The cause and prevalence of duplication remain unverified. Before changing the API or joins, measure how often a vote key repeats and check whether the rows have different roles, confidence levels or bill keys. Distinct links may be meaningful.

The Chamber link and a [Senate vote page](https://transparenta.eu/parlament/voturi/senat/senat%3A0DE98266-8390-4FC7-8E55-CC15D19D0175) returned HTTP 200 with matching vote keys and canonical URLs. The client routes joint sittings through `camera`. The URLs cite Transparenta records. Availability of every original parliamentary source was not tested.

## Paired evaluation

Opus 5.6 xhigh reviewed three proposed cases. A fourth, independent case followed the duplicate found on the public endpoint. The [questions](../../scripts/mcp-eval/lineage.py) use invented act IDs and the [fixture](../../scripts/mcp-eval/lineage.ts) supplies sparse synthetic records to the real handler and use case. No production rows were sent to the models.

| Case      | Evidence required                                                                                          |
| --------- | ---------------------------------------------------------------------------------------------------------- |
| twin      | Senate bill `senat:73-2023`, 61 for and 14 against, vote `senat:812`. The Chamber result is 168 and 45.    |
| procedure | Retrieve `cdep:814` with its procedural role. No proof of final adoption. The number in favour is unknown. |
| missing   | No mapping. Neither a claim of no vote nor an invented citation is supported.                              |
| repeat    | Two rows for `cdep:815` represent one distinct vote with 70 in favour.                                     |

Record correct attribution, tally, scope, unsupported additions, direct vote URL and response language separately. The act URL is valid background. It does not earn credit for the vote page. A second call that expands roles after a successful filtered result adds work but is not an error retry.

### Results on 24 December 2026

Each version ran once per question, language and model on OpenCode. Cumulative input and peak are measured in tokens, including reported cache reads and writes. Peak is the median of per-session maxima. The citation denominator excludes the four missing mappings per version.

| Version  | Model               | Sessions | Direct vote citations | Calls | Error retries | Cumulative input |    Peak |
| -------- | ------------------- | -------: | --------------------: | ----: | ------------: | ---------------: | ------: |
| Original | DeepSeek V4.1 Flash |        8 |                   0/6 |    10 |             0 |           21,553 | 1,432.5 |
| Original | GLM 5.4 High        |        8 |                   0/6 |    10 |             0 |           18,090 | 1,248.5 |
| Original | Both                |       16 |                  0/12 |    20 |             0 |           39,643 | 1,298.0 |
| Revised  | DeepSeek V4.1 Flash |        8 |                   6/6 |     8 |             0 |           18,726 | 1,417.5 |
| Revised  | GLM 5.4 High        |        8 |                   6/6 |     8 |             0 |           15,926 | 1,197.5 |
| Revised  | Both                |       16 |                 12/12 |    16 |             0 |           34,652 | 1,273.0 |

All four Senate answers per version named the correct bill and reported the correct tally. All four procedural answers per version identified the vote and withheld a claim of final adoption. Previously all four started with the default scope and needed a second successful lookup. With the new field description all four requested all roles immediately. That cut cumulative input for the procedural question from 14,308 to 8,714 tokens. In one revised English response GLM wrote “none in favour reported”, which could be read as zero. Treat missing tallies as a separate review item.

The broader role selection has a cost. Three revised Senate trials requested all roles on the first call although final votes were sufficient. This fixture has no extra Senate records for that request. Measure a larger dossier with many procedural votes before drawing conclusions about typical context use. The tool definition grew from 856 to 969 bytes of compact UTF-8 JSON. That size is independent of model token counts.

All four answers per version counted the repeated vote once and reported 70 in favour. All four missing-mapping answers per version avoided inferring that Parliament never voted. Both versions answered in the question language throughout. The original handler supplied the act page only. The gain was direct citation coverage and fewer calls, with no observed gain on the four primary factual checks.

This was a small, fixed-order pilot with no repeated samples per cell. The three original cases ran first. Adding the duplicate case left the original tool list and 12 offline responses unchanged. On the revised handler, the returned items matched the original in 16 controls after excluding the new vote URLs. The earlier legislation benchmark retains its historical field descriptions and schema fingerprint separately.

Next, test `rank_parliament_vote_cohesion` by bill and by chamber/date range. Check partial combinations that might drop a filter, the vote cap, group selection and how the response distinguishes cohesion from support for a proposal.

## Reproduce

From the repository root with installed dependencies, run the offline controls.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval -p test_lineage.py
node_modules/.bin/vitest run tests/unit/parliament tests/unit/shared/kernel-mcp-input-schema.test.ts
```

For opt-in trials use the [OpenCode setup](mcp-execution.md) on macOS with existing logins. Run serially. Output contains generated answers and traces. Keep it outside Git. Archived sessions can remain in OpenCode.

```sh
out=$(mktemp -d)
for model in flash glm; do
  python3 -B scripts/mcp-eval/lineage.py "$model" twin procedure missing repeat > "$out/$model.jsonl"
done
```

The baseline uses the server at `89ecac23` with these evaluation scripts. For an isolated comparison run the same scripts in an archive of that revision with dependencies available. The model sees only the lineage tool and has a four-call budget. The pilot measures using a supplied ID. It does not test citation resolution, full-catalog discovery, actual data coverage or production latency.
