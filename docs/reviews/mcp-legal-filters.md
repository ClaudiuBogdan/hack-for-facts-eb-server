# Legislation filters and grouping

Keep the current field descriptions and correct the Gazette count summary. The alternative descriptions produced two more supported answers across 12 matched questions, but all eight requests involving nested legal filters still missed at least once. The original wording also produced 3/12 supported answers on repeat. A scope mismatch can be a valid request.

## What we tested

Three [fictional tasks](../../scripts/mcp-eval/legislation_filters.py) test ranked parliamentary laws, overlapping subject counts and orders by act year. The 17 definitions use the same public wording snapshot as the legislation screen. The alternative changes only four field descriptions. Search and count show unrelated examples of nested filters. The Gazette fields distinguish the issue year from the row year. Both runs use the same bilingual questions, evidence and four-call budget.

- The search contains a decoy from another issuer if the issuer filter is absent. Credit requires three matching, ranked laws and the search link. The records do not establish exhaustive coverage.
- The three domain counts add to 29. Only an independent grouping can establish 23 laws. Both results share an analytics URL. One citation suffices, one result does not.
- The [Gazette query](../../src/modules/legal/mo/repo.ts) selects publication records by issue year. When grouped by year, 31 of the 36 synthetic records have the same act year as publication, four are earlier and one is undated. Other groupings repeat the requested issue year. The denominator counts publications. March coverage is incomplete. This operation supplies no citation URL.

We stopped an initial run after three recorded sessions. The fixture accepted English translations for Gazette lookups. The [issuer resolver](../../src/modules/legal/mo/repo.ts) matches text against a Romanian slug. The restarted test uses the same proper name in both languages and a Romanian slug. The order fixture also corrects the older `5c` replay. Keep previous scores with their original revision.

## Measurements on 24 December 2026

GLM 5.4 High and DeepSeek V4.1 Flash each answered in Romanian and English. Opus contributed fresh questions. Codex reviewed answers shuffled within each run. The review cards hide model and automatic verdict. The two wordings ran serially, so the reviewer knew which run was active.

| Wording     | Evidence | Supported | GLM | Flash |  RO |  EN | Calls | Misses | Retries |     Peak | Cumulative |
| ----------- | -------: | --------: | --: | ----: | --: | --: | ----: | -----: | ------: | -------: | ---------: |
| Observed    |     3/12 |      1/12 | 0/6 |   1/6 | 1/6 | 0/6 |    46 |     34 |      23 | 10,441.5 |     30,079 |
| Alternative |     4/12 |      3/12 | 2/6 |   1/6 | 2/6 | 1/6 |    45 |     31 |      22 |   10,273 |     29,745 |

Peak and cumulative input are median host-reported tokens, including cache reads and writes. The alternative includes a GLM Romanian timeout after two calls and one five-call attempt that failed the four-call budget. The small differences in usage are inconclusive.

Of eight sessions per run requiring URLs, only one reached all evidence and gave a supported answer, the alternative overlap case. It cited the correct analytics page. The Gazette trials had no URL to check. Three sessions per run retrieved the required year split. One then interpreted a coverage gap as zero records. In each run another treated a null act-type column in a year grouping as evidence that the order filter was unconfirmed.

Both wording runs included checks for unknown filter fields, unsupported operators, invalid group names and malformed containers. Neither run triggered these four checks. In a diagnostic repeat with the original wording, 7/8 search and count sessions used at least one combination of fields outside the fixture. The remaining session correctly excluded a different issuer from a broader result. Across the 12 sessions, 4 reached evidence and 3 gave supported answers. One timed out and one exceeded budget. The [classifier](../../scripts/mcp-eval/legislation_records.py) distinguishes missing, additional and different sets of fields before comparing values. It reports the first distinction per unmatched call and counts each label once per session. A shape check covers selected mistakes, not the entire schema. One session can have several labels.

## Gazette count decision

The [handler](../../src/modules/legal/mo/mcp.ts) used the first available value from issuer, act type and year as the leading group label. With one issuer and year grouping it could label a count of 31 with the issuer even though the issuer had 36 publications. The new summary identifies the issue year, total and grouping. It mentions the act type filter only when the list restricts the result. The ordered rows and coverage stay intact. No additional read or input is needed.

Two further comparisons supplied the issuer key in the question. Each shuffled both responses together for review. We checked all four group configurations against the real handler with in-memory records. In each trial only one response field differed. The first repeated the applied act type in `query`. The second replaced the summary. Both used the same two archive caveats and publication resolution counts as the handler given those records. The question requires the year breakdown, the scope of the count and an archive limitation. An answer that disclaims the applied order filter fails the scope check.

| Response                 | Evidence | Supported | Calls | Retries |     Peak | Cumulative |
| ------------------------ | -------: | --------: | ----: | ------: | -------: | ---------: |
| Original in first trial  |      4/4 |       2/4 |    14 |       1 | 10,551.5 |   29,878.5 |
| Echo act type            |      3/4 |       1/4 |     9 |       2 |    9,994 |     19,332 |
| Original in second trial |      3/4 |       0/4 |    14 |       4 | 10,285.5 |   29,664.5 |
| Corrected summary        |      4/4 |       3/4 |    10 |       1 | 10,063.5 |     19,393 |

The original in the second trial includes one GLM Romanian timeout after retrieval. Both Flash answers and the GLM English answer passed with the correction. GLM Romanian mistook publication resolution for year resolution. The baseline varied across trials. Keep the summary for its factual correction. These samples cannot establish a stable effect size.

Before changing services, test whether real requests use the legal instrument (`actType`) or the document label (`category`). The [filter specification](../../src/modules/legal/shell/filters/legal-acts.spec.ts) distinguishes them. The diagnostic labels do not establish which one the models used. Check resolution terminology separately. Synthetic misses say nothing about live completeness or search quality.

## Reproduce

From the repository root, run `python3 -B -m unittest discover -s scripts/mcp-eval`. Follow the [OpenCode setup](mcp-execution.md). Use one private metrics directory outside Git. Only `--run` spends provider usage. Leave stderr and stdin attached for shuffled answer review. A failed answer can produce exit 1 even when all sessions completed.

```sh
out=$(mktemp -d)
for arm in observed variant
do
  flag=""
  if [ "$arm" = variant ]; then flag=--variant; fi
  python3 -B scripts/mcp-eval/legislation.py --suite filters $flag --plan
  python3 -B scripts/mcp-eval/legislation.py --suite filters $flag --run > "$out/$arm.jsonl"
  python3 -B scripts/mcp-eval/legislation.py --suite filters $flag --report "$out/$arm.jsonl"
done
python3 -B scripts/mcp-eval/legislation.py --suite order-scope --run > "$out/echo.jsonl"
python3 -B scripts/mcp-eval/legislation.py --suite order-scope --report "$out/echo.jsonl"
python3 -B scripts/mcp-eval/legislation.py --suite order-scope --variant --run > "$out/summary.jsonl"
python3 -B scripts/mcp-eval/legislation.py --suite order-scope --variant --report "$out/summary.jsonl"
```

Each run is tied to its evaluator fingerprint. The first two runs used a single `filter` label for remaining scope mismatches. The repeat split that label by field set and value. The final diagnostics also treat an equal pair of year bounds like the corresponding exact year, as replay already did. The final scheduling refactor preserved the questions, results, model order and catalogs. Keep each report with the revision that produced it.

Opus 5.6 xhigh reviewed the design. Before the comparison we required a drop of at least three sessions and at least half the baseline in demonstrable filter or grouping errors, with no more calls or answer faults. A generic replay miss does not establish a model error. A missing fixture path cannot justify changing the API.
