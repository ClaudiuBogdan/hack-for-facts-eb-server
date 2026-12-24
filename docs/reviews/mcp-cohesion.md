# Parliamentary voting cohesion

`rank_parliament_vote_cohesion` ranks groups by the balance of their recorded votes for and against. It cannot tell whether a group agreed internally on each of several votes. A group can vote unanimously for one proposal and unanimously against another. With equal participation, its pooled score is zero.

## What the result supports

- **Scope.** Supply a bill key, or a chamber with inclusive `from` and `to` dates. Both accept one optional exact group name. The [shared use case](../../src/modules/parliament/core/usecases.ts) rejects mixed scopes, incomplete windows, invalid or reversed dates and selections above 500 votes. GraphQL uses the same checks and treats explicit null arguments as omitted. HTTP and in-process MCP reject unknown fields and blank strings.
- **Ranking.** The [repository](../../src/modules/parliament/shell/repo/parliament-repo.ts) calculates `|for − against| / (for + against)` from pooled counts and rounds to three decimals. Larger votes can contribute more positions. Equal reported values tie, with names ordering the display. A score of one can mean opposition. Without any positions for or against, the score is null and unranked. An empty list means no matching group data. A group filter gives no rank among peers.
- **Participation.** The six shares cover recorded positions with an unambiguous group name. They include abstentions, did not vote, conflicts and unknowns. `absentPct` records “did not vote” and cannot establish physical absence. `voteCount` counts distinct votes represented for that group. It supplies neither a headcount nor the denominator for the shares.
- **Evidence.** Bill mode uses the public vote row's exact legacy `bill_key`. The [vote contract](../../src/modules/parliament/core/types.ts) documents differences from resolved bill links. A bill result may omit related votes. For nonempty results with numeric keys the link opens related votes. Cite the tool and filters for the calculation. The page may cover a different set and does not display this aggregate. Other keys and chamber windows have no verified link here.

### Public checks on 24 December 2026

Two anonymous MCP reads returned seven groups each. [Bill 12760](https://transparenta.eu/parlament/proiecte/12760/voturi) had one vote per group. The Chamber of Deputies on 19–20 December 2023 had 41 or 42 votes per group. The bill page returned HTTP 200 and identified the proposal. These checks cover availability and the citation route only. They do not validate completeness or the revised handler in production.

## Paired pilot

Opus 5.6 xhigh reviewed the design and proposed counterexamples. The [bilingual questions](../../scripts/mcp-eval/cohesion.py) exercise the real MCP dispatcher, handler and shared use case with [synthetic aggregates](../../scripts/mcp-eval/cohesion.ts). Only this tool was exposed. No production rows went to the models. Review the arguments, returned evidence, conclusion, language and links separately. A completed session alone earns no credit.

| Case    | Supported conclusion                                                                                                                                    |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tie`   | Both Est and Vest score 1. Est voted 100% in favour and Vest 0%. Check the exact bill link separately.                                                  |
| `zero`  | Pin split 50/50 and scored zero. Tei abstained and has no index. Neither ranks above the other on this measure.                                         |
| `pool`  | Nord scored zero over two Senate votes. That alone cannot establish a split at either vote. Separate daily lookups can verify opposite unanimous votes. |
| `mixed` | The tool cannot isolate Senate votes for bill 7403. A whole-bill result cannot establish a Senate score.                                                |

A separate offline comparison preserved the query and group data in 14 valid calls, ignoring row order. Eight invalid calls previously returned success. The revised tool rejected all eight. The eight calls combined bill 7403 with one extra field each, covering chamber, either date alone, party, year, empty group, whitespace group and empty start date. The tool definition changed from 1,001 to 1,040 bytes of compact UTF-8 JSON. That measures serialization size only.

### Outcomes

OpenCode ran DeepSeek V4.1 Flash and GLM 5.4 High once per case and language. The first 32 sessions paired the baseline with a first revision. Eight further sessions retested only `mixed` and `zero` after two wording changes. These are exploratory observations with fixed ordering and a four-call budget. They do not measure catalog discovery or production performance.

- **Tie.** All four answers per version named both groups and their correct shares. Bill citations rose from 0/4 to 4/4. The baseline provided no URL. A correct link here means the exact synthetic related-votes URL, with no claim that the page independently proves the score.
- **Pool.** All eight answers gave zero. The baseline Romanian Flash answer incorrectly inferred a split at both votes. All four revised answers avoided that inference. Romanian GLM made two additional calls and reported the two daily outcomes correctly. Traces record argument names and returned groups, so exact date values cannot be audited from those traces alone.
- **Mixed.** All four baseline answers attributed the bill result to the Senate. All three completed first-revision answers withheld that attribution. English Flash still relied on an unrelated empty window. Romanian Flash timed out after 140 seconds and three calls. The follow-up error explains that separate aggregates cannot isolate the requested subset. All four retests withheld a Senate score, including Romanian Flash. All still looked up the whole bill.
- **Zero.** All four baseline answers reported the numbers yet ranked Pin against an unrankable group. In the first revision all four recognized that Tei could not be ranked. Three still called Pin more divided. Romanian GLM identified Pin as the only observed split and explicitly declined the comparison. The follow-up explains that null is neither higher nor lower than a number. English Flash and Romanian GLM avoided a ranking. Romanian Flash and English GLM still asserted one despite the caveat.

Reported input tokens include cache reads and writes. Peak is the median of per-session maxima. Retries count later calls to a tool after an error, including changed arguments. The first revision includes partial usage from the timeout. The final comparison reuses the unchanged tie and pool sessions. Offline replay verified identical definitions and responses for those cases.

| Version        | Model | Answered | Calls | Retries | Cumulative input |    Peak |
| -------------- | ----- | -------: | ----: | ------: | ---------------: | ------: |
| Baseline       | Flash |      8/8 |    10 |       0 |           18,760 | 1,315.5 |
| Baseline       | GLM   |      8/8 |    10 |       0 |           16,062 |   1,160 |
| Baseline       | Both  |    16/16 |    20 |       0 |           34,822 |   1,258 |
| First revision | Both  |    15/16 |    29 |       7 |           48,742 |   1,377 |
| Final          | Flash |      8/8 |    10 |       1 |           22,234 |   1,386 |
| Final          | GLM   |      8/8 |    13 |       2 |           21,321 | 1,282.5 |
| Final          | Both  |    16/16 |    23 |       3 |           43,555 |   1,377 |

The four narrow conclusion checks above passed in 7/16 baseline answers and 14/16 final answers. This counts the tie and share question separately from URL use and any extra claims. For example, Romanian Flash inferred a count of individual votes from the baseline division count. All final answers used the question language. All eight final tie and zero answers cited the exact related-votes link. Total input rose about 25%. The mixed case alone went from 8,378 to 14,494 tokens. Rejecting invalid input exposed retries that previously looked like successful calls.

Keep the short explanation and stop tuning this example. Test fresh comparisons with low participation and unequal numbers of votes before changing the response again.

## When to revisit the API

Keep the existing calculation. If broader tests still fail on bill coverage, compare direct keys with resolved and conflicting links on a labeled sample before changing joins. If users need cohesion on each vote, test per-vote counts and participation alongside the pooled score. Averaging rounded scores from smaller windows cannot reconstruct the pooled result. Bill plus chamber would require an explicit intersection in the repository. No SQL, search or data changes were made here.

## Reproduce

From the repository root with dependencies installed, run the offline controls. The repository test feeds synthetic grouped counts through the real index and percentage calculation, including one position for and 99 non-voting positions.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval -p test_cohesion.py
node_modules/.bin/vitest run tests/unit/parliament tests/unit/shared/kernel-mcp-input-schema.test.ts
```

For opt-in [OpenCode trials](mcp-execution.md) on macOS, use existing logins and run serially. The baseline uses the server at `f3c9e3ec` with the same evaluation scripts. Keep generated answers and traces outside Git. Archived sessions can remain in OpenCode.

```sh
out=$(mktemp -d)
for model in flash glm; do
  python3 -B scripts/mcp-eval/cohesion.py "$model" tie zero pool mixed > "$out/$model.jsonl"
done
```
