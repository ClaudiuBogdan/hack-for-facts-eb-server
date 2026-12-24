# When a legal filter disappears

A caller asking for 2021 could get counts for every year with a valid citation. The kernel's default parser discarded a top-level `year` and the handler received an empty filter. We reproduced this for `count_legal_acts` and `search_legal_acts`.

## Decision

Count passed the answer check. Search passed the argument check only. Use the existing `strictInput` option on these two tools. Add one example of a nested year to the count filter description. Search already shows the shape. The shared parser, query handlers, access checks and result formats stay unchanged.

```json
{ "groupBy": "act_type", "filter": { "year": { "eq": 2021 } } }
```

Search uses `q` in place of `groupBy`. The two schemas now advertise `additionalProperties: false`. Unknown outer arguments, even harmless ones, fail before the handler on both HTTP and the in-process agent. The SDK names the unknown key. Move misplaced conditions under `filter` and remove unsupported arguments. Protocol metadata belongs outside `arguments`. Unfiltered queries, year ranges, exclusions and new instrument names remain valid. Callers can still omit a constraint, so check the returned query before relying on its citation.

The local server and client source check found no hard-coded calls relying on misplaced fields. External callers remain a compatibility risk. To roll back, revert this change and rerun the original suites. That restores the risk of silent widening. In this snapshot 13 of the other 15 tools with a `filter` argument allow extra outer keys in their schema. Check each handler and its consumers before extending the change.

## What the trials measure

Opus 5.6 xhigh helped design two cases, each run in English and Romanian with DeepSeek V4.1 Flash and GLM 5.4 High. Each session sees just one local MCP tool. We compare the previous parser, which drops unknown top-level arguments, with the candidate. A fresh session starts from a question alone or from that question plus a previous call with a misplaced year and its actual SDK reply. This second case tests recovery. The previous call is part of the prompt and excluded from call totals.

The [fixture](../../scripts/mcp-eval/legal-scope.ts) runs the kernel dispatcher with the actual Zod validation, MCP handler, masking wrapper and a small in-memory repository. There are no live data sources. The records are fictional. The count fixture groups by `act_type`. The unfiltered response contains 30 laws and 14 decrees, while the requested year contains 17 laws and 6 decrees. Both responses link to the same analytics page. The URL alone cannot establish that the year applied. For the term `burse`, the search fixture returns Law 73/2021 when scoped and Law 42/2020 otherwise. Both link to the same search.

The [runner](../../scripts/mcp-eval/legislation_scope.py) accepts exact years or equivalent closed one-year ranges for these projections. It flags attempts outside its limited data. A miss can be a valid real query. For each candidate, all four recovery sessions must retrieve the target on the first new call and give a supported answer. Ordinary questions must preserve supported answers and citations without retry loops. A session can make up to four calls. Retries count further calls to the same tool following an error. Repeating an off-scope success is an extra call but does not increment that counter.

Codex reviewed shuffled answers for factual support, requested language, limitations and the exact returned URL. The reviewer knew which model was running. The injected response can reveal the validation mode. The server can reject an unknown argument but cannot know whether an omitted filter was intentional. These small trials do not estimate production accuracy or test tool discovery.

## Results

Each row covers eight sessions. Ordinary and recovery count supported answers, including the requested citation. First recovery counts scoped results on the first new call. Retrieved and cited checks both the tool result and the exact link, independently of answer review. Peak and cumulative are medians of session input tokens from OpenCode, including cache reads and writes. Compare within each pair. The years and prompts changed between rounds, and each combination ran once.

| Round       | Parser               | Ordinary | Recovery | First recovery | Retrieved and cited | Calls | Retries | Peak    | Cumulative |
| ----------- | -------------------- | -------- | -------- | -------------- | ------------------- | ----- | ------- | ------- | ---------- |
| Count 2021  | Original             | 3/4      | 2/4      | 2/4            | 5/8                 | 7     | 0       | 2,977   | 5,634.5    |
| Count 2021  | Validation           | 4/4      | 3/4      | 3/4            | 7/8                 | 10    | 0       | 3,085   | 5,855.5    |
| Count 2023  | Original             | 3/4      | 3/4      | 1/4            | 6/8                 | 11    | 4       | 3,039.5 | 5,988      |
| Count 2023  | Validation + help    | 4/4      | 4/4      | 3/4            | 8/8                 | 9     | 1       | 3,125   | 5,981.5    |
| Count 2016  | Original             | 3/4      | 4/4      | 3/4            | 7/8                 | 14    | 5       | 3,225.5 | 6,245.5    |
| Count 2016  | Validation + example | 4/4      | 4/4      | 4/4            | 8/8                 | 8     | 0       | 3,008   | 5,752      |
| Search 2021 | Original             | 4/4      | 2/4      | 4/4            | 8/8                 | 8     | 0       | 3,645.5 | 6,632.5    |
| Search 2021 | Validation           | 3/4      | 2/4      | 4/4            | 8/8                 | 9     | 0       | 3,384   | 6,159.5    |

- **Count 2021** — With the old parser Flash gave all-year totals in Romanian with a valid citation. After an English validation error Flash omitted the year and again gave all-year totals. Validation alone missed the recovery threshold.
- **Count 2023** — We described `filter.year.eq`. All eight candidate answers were supported, but GLM needed a second call for English recovery. This also missed the threshold.
- **Count 2016** — We replaced the dotted path with a short JSON example using a different year. Both models gave supported answers in both languages on the first call for each case. The original parser still lost an extra argument in the ordinary Romanian Flash session. This comparison supports the combined change. It cannot isolate the effect of the example.
- **Search 2021** — Both parsers retrieved and cited the right act in every session. With validation, Flash needed a second call on the ordinary English question after an unfiltered success. In recovery, one answer per arm used Romanian for English (Flash originally, GLM with validation). GLM also described the first match as the only one in both Romanian recovery sessions and the ordinary Romanian validation session. We accepted “only one returned” with a caveat. We rejected claims of uniqueness because the total was unknown.

**Search missed the answer threshold.** Flash went from 3/4 to 4/4 supported and GLM from 3/4 to 1/4. We kept validation as a separate correctness fix because the original dispatcher demonstrably loses a supplied condition and all four recoveries applied it on the next call. We make no claim of improved search answers. The [follow-up search trials](mcp-legal-search.md) distinguish one returned match from a known total in both languages with the parser held fixed. These results give no reason to change the database or search service.

## Reproduce

Install the pinned dependencies and follow the [OpenCode setup](mcp-execution.md). This run used macOS and Node 26 on the isolated PATH. Only `--run` uses a model. Run serially from the repository root with stdin and stderr attached for answer review. A missed answer can cause exit 1. Check the report for completeness.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval
pnpm exec vitest run tests/unit/legal tests/unit/shared/kernel-mcp-input-schema.test.ts tests/unit/agent
out=$(mktemp -d)
for round in count-scope count-path count-example search-scope
do
  suite="$round"
  flag=""
  if [ "$round" = count-path ]; then suite=count-scope; flag=--variant; fi
  for model in flash glm
  do
    log="$out/$round-$model.jsonl"
    python3 -B scripts/mcp-eval/legislation.py --suite "$suite" --model "$model" $flag --plan
    python3 -B scripts/mcp-eval/legislation.py --suite "$suite" --model "$model" $flag --run > "$log"
    python3 -B scripts/mcp-eval/legislation.py --suite "$suite" --model "$model" $flag --report "$log"
  done
done
```

The [scope runner](../../scripts/mcp-eval/legislation_scope.py) bundles only local code. It uses a temporary directory, a single synthetic MCP tool and Node's permission model. The metrics contain fixed labels, counts and fingerprints. They exclude argument values, unknown field names and model text. OpenCode can separately archive sessions. Keep private logs with their exact runner revision. Each comparison was verified before later changes to the diagnostics. Use fresh logs to repeat those questions with this revision.

The report records whether each session included an unexpected field (`extra`), a validation rejection (`validation`) or a request the repository fixture did not cover (`unmodeled`). `dropped` counts off-scope successful calls with an unexpected top-level field. This label does not identify which field was lost. Earlier diagnostics were coarser. Read the actual retrieved results and reviewed answer scores separately from these indicators.
