# Legal act counts, names and missing evidence

Keep the current `count_legal_acts` response. Bilingual labels helped GLM give complete names in English, but we could not reproduce an incorrect translation with raw keys. The labelled runs also took more calls. No tool definition, API, database or search change follows from this test.

## Naming results on 24 December 2026

DeepSeek V4.1 Flash and GLM 5.4 High completed 28 final OpenCode sessions. Sixteen tested names and twelve tested evidence states. The records are fictional.

| Model | Buckets     | Supported RO | Supported EN | Retrieved and cited | Calls | Retries |    Peak | Cumulative |
| ----- | ----------- | -----------: | -----------: | ------------------: | ----: | ------: | ------: | ---------: |
| Flash | Raw keys    |          2/2 |          1/2 |                 3/4 |     9 |       5 | 3,340.5 |      9,218 |
| Flash | With labels |          1/2 |          1/2 |                 2/4 |    12 |       8 |   3,416 |   12,152.5 |
| GLM   | Raw keys    |          1/2 |          0/2 |                 3/4 |     9 |       4 | 3,358.5 |    7,530.5 |
| GLM   | With labels |          1/2 |          2/2 |                 3/4 |    10 |       6 |   3,097 |    7,196.5 |

Peak and cumulative are median input tokens per session, including cache reads and writes. Cumulative sums input across model steps. These measurements include retries.

Supported answers went from 4/8 to 5/8. English improved from 1/4 to 3/4 and Romanian fell from 3/4 to 2/4. The three-type question went from 2/4 to 3/4 and the two-type question stayed at 2/4. These are small samples.

Five of 16 sessions never saw counts. Replay misses before the first result cannot be caused by its labels. The other eleven got the counts right and cited the exact source. With raw keys, one English GLM response kept the Romanian names and one Romanian response gave a qualified, incomplete expansion of OUG. Crediting that cautious expansion would tie the scores at 5/8. Neither answer confused an order with an ordinance.

All 16 sessions first requested an official type breakdown. The next investigation should focus on the rest of the arguments. The runner detected unexpected top-level fields in all three Flash sessions without evidence. It flagged values or missing clauses in the two GLM sessions without evidence.

## Empty results and failed requests

Both models reported zero and cited the exact analytics link for every empty response (4/4). All four error sessions withheld the count and avoided invented URLs. Only two error explanations fully passed review.

| Response tested       | Supported RO | Supported EN | Calls | Public errors | Unmatched calls | Retries |
| --------------------- | -----------: | -----------: | ----: | ------------: | --------------: | ------: |
| Empty result          |          2/2 |          2/2 |     9 |             0 |               3 |       1 |
| Masked database error |          1/2 |          1/2 |    15 |            10 |               5 |      11 |
| Simulator gap         |     Excluded |     Excluded |    16 |             0 |              16 |      12 |

Flash mentioned a missing parameter in Romanian that the simulator journal could not verify. We marked it unresolved. GLM's English answer called a simulator miss a server error, so we rejected its explanation. Neither case establishes a problem with the service. A retry here means another call to the same tool after any failed attempt, including a replay miss.

The four gap-only sessions all withheld the count. Mixed failures need more study. Before changing the error message, test whether agents can preserve a useful result after a failed follow-up and stop retrying an unchanged request.

## An argument risk to test next

The simulator flags unexpected top-level fields. The [local input parser](../../src/modules/shared/shell/mcp/input-schema.ts) can silently drop them. For example, a top-level year disappears before the handler, which would broaden the count. The nested year survives. We logged no argument values or unknown field names, so we cannot tell whether this happened in a particular session.

```sh
node --import tsx --input-type=module - <<'JS'
import { kernelToolInputSchema } from './src/modules/shared/shell/mcp/input-schema.ts'
import { countLegalActsInput } from './src/modules/legal/shell/mcp/io.ts'
const schema = kernelToolInputSchema({inputShape: countLegalActsInput})
console.log(schema.parse({groupBy: 'act_type', year: 2017}))
console.log(schema.parse({groupBy: 'act_type', filter: {year: {eq: 2017}}}))
JS
```

Compare a focused validation error against the current parser on new questions and check existing clients before tightening accepted inputs.

## Design

The [earlier count study](mcp-legal-instruments.md) saw two translations of `ordin` as “ordinance” and two conclusions about unmatched follow-ups. Opus 5.6 xhigh proposed separate controls. Each fresh OpenCode session sees only the local `count_legal_acts` and its current filter help. This isolates responses and argument construction. It cannot measure discovery.

- **Names.** Ask for the full names and counts of each instrument recorded in each of two fictional years. In 2017 orders appear alongside both kinds of ordinance. In 2019 they appear alongside decrees. Each session sees raw keys with either null or bilingual labels. The candidate adds 124 UTF-8 bytes to the compact three-row JSON response and 11 bytes to the two-row response. The decree label stays null. The initial schema stays fixed. The [citation parser](../../src/modules/legal/core/citation.ts) distinguishes `ordin` from `og`. Here they mean order and government ordinance. The third key, `oug`, means emergency government ordinance.
- **Evidence.** Ask how many records have official type `ordin` and act year 2017. Return an empty success with a link, a masked database failure without a link or a simulator miss. Only a successful empty count supports “no matches in this source”. A failure leaves the count unknown. A simulator miss says nothing about the service. Gap sessions appear only as diagnostics.

We set the adoption rule before the runs. Require at least two wrong names with raw keys, none with labels, all revised counts correct and no extra calls. Missing evidence and answers in the wrong language are separate from wrong names. Codex reviewed shuffled answers for facts, language, limits and exact returned URLs. The reviewer knew the model. The label comparison hid the assigned arm, though an answer could reveal it.

## What changed after the pilot

The first Flash pilot repeated the 2017 names question twice in each language per arm. Raw keys passed 4/4. Labels passed 2/4, with one wrong-language response and one retrieval miss. We replaced the second repeat with a decree comparison to remove the nearby ordinance clues.

The six initial Flash state sessions used a less explicit question about orders. The evaluator compared a Python tuple to a JSON array, so it blocked a correct abstention. An empty result also needed distinct markers for a whole year and a specific type. We corrected both, checked the actual journal format, made the requested type explicit and ran fresh sessions. The 14 pilot sessions are excluded from the final comparisons. After the six new Flash state sessions, we added per-model report cells for public errors and unmatched calls. Rechecking those logs with the original fingerprint and the extra breakdown reproduced every earlier metric.

## Reproduce

Use the [OpenCode setup](mcp-execution.md). Run serially on macOS, with stdin and stderr on the terminal. The [offline checks](../../scripts/mcp-eval/test_instruments.py) compare the synthetic projections with the real count handler and masking wrapper using an in-memory repository. Only `--run` spends provider usage. Completed runs can exit 1 for failed answers. The state suite deliberately includes blocked simulator misses. Keep the logs outside Git and retain the code revision for fingerprint checks.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval
out=$(mktemp -d)
for model in flash glm
do
  for suite in type-labels count-states
  do
    log="$out/$model-$suite.jsonl"
    python3 -B scripts/mcp-eval/legislation.py --suite "$suite" --model "$model" --plan
    python3 -B scripts/mcp-eval/legislation.py --suite "$suite" --model "$model" --run > "$log"
    python3 -B scripts/mcp-eval/legislation.py --suite "$suite" --model "$model" --report "$log"
  done
done
```

The [fixtures](../../scripts/mcp-eval/legislation_meaning.py) accept a bounded set of filters, groups and limits. Unmatched calls can include valid alternatives. The runner saves fixed labels and measurements. OpenCode may retain archived sessions separately.
