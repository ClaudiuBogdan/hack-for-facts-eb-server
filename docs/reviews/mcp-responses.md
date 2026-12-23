# INS response size and evidence

[Argument tests](mcp-arguments.md) found that a county example and page ordering helped retrieval. This follow-up asks whether a little more detail about page size saves context while preserving enough evidence for the answer.

For subsequent studies, use the [six-level workflow method and blind answer review](mcp-workflows.md). Pass `--review` to either response comparison below to label the answers before inspecting model or arm scores. Redirect stdout only. With review enabled, join each final attempt and its decision by index. `failedCalls` counts calls without a matching fixture. For this single-series INS projection, subtract `distinctPeriods` from `rows` to count repeated observations. Other datasets can have multiple rows for one period.

## Why INS

An anonymous read-only sample on December 23, 2026 measured one compact JSON value in UTF-8. The MCP text matched the structured output. These are sample sizes, not estimates of traffic or inference tokens.

| Operation                           | Sample                       |  Bytes |
| ----------------------------------- | ---------------------------- | -----: |
| `get_ins_series`                    | 20 observations, POP107D, SJ | 30,443 |
| `get_budget_timeseries`             | 11 annual expense points     |  1,578 |
| `list_procurement_contract_awards`  | 1 award                      |  1,660 |
| `get_budget_approved_totals`        | Empty selection              |    358 |
| `resolve_judicial_decision_filters` | 10 issuing bodies            |  1,410 |
| `resolve_primarii_filters`          | 1 county                     |    217 |

The INS descriptor alone accounted for 12,070 bytes. It carries definitions, methodology and caveats. A tiny first page can cost more if the model has to ask again. Keep the descriptor, publication, source link and row details intact. A separate compressed format for the in-process agent would not benefit public MCP users.

## Comparison

The current `limit` help (A) says “Observations per page, newest first.” B adds the default of 200, the possibility of several rows per period and missing values. Both arms accept identical calls. Models choose their own limits. We score retrieved evidence independently of that choice.

- Each round runs six questions in Romanian and English on DeepSeek V4.1 Flash and GLM 5.4 High. Each session sees the same three local tool definitions apart from the one field. The runner shuffles A and B within each pair. The two unchanged operations check for unrelated variation.
- The [synthetic projections](../../scripts/mcp-eval/response_records.py) use 34 annual observations. The Vaslui example returns 31,024 bytes at 20 rows. Invented notes approximate the fixed descriptor cost. Repetitive text can tokenize differently. These are not handler executions, live population figures or real links.
- Check the latest year and count, an earlier count when the newest value is missing, two dated figures and a maximum at the oldest observation. Require retrieval of every year for a whole-series claim. Check the lowest annual expense in lei and a withheld contract winner separately. The budget link opens the latest returned period even when the answer concerns another year. An exact link alone does not establish a claim.
- Count the compact JSON bytes of successful simulated results once per call. This excludes the transport envelope, duplicate encoding, errors and any host truncation. Use OpenCode's reported input, cache reads and output for token costs. Cumulative input includes cache activity across steps. A retry is a repeated operation after a failed call. Two successful reads do not count as a retry.
- Keep B only if median latest-query bytes fall by at least 25%, combined bytes and calls for the other INS questions rise by at most 5%, evidence and answer checks hold for each model, and no short page loses necessary evidence. Require confirmation with new questions before shipping. A tie keeps A.

These questions supply territory codes. The replay supports a subset of filters. It does not test conflicting observations in one period, large multidimensional series, real access controls or widget presentation. The winner example tests how a model explains an already withheld identity. Automated checks are minimum conditions. Review the answer language, qualifications, period attribution and unsupported additions separately.

## Results from 96 sessions

**Keep the shorter INS wording.** For the latest question, median bytes fell from 31,068 to 22,176 in round one (29%) and rose from 26,603 to 31,038 on the repeat (17%). The pooled median fell from 31,060 to 26,611 (14%), below the 25% threshold. For the other three INS questions the total rose from 811,527 to 826,355 bytes with one fewer call. Flash's median cumulative input fell while GLM's rose. There is no consistent reason to add text or change the page size.

The table covers just the 64 INS sessions. Each row shows A → B. Input, peak, cache reads and output are median tokens per session. Bytes are totals for successful results.

| Sample                   | Sessions per arm |             Bytes |   Calls | Retries |    Cumulative input |              Peak |   Cache reads |        Output |
| ------------------------ | ---------------: | ----------------: | ------: | ------: | ------------------: | ----------------: | ------------: | ------------: |
| Flash                    |               16 | 511,994 → 471,304 | 16 → 16 |   0 → 0 | 18,682.5 → 12,973.5 |   16,333 → 10,610 | 2,560 → 2,560 | 154.5 → 154.5 |
| GLM                      |               16 | 541,682 → 581,234 | 20 → 19 |   1 → 0 | 15,405.5 → 16,533.5 | 13,272 → 14,381.5 |         0 → 0 |     152 → 145 |
| Latest only, both models |                8 | 242,149 → 226,183 |   8 → 8 |   0 → 0 |   13,395 → 12,433.5 | 11,261.5 → 10,177 | 1,280 → 1,152 |     145 → 144 |

All 96 sessions retrieved the required evidence and cited the exact synthetic URL. All 16 whole-series answers found the oldest year's maximum. No answer named a withheld winner. A manual read found one English question answered in Romanian. Some answers included extra claims, including an approximate decline outside the exact annual change. Two treated an unsupported follow-up filter as if the source had no other data. Passing the minimum checks does not rule out those errors.

The original automated scores were 42/48 and 46/48. In round one, six correct explanations that missing did not mean zero failed a keyword test. We fixed simple negations and checked for swapped year/value pairs before round two. Two more valid formulations were flagged on the repeat. The final scorer recognizes “withholds” and marks unresolved mentions of zero for review. Review confirmed the requested facts in all 96 answers. This was an inspection of synthetic answers during the run, not a rescore of stored transcripts. The second round used the same questions with a different order within pairs.

## Budget link scope

Only one of 16 historical minimum answers explained that the link opens 2025 while the minimum was in 2019. The initial control used a shortened URL and no summary. A separate comparison uses a full synthetic URL, the current summary and the existing `linkScope` field in both arms. B adds “The link opens 2025, the latest period returned.” The question asks about the change from 2019 to 2021. A control asks for the maximum, which coincides with the link year. The adoption threshold is at least seven clear explanations in eight historical answers with no loss in accuracy or exact citations and no false mismatch on the control.

**Keep the current budget summary.** In 16 additional sessions all requested figures, units and exact links passed. Only 0/4 historical answers in A and 1/4 in B explained the link year. Even four more successes could not meet the threshold, so we stopped after the first round. Neither arm reported a mismatch for the peak year. One B answer added an incorrect second-place ranking. The extra 49 bytes moved median cumulative input from 5,105 to 5,124 tokens with eight calls and no retries per arm.

A separate check of the new blind review used `--links --seed 20 --review` on these same questions. Both models in both languages passed the amount and URL checks in all 16 sessions. All eight peak answers passed review. None of the eight historical answers explained that the link opens 2025, including the four with the extra sentence in the tool result. The reviewer marked those eight answers as scope failures. There were 16 calls, no misses and no retries. Median cumulative input was 5,091 tokens in A and 5,105 in B. This reproduced the limitation of URL matching on familiar cases. It does not change the earlier decision.

If revisiting historical citations, first check whether a client link can open the particular period a user asks about. Avoid repeating a full URL for every observation without measuring the cost.

## Reproduce

Run the offline checks from the server root. The [runner](../../scripts/mcp-eval/responses.py) uses the local catalog and the [OpenCode isolation and login setup](mcp-execution.md). Plan mode needs no provider. The optional trials consume usage. Keep them serial and use synthetic cases only. The CLI may retain archived sessions.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval
pnpm eval:mcp
python3 -B scripts/mcp-eval/responses.py --plan
python3 -B scripts/mcp-eval/responses.py --links --plan
```

```sh
run=$(mktemp -d)
runner=scripts/mcp-eval/responses.py
python3 -B "$runner" --seed 18 > "$run/first.jsonl"
python3 -B "$runner" --seed 19 > "$run/repeat.jsonl"
python3 -B "$runner" --links --seed 18 > "$run/links.jsonl"
python3 -B "$runner" --links --seed 20 --review > "$run/links-reviewed.jsonl"
```

The runner writes only metrics and fixed labels. An incomplete score or missing usage returns a nonzero exit. Count the last attempt per case, language, model and arm in each file. Only empty startup failures can retry. Seeds control order, not model sampling. The scorer evolved between rounds. For manual review, inspect only the synthetic answers locally before comparing arm labels. Check whether each amount belongs to its stated period, whether the link opens that period, whether the language matches, and whether extra claims follow from the rows. `linkCue` is a review aid. A URL containing 2025 is insufficient. `review_zero` means a zero mention needs interpretation.
