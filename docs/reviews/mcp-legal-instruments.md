# Official instrument or AI category?

We changed one [count tool field description](../../src/modules/legal/shell/mcp/io.ts). It now explains what each filter means and how they combine. The same arguments, handler and access checks apply.

> actType.in selects official legal instruments. category.in selects AI document labels. Both filters together give their intersection.

Across 20 paired cases, supported answers rose from 3 to 15. The first count was sufficient in 6 cases with the original wording and 16 with the revision. Retrieval with an exact citation rose from 6 to 18. Calls fell from 57 to 33 and retries from 14 to zero. This is a small synthetic comparison. It gives no estimate of production accuracy.

## Results on 24 December 2026

DeepSeek V4.1 Flash and GLM 5.4 High each answered the same questions in Romanian and English through OpenCode.

| Questions | Model | Help     | First | Retrieved and cited | Supported | Calls | Retries |     Peak | Cumulative |
| --------- | ----- | -------- | ----: | ------------------: | --------: | ----: | ------: | -------: | ---------: |
| Laws      | Flash | Original |   1/6 |                 1/6 |       0/6 |    16 |       6 |   10,500 |   40,037.5 |
| Laws      | Flash | Revised  |   5/6 |                 5/6 |       5/6 |     6 |       0 |  9,859.5 |     19,342 |
| Laws      | GLM   | Original |   3/6 |                 3/6 |       1/6 |    18 |       2 | 10,096.5 |   28,781.5 |
| Laws      | GLM   | Revised  |   4/6 |                 6/6 |       6/6 |    13 |       0 |    9,872 |     19,029 |
| Decrees   | Flash | Original |   1/4 |                 1/4 |       1/4 |    10 |       3 |   10,342 |     24,975 |
| Decrees   | Flash | Revised  |   3/4 |                 3/4 |       2/4 |     6 |       0 |  9,961.5 |     19,443 |
| Decrees   | GLM   | Original |   1/4 |                 1/4 |       1/4 |    13 |       3 | 10,404.5 |     29,177 |
| Decrees   | GLM   | Revised  |   4/4 |                 4/4 |       2/4 |     8 |       0 |    9,760 |   18,918.5 |

## Reading the results

“First” counts a suitable field combination on the first permitted count. “Retrieved” includes later calls. Every suitable first selection in this sample also retrieved the right evidence on that call. Every session with the required evidence cited its exact URL. “Supported” adds review of the answer itself. A link alone cannot establish what filters ran.

Calls include unsuccessful and over-budget attempts. A retry is a call to a tool after an earlier miss on that tool. Peak and cumulative are median input tokens per session as reported by OpenCode, including cache reads and writes. Cumulative sums input across model steps. It can count the same context more than once.

## What changed on laws

With the original wording, three of four official-law questions first selected the AI category. That can return a plausible, cited number for the wrong population. On combined questions, none of four sessions obtained the intersection. Two Flash sessions across the law tasks never reached a permitted count. We cannot infer a field preference from those two.

With the revised wording, the first count was sufficient in 9/12 sessions, up from 4/12. Two remaining first counts were useful intermediate steps. GLM first established the total number of laws, then obtained the intersection in both languages. Flash still reported 14 AI labels as the official law count in Romanian.

Supported law answers rose from 0/6 to 6/6 in English and 1/6 to 5/6 in Romanian. The strict score includes attribution. Two original GLM answers correctly counted 14 but cautioned that the category's AI origin was unconfirmed. That caution was reasonable given the original help. Crediting both would raise the original score to 3/12. One original Flash answer found the total but mistranslated orders as ordinances.

## Did it transfer to decrees?

The first count was sufficient in 7/8 sessions, up from 2/8. The wording met the selection threshold in both sets and the other measures held or improved. Supported decree answers rose from 1/4 to 3/4 in English and stayed at 1/4 in Romanian.

With the original wording GLM explicitly reversed the two fields in Romanian. With the revision, all four GLM counts were correct. We rejected both Romanian answers under strict review because they described unmatched follow-up requests as an empty search or an unavailable tool. Neither follows from a replay miss. Crediting just the requested count and citation for these two would raise the revised decree score from 4/8 to 6/8.

Flash still narrowed the Romanian official question to the intersection and reported 9 instead of 14. It got the English AI total right but translated `ordin` as “ordinance” again. The vocabulary distinguishes `ordin` (order) from `ordonanta` (ordinance).

Keep the change local to counting. The [count response follow-up](mcp-legal-counts.md) tests bilingual instrument names and distinguishes an empty result from a failed request. Before extending the help to search, test instruments with different keys across the two vocabularies. These trials give no reason to change search, the API query or storage.

## Why the distinction matters

The [filter follow-up](mcp-legal-filters.md) found differences in field sets. It did not establish which fields agents confused. This test isolates a single operation, `count_legal_acts`, within the same 17-tool legislation panel. All legislative counts are fictional.

The [legal filter spec](../../src/modules/legal/shell/filters/legal-acts.spec.ts) has two independent fields. The official legal instrument comes from the act. The AI category comes from its canonical document summary. Both can carry the same key. Applying both narrows the result to their intersection. Missing labels leave the official type intact.

| Question                           | Sufficient evidence                                      | Laws, 2018 | Decrees, 2019 |
| ---------------------------------- | -------------------------------------------------------- | ---------: | ------------: |
| How many are officially this type? | `actType.in` or the corresponding `act_type` bucket      |         17 |            14 |
| How many have this AI label?       | `category.in` across all types                           |         14 |            11 |
| How many meet both conditions?     | Both filters, or the official bucket within the AI label |         11 |             9 |
| What if neither filter is applied? | Total acts in the fictional year                         |         27 |            24 |

The [grouping query](../../src/modules/legal/shell/repo/acts-repo.ts) supports grouping by official instrument. It has no grouping by AI label. A complete partition can support a total. A truncated partition needs its remainder. The top official bucket alone cannot establish the AI total.

## Experiment

Opus 5.6 xhigh reviewed the design and supplied the decree questions. Each model answers in English and Romanian. The three law questions cover official, AI and combined scope. The two decree questions check transfer to a different instrument. The [candidate](../../scripts/mcp-eval/legislation_instruments.py) changes only the count tool's filter description. It gives no target key, number or date. The other tool definitions, questions, records and four-call budget are held fixed.

We set the decision rule before comparing runs. The candidate must eliminate at least three first-selection failures and at least half the failures on the law questions. It must reach at least 7/8 on decrees without regressing. Retrieval, citations, supported answers, calls and retries must also hold or improve.

The runner records which fields appear on the first permitted count. The field combination can suit the question even when the value or year is wrong. We therefore score actual retrieval separately. A session without an eligible count cannot show a field preference. Only an answer supported by returned evidence, with the exact analytics URL and the correct interpretation in the requested language, passes. AI claims must identify the label as AI-generated. Codex reviewed shuffled answers. The cards hid model and automatic verdict, but runs were separate so the reviewer knew the model and wording.

The year is the recorded act year. It cannot independently establish the adoption, issuance or publication date. A miss represents an unmodeled request or a different scope. The bounded replay supports the target keys, year, status and instrument groupings. It does not evaluate production data coverage, other analytics routes or live search.

## Reproduction

Install the server dependencies and follow the [OpenCode setup](mcp-execution.md). Run from the repository root on macOS. Leave stdin and stderr attached for answer review. Only `--run` consumes provider usage. The grader requests answers in the question language and the exact URLs returned. A completed run exits 1 if any answer lacks support or token usage. A report requires the matching fingerprint, all attempts and all reviews.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval
out=$(mktemp -d)
for suite in instruments instruments-check
do
  for model in flash glm
  do
    for arm in observed variant
    do
      flag=""
      if [ "$arm" = variant ]; then flag=--variant; fi
      log="$out/$suite-$model-$arm.jsonl"
      python3 -B scripts/mcp-eval/legislation.py --suite "$suite" --model "$model" $flag --plan
      python3 -B scripts/mcp-eval/legislation.py --suite "$suite" --model "$model" $flag --run > "$log"
      python3 -B scripts/mcp-eval/legislation.py --suite "$suite" --model "$model" $flag --report "$log"
    done
  done
done
```

The [offline tests](../../scripts/mcp-eval/test_instruments.py) check all 64 projected count responses through the local wire schema and real handler with an in-memory repository. The tests cover the default limit and a single bucket. Retrieval is synthetic. The database, search index and provider accounts are outside the tests.

Run logs belong outside Git. The evaluator saves fixed labels, fingerprints and numeric metrics. Raw answers appear only during terminal review. OpenCode can retain its own archived sessions. The experiment excludes the interrupted batch and a batch that exhausted all three 90-second GLM startup attempts. Both providers then ran separately with a 180-second session limit.
