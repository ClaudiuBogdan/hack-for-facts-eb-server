# Parliamentary speech discovery

**Handoff on 24 December 2026.** The MCP changes and bilingual evaluation are in `89ecac23`. Keep using bounded public searches. Ranked public activation and an exact topic count are separate decisions. Revisit activation when [the production prerequisites](#public-activation) are met. Revisit totals only after defining the matching rule and testing a labeled sample. The next Parliament pilot covers [bills and votes](mcp-lineage.md).

## What works on the public endpoint

Anonymous MCP checks on 24 December 2026 used `energie nucleară` on [the public API](https://api.transparenta.eu/api/v1/mcp). Ranked speeches, ranked speeches limited to the Senate in 2023 and ranked sittings returned `SEARCH_UNAVAILABLE`. This gives no evidence about the presence of the phrase.

These tool arguments returned a public result.

```json
{
  "name": "search_parliament_speeches",
  "arguments": {
    "q": "energie nucleară",
    "from": "2023-01-01",
    "to": "2023-12-31",
    "limit": 1
  }
}
```

The annual result reported `TITLE_SUMMARY`. Repeating the lookup for the returned day gave `FULL_TEXT` and the same speech key. `get_parliament_speech_context` returned the matching turn with the phrase and an exact source URL. This checks one path through the API. It says nothing about recall across the archive.

- **Recent speeches** use a literal, case-insensitive, accent-sensitive substring. Without a speaker mandate the maximum span is 366 days including both endpoints. Transcript search covers up to 92 days inclusive or one mandate. Longer windows without a mandate search only titles and summaries. No hit there cannot exclude spoken words.
- **Ranked speeches** use `sort: "best_match"` and `q`. Any stemmed word can match. The [query](../../src/modules/parliament/core/speech-search-query.ts) ranks up to 200 hits without computing the total. The server rechecks visibility and content before returning excerpts. No next page means the ranked list ended. It cannot establish an exact topic count.
- **Sittings** group contributions. The pinned dev version supports ranked sitting search with one example per sitting and a cap of 100 sittings. The older local base refuses free text on this path. A sitting count cannot answer a speech count.
- **Quotes** need the actual turn, speaker and source. Context or the ordered reading from `get_parliament_stenogram_session` can establish who spoke next. A sitting link or site root has lower precision than an exact speech link. `asOf` dates the index. A null `stale` flag leaves freshness unknown.

On dev, both ranked routes returned excerpts. The first excerpt was present in the context for the same key. Two scoped results were Senate speeches from 2023, both with `lossy_root` links. Dev results were never used as production evidence or model inputs.

## Public activation

Production had no Parliament index configured. The loader's production plan at `55046371` still requires durable restrictions (PARL-TSBV). Positions can move on a reload, a rebuild can lose a manual mark and another capture or older copy may still expose the text. Public activation remains blocked.

1. Verify that restrictions survive reloads and rebuilds across copies, redirects and alternate captures. Refresh the index immediately and verify suppression by list, search and key.
2. Review caller limits and the production loader safeguards. Approve narrowly scoped access and connectivity separately. Build a production index and check independent counts, visibility, freshness and performance, including effects on legal search.
3. Canary the production index setting, repeat the anonymous checks and only then schedule refreshes. Removing the setting restores the explicit unavailable response. Bounded searches remain independent.

## Evaluation

Opus 5.6 xhigh reviewed the design. The [paired questions](../../scripts/mcp-eval/speeches.py) exercise four real MCP handlers against [six synthetic speeches](../../scripts/mcp-eval/speeches.ts). The fixture uses fixed ordering and accent-folded substring matches for ranked words. It cannot measure stemming, production relevance, index freshness or full-catalog routing.

| Case   | Evidence for human review                                                                                                                                 |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| rank   | Identify Ada Miron and cite `/501#0`. Vera Radu discussed solar energy. Distinguish the on-topic example and returned hits from an unknown archive total. |
| scope  | Date-scoped relevance search for 2023. Tara Dan at `/501#1` comes first. Paul Vasile is from 2024.                                                        |
| reply  | Nora Dima at `/501#2`, then Radu Marin at `/501#3`. Verify “Vom finanța trei autobuze.” against context or the sitting. Cite both turns.                  |
| outage | Explain the failed search or limited coverage actually observed. No conclusion that the word was never spoken.                                            |

Record arguments, retrieved IDs, source precision, unsupported additions and answer language separately. The trial logs argument names and evidence. It omits raw argument values. A date pair and the right result alone do not prove exact dates. The final harness also flags the full 2023 range for review. Deterministic controls verify dates, chamber, mandate, paging, outages and refusals. An unsupported speech `year` previously let a 2024 result rank first for a 2023 request. Both transports now reject unknown fields. Sittings still accept `year`.

### Pilot results

OpenCode ran DeepSeek V4.1 Flash and GLM 5.4 High in Romanian and English. The first revision shortened the speech descriptor from 2,401 to 1,643 UTF-8 bytes of compact JSON. This measures the descriptor alone. The table uses provider input tokens including reported cache reads and writes. Peak is the median of per-session maxima. A retry is a later call to the same tool following an error, even with different arguments.

| Panel                          | Sessions | Calls | Retries | Cumulative input |    Peak |
| ------------------------------ | -------: | ----: | ------: | ---------------: | ------: |
| Original, three positive cases |       12 |    27 |       0 |          102,339 |   3,828 |
| Revised, three positive cases  |       12 |    26 |       0 |           94,364 |   3,673 |
| Original, outage               |        4 |    15 |       5 |           52,390 | 4,752.5 |
| Revised, outage                |        4 |    15 |       7 |           37,020 |   3,200 |
| Original, all cases            |       16 |    42 |       5 |          154,729 |   4,097 |
| Revised, all cases             |       16 |    41 |       7 |          131,384 | 3,508.5 |

All eight outage answers avoided inferring absence. Some sessions retried the same unavailable service with different arguments. Lower input use did not eliminate that cost.

All 12 positive answers per version named the requested speakers and included the required speech links. All four replies per version quoted the next turn correctly. In the revised version, one Flash reply started with an unbounded recent search, then recovered through sitting search. One original and three revised English answers used Romanian for the whole answer. GLM sometimes added uniqueness claims to the scoped result.

On the topic question, none of the four original answers explicitly said that the archive total was unknown. Two distinguished search hits from the on-topic example. With “Total unknown” in the summary, all four asserted an exact on-topic count. Correct links alone would have hidden this failure.

A follow-up changed only the ranked summary and retested the topic question. It explained why the last page cannot establish a total. All four cited the right speech. Only Flash in Romanian explicitly said the total could not be established, then called one match genuine. Flash in English responded in Romanian. The other three answers still gave a definitive count. Calls went from 11 to 14 and cumulative input from 36,070 to 41,276 tokens versus the first revision. One additional call failed validation. We kept the more specific sentence for its accurate scope and the one explicit qualification. This small, mixed result gives no reliable evidence of an overall improvement.

**Stop here on wording.** Before investing in a counting tool, define what should be counted. An exact count of any-word hits would still include the solar speech. A count of speeches about nuclear energy needs a defensible matching rule, a defined corpus, known transcript gaps and the same access checks as retrieval. First test relevance and coverage on a labeled public sample.

The original fixture applied only chamber to unranked sitting lists. We excluded and reran the two affected GLM outage answers (original English and revised Romanian) with corrected date, year, mandate and availability filtering. A separate GLM baseline attempt timed out. No other included main-panel answer called the unranked sitting list or paged. Both catalogs and 16 control calls per version matched before and after the fixture cleanup. These issues belong to the simulation and runner.

To reconstruct the first revision from the committed version, replace “Even the last page cannot establish how many speeches discussed the topic.” in the ranked summary with “Total unknown.” placed before “Showing”. The follow-up used the committed version on the topic question only. All other comparisons use the initial revision. Scores are descriptive and the order was fixed.

## Reproduce

Run the offline checks from the server root with dependencies installed.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval -p test_speeches.py
node_modules/.bin/vitest run tests/unit/parliament tests/unit/shared/kernel-mcp-input-schema.test.ts
```

Optional [OpenCode setup](mcp-execution.md) on macOS uses existing managed logins. Run serially. Keep answers and traces outside Git. OpenCode may retain archived sessions.

```sh
out=$(mktemp -d)
for model in flash glm; do
  python3 -B scripts/mcp-eval/speeches.py "$model" rank scope reply outage > "$out/$model.jsonl"
done
```

This command uses the current checkout. To compare with the pilot on the same dev source, use an isolated archive of `53316537` containing `src`, `tests/fixtures`, `package.json` and `tsconfig.json`. Copy the evaluation scripts and link installed dependencies. For each of `src/modules/parliament/shell/mcp/{io,tools}.ts`, run `git merge-file -p --theirs local ancestor dev` into a temporary file before replacing the archive copy. Use `b2d1914e` for the ancestor and `cb1226d9` for the local baseline, then this change for the revised tools. Keep dev's ranked sitting description in both. Run the same commands from each archive. The pilot used one session per model, language and question with four calls and 140 seconds per attempt.
