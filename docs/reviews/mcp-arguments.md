# How to improve MCP arguments without adding rules

Keep the call flexible. Describe the few fields that change what the user gets. Accept explicit defaults in the evaluator, check the evidence and stop adding help when a fresh comparison does not support it.

The [previous execution study](mcp-execution.md) recorded 77 input or retrieval failures in 452 sessions. Of those, 31 recorded only extra fields and six recorded only paging. Its simulator withheld evidence for some valid queries. The missing argument values make a historical rescore impossible. For example, an explicit annual frequency and total in lei produce the same budget query as their defaults. Changing to monthly or per capita changes the answer.

## Decisions on December 23, 2026

The [aggregate results](mcp-arguments.csv) include 1,416 scored OpenCode sessions. All trials used the local catalog with related tools, synthetic data and separate Romanian and English prompts for DeepSeek V4.1 Flash and Z.ai Coding Plan GLM 5.4 High.

The table shows the original and the selected alternative on fresh prompts. Each side has 24 sessions per tool. Primary success requires a correct sourced answer and a hit on the first attempt at the intended tool. Eventual success allows recovery within four calls. Retries count repeated operations after a failed call. Input is median cumulative input tokens per session including cache activity.

| Tool                                | Alternative | Primary | Eventual | Retries |               Input | Decision                                                           |
| ----------------------------------- | ----------- | ------: | -------: | ------: | ------------------: | ------------------------------------------------------------------ |
| `get_budget_timeseries`             | C           | 23 → 24 |  23 → 24 |   2 → 0 |     25,013 → 24,905 | Adopted C for brevity. Treat this as a tie.                        |
| `get_budget_approved_totals`        | B           |  9 → 10 |  11 → 12 |  14 → 8 |   51,357 → 44,156.5 | Keep current help. The planner check below showed mixed results.   |
| `get_ins_series`                    | B           | 10 → 17 |  14 → 21 |  19 → 7 | 39,312.5 → 25,752.5 | Adopted B for the county code example and page ordering.           |
| `list_procurement_contract_awards`  | B           | 22 → 21 |  22 → 21 |   0 → 0 | 18,972.5 → 19,067.5 | Keep current buyer and sort fields.                                |
| `resolve_judicial_decision_filters` | C           | 24 → 23 |  24 → 23 |   0 → 0 |     15,738 → 15,684 | Keep current field descriptions.                                   |
| `resolve_primarii_filters`          | C           | 24 → 23 |  24 → 23 |   0 → 1 |   25,184.5 → 25,132 | Keep the distinction between identity lookup and county filtering. |

Both procurement versions retrieved evidence 24/24 times. The judicial and municipal baselines already passed 24/24. For INS, B retrieved evidence 24/24 times. Its three remaining misses were GLM English format errors. INS first-step input grew from 12,496 to 12,515.5 tokens. Calls fell from 68 to 35. Flash improved from 8 to 12 complete passes and GLM from 6 to 9, each out of 12. Two GLM baseline timeouts are included in the comparison. The new questions tested county codes. Locality and national coverage need separate checks. One additional pass or loss does not establish a general effect.

### Why the approved totals tool stayed unchanged

A query can omit a filter yet select the very same slot. We repeated the six confirmation questions with both versions, using the [real validator and planner](../../scripts/mcp-eval/approved-inputs.ts) over invented 2024 and 2025 editions, each with one approval and three forecasts. A candidate omission is accepted only when the complete plan and unit match the reference. Wrong year, measure, unit and changed fund or credit type are negative controls. Six sessions matched via this rule.

This 48-session regression check reused questions. Overall answers improved from 16 to 19 out of 24. Flash improved from 5 to 9, but GLM moved from 11 to 10. The decision rule requires eventual passes to hold or improve on each model before adding more text. The one-session GLM loss is too small to establish harm, but the improvement was uneven and five sessions still failed. Investigate edition discovery, nested fields and the credit distinction before another wording change. A broader query returning additional slots may still be useful, but the evaluator does not assume this.

## Method and limitations

1. We checked equivalent defaults in the six handlers. The scorer keeps unknown arguments, types and scope differences. The local HTTP probe exercised 295 inputs, including 54 new cases and 96 alternate forms. It checks input acceptance and known failure categories against dummy dependencies, not data availability. It distinguishes exact matches, effective defaults and different page sizes that can supply the needed rows. INS defaults to TOTAL only without source pins. A scalar and a single-item list can represent the same national total. Other array differences stay strict.
2. A projected list is the complete synthetic set. Changing its size limit is sufficient only within the tool bounds, with the same filters, ordering and position. Questions flagged for completeness require spare room beyond the projected rows for an alternative limit. The exception never overrides an explicitly requested size. A sufficient result is not proof of an identical repository query.
3. We interleaved five versions within each example and language. A used the original descriptors. B changed field help. C tested a simpler presentation of the schema, including page defaults for awards. Accepted keys and types stayed fixed. D gave a recovery hint on a miss. E combined B, C and D. Hints cover top-level fields, required keys and direct enums. Nested errors fall back to a general message. They cannot influence the initial call and were not shipped.
4. Three development examples per tool × two languages × two models × three repetitions × five versions gave 1,080 sessions. Eventual passes out of 216 were A 173, B 192, C 175, D 173 and E 195. D alone had no aggregate advantage. The combined result does not isolate a cause. For the three baselines with at least 33/36 development passes, we tested C to see if shorter wording preserved quality. For the other three we chose B to isolate field help. The stronger development results for procurement E and municipal B were not independently confirmed.
5. The first run ended after 413 scored sessions. We retained its two complete budget blocks. A check against INS repository fixtures found that the county field needed SJ instead of county:SJ and classification members needed numeric codes. We discarded all 53 incomplete-block scores, corrected the examples and reran all 180 INS sessions. The four remaining blocks used the revised probes. The runner now checks completeness and permits explicit leading whole blocks for an interrupted run.
6. Each of the six tools received six new internally authored confirmation examples per language, with one run per model and alternative pair, for 288 more sessions. These are variations on a small set of tasks, not an independent sample of real users. The final planner diagnostic is separate. Some interpretation questions could be answered from the prompt. Scoring still requires the retrieved value and reference. For the missing INS observation in development, the key is unknown because the underlying number cannot be established. The confirmation questions ask instead whether a number was present. The tests retained timeouts after activity. Fixed metrics omit raw inputs, model text and provider errors. A later rule change requires another run.
7. Opus 5.6 xhigh reviewed the design, proposed bilingual intents and challenged the decisions. Its preferred sequence was baseline, one candidate, then fresh examples. We kept the requested five-arm exploration, interleaved controls and confirmed one candidate per tool. We counted exact citations to synthetic references and graded a value plus a yes/no/unknown judgment. Real-world prose quality, full-catalog discovery, competing valid tools, live correctness and privacy outcomes require their own checks.

Two separate anonymous checks against the existing public server returned 11 time-series points for Cluj and two INS observations for Sălaj with links. They did not exercise the local metadata changes.

## Reproduce

Run from the server root. The first commands are offline. Use the same Node, Python and OpenCode installations for a comparison.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval
node --import tsx scripts/mcp-eval/check-execution.ts
node --import tsx scripts/mcp-eval/approved-inputs.ts --confirm
python3 -B scripts/mcp-eval/arguments_eval.py --plan
```

Provider sessions consume usage. Follow the [OpenCode isolation and resume instructions](mcp-execution.md). Use a new directory outside Git. The runner exits nonzero on any missed score. After interruption, keep the original file. Copy its header and completed jobs only, omitting every attempt for the unfinished index. Resume into the copy with the same options plus `--skip N --fingerprint HASH`, where N counts complete jobs. For zero complete jobs start a fresh log. Never append to an incomplete retry sequence. The final runner restores original wording in both the target and neighboring panels, so historical alternatives remain distinct after shipping. The frozen runner and fixtures have evolved since the original run. Fresh fingerprints will differ.

```sh
run=$(mktemp -d)
runner=scripts/mcp-eval/arguments_eval.py
python3 -B "$runner" > "$run/development.jsonl"
for tool in get_budget_timeseries get_budget_approved_totals get_ins_series list_procurement_contract_awards resolve_judicial_decision_filters resolve_primarii_filters; do
  case "$tool" in
    get_budget_approved_totals|get_ins_series|list_procurement_contract_awards) arms=AB ;;
    *) arms=AC ;;
  esac
  python3 -B "$runner" --confirm --tools "$tool" --arms "$arms" --repeat 1 > "$run/$tool.jsonl"
done
python3 -B "$runner" --planner --confirm --tools get_budget_approved_totals --repeat 1 --arms AB > "$run/planner.jsonl"
python3 -B scripts/mcp-eval/arguments_report.py "$run"/*.jsonl > "$run/results.csv"
```

The CSV contains pooled rows and their four model/language components. Count only rows with model `all` for totals. First evidence means the very first call returned the source. Primary allows an earlier different operation. Equivalent and sufficient counts are diagnostic session flags and can overlap. A plan match also counts as equivalent. First, peak, cumulative, cached reads and output are medians, with missing usage left blank.

## Next experiments

Start with which evidence must survive a smaller response. Measure source links, reporting period, units, scope, coverage, withheld data and uncertainty independently. Compare payloads and answer quality with realistic page sizes. Then test natural Romanian and English answers, ambiguous entities, multiple valid tool paths, optional prompts and resources. Keep live availability checks separate. Verify all five widgets and text-only responses communicate the same limits. Preserve both public URLs, callable names, shared handlers and per-request protections.
