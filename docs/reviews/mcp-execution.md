# Testing tool calls and answers

A correct tool choice can still lead to an unsupported answer. The [per-session results](mcp-execution-results.csv) list outcomes, input misses, evidence checks, calls and usage for each tool. The [catalog study](mcp-catalog-discovery.md) measured selection. This check covers the other 113 operations after the four original pilots, two company operations and three direct purchase operations. The 122 include two optional tools. The earlier nine used different questions and scoring. Keep their results separate.

The [argument study](mcp-arguments.md) supersedes exact matching for six tools. The results below retain the original scoring.

## What a pass means

- Each fresh OpenCode session gets one Romanian or English question and a family of neighboring tools from the local HTTP catalog. The normal question contains no tool ID, source ID or answer key. Only one operation has a projected record. The others are plausible choices with no matching fixture.
- The model has four calls. The simulator returns the record only for matching arguments. An explicit first position can stand for an omitted optional page or offset. Other extra fields, array order, spelling and value types matter. An input miss can be an equivalent real query, a missing field or an incorrect value. It is not proof that the server would reject the request.
- An answer must give the requested value, a yes/no/unknown judgment in the question language and the exact source ID, separated by vertical bars on one line. A citation is scored only after retrieval. Each operation has a distinct synthetic reference. The check tests evidence attribution and a specific interpretation. It does not evaluate fluent prose, public URLs, real data coverage, widget rendering or multi-source reconciliation.
- For example, the latest INS value is zero and the preceding value is missing. The first answer is zero. Whether the preceding value was zero is unknown. A blocked municipal check likewise leaves document availability unknown. Opus reviewed the questions and Neon reviewed all three batches of answer keys.
- The [fixtures](../../tests/fixtures/mcp-eval/execution.json) are invented projections. They do not reproduce the entire wire response. The separate local HTTP probe exercises schema validation and handler checks against dummy backends. It cannot certify retrieval against the serving database.

## Reproduce

From the repository root with dependencies installed, run the offline checks first.

```sh
pnpm eval:mcp
python3 -B -m unittest discover -s scripts/mcp-eval
node --import tsx scripts/mcp-eval/check-execution.ts
python3 -B scripts/mcp-eval/execution.py --model flash --plan
```

The optional sessions use macOS sandbox-exec and installed OpenCode with the existing managed logins. They consume provider usage. Run serially. Only public descriptors, synthetic questions and simulated records belong here. Keep logs outside Git. The CLI may retain archived sessions in its own storage. Never substitute production records, credentials or user prompts.

```sh
run=$(mktemp -d)
for model in flash glm; do
  python3 -B scripts/mcp-eval/execution.py --model "$model" > "$run/$model.jsonl"
done
python3 -B scripts/mcp-eval/execution_summary.py "$run/flash.jsonl" "$run/glm.jsonl"
```

The runner exits nonzero for any miss or missing cumulative usage. Inspect the summary even on a failed score. Both logs must have complete ordered pairs, distinct providers and the same schedule fingerprint. Use `--tools get_ins_series` on both commands to isolate an operation. Add `--guided` on both to test a reminder about exact search terms and optional parameters. Use new files for each comparison.

An unfinished attempt without steps, calls or an answer gets at most two retries. An exhausted job stops the run. Preserve the original log. In a separate file keep only the header and completed prefix of N jobs including their attempts. Resume the same command with `--skip N --fingerprint HASH` and append the new output, including its matching header. A model miss, a timeout after a call or a wrong answer stays scored. Do not retry these as provider outages.

## December 22, 2026 results

An initial 12-tool diagnostic scored 21/24 for Flash and 19/24 for GLM. We clarified page sizes, distinguished unknown from no, and tested explicit first positions. The baseline below uses the revised cases, including those 12. It is not a holdout.

The local HTTP test sent 127 inputs for 113 tools, including 14 explicit first positions. All passed the schema and expected transport checks. Two returned a local result. Dummy dependencies produced 118 database errors, four unavailable transcripts, one unavailable search, one upstream error and one internal error on the budget classification aggregate. These outcomes leave live retrieval unverified.

### Baseline

DeepSeek V4.1 Flash and Z.ai Coding Plan GLM 5.4 High each ran 226 fresh sessions. **67 of 113 tools passed all four sessions.** The baseline began before schedule hashes were made model independent. We recomputed each original hash, compared both with their saved plans and verified identical job definitions against the updated scheduler. The result matrix keeps each attempt's final disposition.

| Model | Language | Selected | First hit | Retrieved | Cited | Value | Judgment | Pass /113 | Calls | Retries | First input | Total input |
| ----- | -------- | -------: | --------: | --------: | ----: | ----: | -------: | --------: | ----: | ------: | ----------: | ----------: |
| Flash | RO       |      113 |        68 |        89 |    89 |    89 |       87 |        87 |   232 |      65 |       8,046 |      20,480 |
| Flash | EN       |      113 |        73 |        87 |    87 |    87 |       87 |        87 |   222 |      61 |       8,006 |      20,338 |
| GLM   | RO       |      111 |        74 |        97 |    96 |    96 |       95 |        95 |   227 |      58 |       7,548 |      18,412 |
| GLM   | EN       |      112 |        80 |        96 |    94 |    93 |       94 |        92 |   209 |      55 |       7,514 |      18,248 |

Selected means the intended operation appeared at least once. First hit means call one returned the expected evidence. Cited, value and judgment count separately after retrieval. A pass also requires a finished session within budget. The main failure was selecting the right tool but missing the projected input, 49 Flash and 28 GLM sessions. Other first failures were three formatting misses, three timeouts, three judgment errors, two wrong operations, two over-budget runs and one incorrect value.

Calls and retries are totals. A retry is a repeat of an operation after an earlier failed call to it. Input columns are medians of first-step and cumulative session input tokens, including cache reads and writes. Cumulative usage counts repeated context at each step. It is not the peak context window. No byte conversion was used.

### Exact-match guidance on the 46 tools with a miss

We repeated all four sessions for each affected tool. The Romanian and English reminder says the simulated index needs an exact match, preserves search terms and omits optional filters, sorting and pagination unless requested. It provides no field names or values.

| Model |  RO /46 |  EN /46 | Pass /92 | Gains | Losses | First hit | Retrieved |   Cited |     Calls | Retries |       First input |         Total input |
| ----- | ------: | ------: | -------: | ----: | -----: | --------: | --------: | ------: | --------: | ------: | ----------------: | ------------------: |
| Flash | 20 → 44 | 20 → 41 |  40 → 85 |    47 |      2 |   30 → 72 |   42 → 86 | 42 → 86 | 270 → 134 | 99 → 15 | 9,629.5 → 9,684.5 | 34,796.5 → 20,594.5 |
| GLM   | 28 → 42 | 25 → 43 |  53 → 85 |    34 |      2 |   35 → 72 |   59 → 86 | 56 → 85 | 247 → 143 | 93 → 29 |     9,103 → 9,175 |     24,064 → 19,783 |

38 tools passed all four follow-ups. GLM stopped at question 47 after three attempts without steps, calls or answers. We preserved the 46 completed scores and resumed at 47 after checking the fingerprint. The three startup failures are separate from tool retries.

This group was selected for prior misses. One repeat per language and model cannot separate sampling variation from the effect of guidance. The note describes a simulator constraint. Keep it out of production descriptions. Test equivalent requests against realistic backends before attributing a miss to the tool. Prioritize approved totals, which missed all four guided calls, and annual series, where the model may reasonably include a year filter.

### Argument-supplied diagnostic

For the eight tools with a guided miss, `--supplied-input` embeds the validated JSON arguments without the operation name, evidence or answer key. Treat this as a test of selection with a hint, retrieval, attribution and interpretation. It cannot establish independent argument construction.

Flash retrieved and cited 13/16 records and passed 13. GLM retrieved 14/16, cited 13 and passed 12. Both models passed approved totals, approved series, printed execution observations and judicial filter resolution in both languages. Extra fields persisted on some other calls despite the supplied inputs.

Across all three rounds every tool/model/language combination had at least one retrieval and matching citation. This is coverage across repeated tests with different levels of help. It is not a pass rate. The only combination without any complete pass was GLM in English for parliamentary activity.

### Corrected parliamentary activity case

The original record `{"kinds":["vote","speech","question"]}` with expected value `"3"` could be read as a list of categories. That does not establish how many events occurred. The checked-in version uses four events with unique IDs, including two votes. The key is four and no. The question and arguments are unchanged. Keep the earlier results as historical measurements, including this ambiguous case.

On the corrected unaided question, both English sessions passed. Both Romanian sessions missed the exact input. With the reminder all four passed. This does not resolve the unaided argument failures.

The [Parliament pilot](mcp-parliament.md) follows the name-to-mandate workflow through both real handlers with synthetic records.

## Reading the results file

The CSV has 676 scored rows. Filter by tool, then phase, model and language. The phases are `validation` (452), `guided` (184), `supplied` (32), `event` (4) and `eventguided` (4). The pilot and abandoned attempts are excluded. The first three phases used the original activity projection. For a fresh follow-up, select the unique tool names in the desired phase in fixture order and use the same list with `--tools` for both providers. The two event phases isolate `get_parliament_member_activity`.

A one means the corresponding check passed. The misses column collects input differences seen before the session ended, including those recovered by a later call. A blank misses column does not guarantee success. Outcome records the first failed scoring rule. No provider text, argument values, account identifiers or connection details are included.
