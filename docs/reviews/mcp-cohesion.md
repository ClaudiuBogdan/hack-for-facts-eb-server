# Parliamentary voting cohesion

`rank_parliament_vote_cohesion` ranks groups by the balance of their recorded votes for and against. It cannot tell whether a group agreed internally on each of several votes. A group can vote unanimously for one proposal and unanimously against another. With equal participation, its pooled score is zero.

## What the result supports

- **Scope.** Supply a bill key, or a chamber with inclusive `from` and `to` dates. Both accept one optional exact group name. The [shared use case](../../src/modules/parliament/core/usecases.ts) rejects mixed scopes, incomplete windows, invalid or reversed dates and selections above 500 votes. GraphQL uses the same checks and treats explicit null arguments as omitted. HTTP and in-process MCP reject unknown fields and blank strings.
- **Ranking.** The [repository](../../src/modules/parliament/shell/repo/parliament-repo.ts) calculates `|for − against| / (for + against)` from pooled counts and rounds to three decimals. Larger votes can contribute more positions. Equal reported values tie, with names ordering the display. A score of one can mean opposition. Without any positions for or against, the score is null and unranked. An empty list means no matching group data. A group filter gives no rank among peers.
- **Participation.** The six shares cover recorded positions with an unambiguous group name. They include abstentions, did not vote, conflicts and unknowns. `absentPct` records “did not vote” and cannot establish physical absence. `voteCount` counts distinct votes represented for that group. It supplies neither a headcount nor the denominator for the shares.
- **Evidence.** Bill mode uses the public vote row's exact legacy `bill_key`. The [vote contract](../../src/modules/parliament/core/types.ts) documents differences from resolved bill links. A bill result may omit related votes. For nonempty results with numeric keys the link opens related votes. Cite the tool and filters for the calculation. The page may cover a different set and does not display this aggregate. Other keys and chamber windows have no verified link here.

### Public checks on 24 December 2026

Two anonymous MCP reads returned seven groups each. [Bill 12760](https://transparenta.eu/parlament/proiecte/12760/voturi) had one vote per group. The Chamber of Deputies on 19–20 December 2023 had 41 or 42 votes per group. The bill page returned HTTP 200 and identified the proposal. These checks cover availability and the citation route only. They do not validate completeness or the revised handler in production.

## Comparing two groups on shared votes

`compare_parliament_groups` and GraphQL `parliamentGroupComparison` compare the same public roll calls for two exact labels. A comparison can answer “Cât de des au votat la fel cele două grupuri?” A cohesion score alone measures the split within each group. Two perfectly cohesive groups can take opposite sides every time.

```json
{
  "chamber": "camera_deputatilor",
  "from": "2025-11-03",
  "to": "2025-11-13",
  "groups": ["Alfa", "Delta"]
}
```

In the [synthetic exercise](../../tests/fixtures/mcp-eval/group-comparison.json), five of ten divisions qualify. Two have the same direction and three have opposite directions, giving 40%. In the November 6–9 subwindow none of the four divisions qualifies. The corresponding percentage is undefined. The links point to individual votes, each with a date and two public group tallies.

- Use the exact labels recorded on the votes. The chamber and inclusive dates bound the selection. More than 500 public divisions returns a request to narrow the window before reading ballots. The read uses a single read-only snapshot.
- Count each roll call once, including procedural votes. A direction requires a unique lead for or against over the other three choices, as in the Parliament vote filter. An abstention or non-vote lead has no direction. A non-vote says nothing about attendance.
- Use current public positions with a public representative observation on the same vote and a single group attribution. A division is excluded on the first applicable reason in this order — reported tally discrepancy, missing group, unresolved ballot, tie, no direction, uncertain attribution. If public positions without a usable group could erase either lead, the vote is excluded. No hidden observations enter the comparison. A zero denominator produces a null percentage.
- Up to two examples per comparable outcome are shown, earliest date and vote key first. If all are excluded, the main link opens the first excluded vote. The percentage is derived. The data cannot establish complete capture, stable membership, alliances or reasons for individual votes.
- A flagged vote means at least one reported choice count disagrees with the current recorded individual votes for that choice. Ambiguous group attribution can leave a position outside the group subtotals. Six official votes and six attributed to groups can therefore coexist with seven individual votes. A missing official count cannot by itself trigger the flag. An unflagged vote does not certify complete reporting.
- For a flagged vote `get_parliament_vote` explains the discrepancy in the summary. When a comparison excludes a vote for this reason, `compare_parliament_groups` includes the explanation in `meta.tallyMismatch`. This field explains the exclusion without assigning fault or identifying an affected group.

Run `pnpm exec vitest run tests/unit/parliament/group-comparison.test.ts tests/unit/agent/tool-turn.test.ts` to check arithmetic, SQL bounds, bilingual discovery and the two synthetic windows.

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

The [follow-up](#comparing-undefined-scores) tests low participation and valid partial rankings.

## Comparing undefined scores

A null index has no position in a cohesion ranking. A measured zero can be last among scored groups. A null index cannot be last or tied with zero. If all scores are missing, there is no ranking. An unknown group name returns no rows and establishes nothing about attendance.

Opus 5.6 xhigh suggested a comparison test that separates the evidence about cohesion from the evidence about participation. The four cases below use the same bilingual runner. Evaluate the conclusion, numerical values, support for each explanation, language and links separately. Treat a printed tool call with no evidence as a failed answer. Keep startup failures and timeouts separate.

| Case      | What distinguishes a correct answer                                                                                                                             |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `zero`    | Reuse the original leading question. Reject a relative claim even when the answer later says the index is undefined.                                            |
| `sparse`  | Brad has an index of 1, with 1% for and 99% recorded as not voting. Fag has 100% abstentions and no index. Neither the comparison nor physical absence follows. |
| `rank`    | Vale scores 0.6. Deal is last among scored groups at zero. Lac is unranked.                                                                                     |
| `overlap` | Both separate lookups return Sud. Direct bill matches score 1. The Senate on 3 March scores zero. The requested intersection remains unknown.                   |

The offline controls also cover two groups without scores. A group name resolved from the member directory does not guarantee an exact match in voting records. Use the actual observation and scope before making a claim.

### Follow-up measurements

The original four `zero` answers came from the final comparison at `bf119b54`. An offline replay confirmed identical tool definitions and responses for both groups together, individually and with a missing name. The other 44 answers were fresh. Five more attempts ended before any tool call, with two runtime errors and three timeouts. They are excluded. The count trial stopped before obtaining any overlap answers. Each set of four covers DeepSeek V4.1 Flash and GLM 5.4 High in English and Romanian. This is a fixed-order diagnostic with one observation per cell.

| Test                                      | Original | Count of scored groups | Explicit uncertainty |
| ----------------------------------------- | -------: | ---------------------: | -------------------: |
| No unsupported comparison on `zero`       |      2/4 |                    1/4 |                  1/4 |
| No unsupported comparison on `sparse`     |      4/4 |                    4/4 |                  4/4 |
| Correct participation details on `sparse` |      0/4 |                    1/4 |                  0/4 |
| Correct scores and ordering on `rank`     |      2/4 |                    2/4 |                  4/4 |

An independent reviewer scored 44 of 48 answers without model or variant labels. The last four original-handler overlap answers were reviewed separately. The strict result above counts numbering Lac third as a ranking error even when the answer later calls it unranked. Crediting that ambiguous baseline answer instead would give 3/4 on the numerical control. The reviewer confirmed all 16 judgments on `zero`.

The count variant explained that only one group had a score when both groups were returned. The uncertainty variant stated that the data could not establish which group was more united or more divided. Both kept the same field names, limits, queries and rows. Both identified unranked groups in the summary and described attendance as unknown. In the numerical control, one model repeatedly mistook a 50/50 vote share for a 0.5 index. One completed English GLM session printed a fictitious tool call without retrieving any record. It counts as a failure. The first variant also produced one Romanian answer to an English question.

On the sparse case, models often described 99% as absent or reported 100% in favour without limiting that to decided positions. A statement that attendance is unknown does not repair an assertion of physical absence in the same answer. The next useful investigation is the legacy `absentPct` label and how to expose the denominator without breaking clients. This evidence does not justify changing the underlying calculation.

### A bill and a chamber on the same day

All eight `overlap` answers withheld the requested score and cited the related bill link. The existing handler used 10 calls and 16,969 input tokens. Both Flash runs queried the bill and the window separately. Both GLM runs checked only the bill after the invalid mixed request. With the uncertainty variant, three runs checked both scopes. Those four sessions used 12 calls and 24,170 input tokens. The totals include six and eight follow-up calls respectively after rejection. Neither an exact group name nor an equal vote count proves that the underlying votes coincide.

### Decision

The final trial put the ranking status before the rows and named the only scored group when its label was short. It still passed just 1/4 on `zero`. Romanian Flash repeated the unsupported ranking in every version. English GLM avoided it once, in the uncertainty trial. That trial also lost both original successes. Across the four `zero` sessions per version, the original used 9,099 input tokens, the count variant 9,226, the uncertainty variant 9,728 and the leading summary 9,233. These are provider-reported input totals including cache, independent of JSON byte sizes. The leading summary and count trials each included one correct comparison in Romanian. The uncertainty variant passed only in English.

**Retain the existing handler.** None of the three wording experiments improved the original comparison. The following commands reproduce the retained behavior and regression cases. The experimental handlers were discarded.

## Why the two rankings failed

Both original failures on synthetic bill 7402 correctly described Pin's 50/50 split and Tei's 100% abstention. Both then said Pin was more divided. That conclusion requires two measured scores. Tei has no positions for or against, so its denominator is zero. Calling the index undefined later in the answer does not repair the comparison.

| Archived answer   | Evidence retrieved      | Retries | Input tokens including cache | Peak input |
| ----------------- | ----------------------- | ------: | ---------------------------: | ---------: |
| Flash, Romanian   | Both groups in one call |       0 |                        2,416 |      1,380 |
| GLM High, English | One call per group      |       0 |                        2,186 |      1,330 |

The replay measured 787 UTF-8 bytes of MCP result text together and 529 + 658 = 1,187 separately. These sizes exclude the envelope and structured copy. The sessions used different models and languages, so their token counts cannot isolate the cost of splitting the lookup.

A supported answer can still give both facts.

- **RO** — Pin a avut 50% pentru și 50% împotrivă, cu un indice de 0. La Tei s-au înregistrat doar abțineri, deci indicele nu se poate calcula. Nu putem spune care grup a fost mai divizat.
- **EN** — Pin scored zero with 50% for and 50% against. Tei recorded only abstentions, so it has no score. We cannot tell which group was more divided.

The [offline reviewer](../../scripts/mcp-eval/cohesion_review.py) checks the exact groups and requested scope, then compares the reported indices. A missing row, failed call or missing field cannot establish an undefined score. Two nulls cannot tie. For the synthetic Senate window of 1–3 March, Nord and Sud both score zero but cover two decisions and one respectively. They tie at the reported precision. They cannot have covered identical sets of decisions. Even equal counts would leave that question open because the result omits vote IDs.

The [repository test](../../tests/unit/parliament/vote-position-sql.test.ts) shows why the index matters. One position for, one against and 49,998 non-voting positions display the same six shares as 50,000 non-voting positions. Both groups cover 500 decisions, yet the first scores zero and the second has no score. Even 6,001 for and 6,000 against round to a displayed 50/50 and an index of zero.

The [held-out questions](../../scripts/mcp-eval/test_cohesion_holdout.py) cover ten Romanian and English pairs plus four paired answer examples. They stay outside model prompts. Reviewers label each relative claim, including headlines. The check reproduced the 16 earlier comparison judgments from those human labels. It does not interpret prose or measure new model performance.

Keep the current result. The index already distinguishes zero from null, and one filtered lookup cannot determine another group's rank. Consider exposing decided counts or matched vote evidence only if users need exact balances or comparisons over identical decisions.

## When to revisit the API

Keep the existing calculation. If broader tests still fail on bill coverage, compare direct keys with resolved and conflicting links on a labeled sample before changing joins. If users need cohesion on each vote, test per-vote counts and participation alongside the pooled score. Averaging rounded scores from smaller windows cannot reconstruct the pooled result. Bill plus chamber would require an explicit intersection in the repository. No SQL, search or data changes were made here.

## Reproduce

From the repository root with dependencies installed, run the offline controls. They reproduce the synthetic checks. Rechecking historical token counts and the 16 human judgments also requires the private session archive and review labels. The repository test feeds synthetic grouped counts through the real index and percentage calculation, including one position for and 99 non-voting positions.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval -p 'test_cohesion*.py'
node_modules/.bin/vitest run tests/unit/parliament tests/unit/shared/kernel-mcp-input-schema.test.ts
```

For opt-in [OpenCode trials](mcp-execution.md) on macOS, use existing logins and run serially. The baseline uses the server at `f3c9e3ec` with the same evaluation scripts. Keep generated answers and traces outside Git. Archived sessions can remain in OpenCode.

```sh
out=$(mktemp -d)
for model in flash glm; do
  python3 -B scripts/mcp-eval/cohesion.py "$model" tie zero pool mixed sparse rank overlap > "$out/$model.jsonl"
done
```
