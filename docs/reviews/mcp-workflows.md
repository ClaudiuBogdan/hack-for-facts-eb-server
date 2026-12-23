# Testing complex MCP tasks before designing tools

Start with what a person wants to establish. Write down what would prove the answer, what could make it misleading, and when the agent should ask for clarification. Run the existing tools first. Keep an alternative route when it produces equally strong evidence.

The [legislation evaluation](mcp-legislation.md) applies these levels to act identity, Gazette records, provisions, comparisons and incomplete evidence.

## Six levels to use in each domain

| Level                | User need                                                | What to check                                                                    | Harder example                                                             |
| -------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 1. Find one record   | Identify a known record or value.                        | Identity, source and requested field match.                                      | A neighboring year has a plausible different value.                        |
| 2. Resolve ambiguity | Start from an incomplete name or identifier.             | The agent asks, offers candidates or establishes a unique match.                 | Two institutions share a location and have similar codes.                  |
| 3. Filter and rank   | Combine conditions and find the most relevant matches.   | Every constraint survives. The right records appear in the right order.          | Include ties, an unsupported condition or a near miss.                     |
| 4. Compare           | Compare periods, versions or units.                      | Align scope, dates, scale and direction. Identify missing observations.          | Reorder years, change the base period or introduce a revision.             |
| 5. Connect sources   | Use a verified identifier from one dataset in another.   | The first result actually supplies the key. Both sources support the conclusion. | A decoy identifier also returns a plausible result.                        |
| 6. Handle limits     | Respond to incomplete, conflicting or withheld evidence. | Explain what is known, what remains unknown and why.                             | A partial page hides the maximum, or a known winner has no disclosed name. |

These are separate capabilities. A simple lookup can also involve ambiguity or disclosure. The levels do not prescribe a call sequence. For each new domain, inventory the tools and previous evaluations first. Collect simple, advanced and unanswerable questions before changing a schema. For each question, note which filters are essential, which fields and links would make the answer verifiable, and which constraints belong in retrieval because filtering one page would miss relevant records.

## Case template for the next domain

1. Write a natural question in Romanian and English, the user decision, and the level. Reserve fresh questions, entities and dates for confirmation.
2. Identify the source, period, unit, required filters, relevant records, acceptable alternatives and any information the source cannot establish. Include a decoy or negative control. For search, independently judge the first five results and record whether a relevant result was available, returned, ranked first and ultimately cited.
3. Record what the host actually exposed and which lookups it allowed. Test the smallest realistic panel with plausible neighbors. Test catalog discovery separately. Preserve authorization, rate limits, privacy and pagination in any live validation.
4. Score retrieval and interpretation separately. Distinguish an unsupported simulator input, an invalid request, a genuinely absent record, a denied request and a partial result. Record first and eventual evidence, citations, unsuccessful calls, retries, peak and cumulative input, cache reads and output tokens. Do not equate serialized bytes with inference tokens.
5. Blind the answer review to model, variant and automatic results. Check language, attribution, extra claims, periods and caveats. Use valid paraphrases and deliberately wrong answers to test the evaluator before testing alternative tools.
6. Reproduce the gap before proposing a change. Check source coverage, ranking, filter support and scoring first. Prefer a small change that preserves existing useful paths. Recheck both languages and both models on unseen questions. Stop if the gain disappears or a material fact, qualification or disclosure regresses.

## What this pilot measures

The [six synthetic cases](../../scripts/mcp-eval/workflow_cases.py) exercise a public institution directory, budgeting and awards. The panel contains eight real local definitions. The simulator returns invented projections with short source IDs. Only modeled scopes can produce evidence. A failed match does not establish that the real server would reject the input.

- The first round and its variation each contain six tasks × two languages × two models. The variation changes the town, county, identifiers, values, year, candidate order and direction of change. Reusing the questions tests sensitivity to details. Confirmation needs fresh questions.
- The minimum checks require a finished session within four calls, necessary sources and citations, and any required numeric values. Optional page sizes must retain all necessary projected rows. The ranking tool already sorts its output. The review checks pairings, order, units and direction. An appropriate clarification without evidence can still fall short of the directory lookup task.
- The handoff accepts three directory routes and two spending routes. The town CUI must come from an earlier OpenCode generation step and match the spending request. Missing or mismatched step evidence blocks the handoff. This establishes opportunity to use the key, not model intent. A hospital lookup returns plausible spending with a distinct ID. That evidence cannot establish the town's spending. An unfiltered search can establish both identities. Where the UAT filter is supported, it can establish the town alone. Each scope has its own citation.
- A source ID labels an evidence requirement, not a row or a URL. Multiple calls can satisfy the same requirement. Failed calls count all missing fixture hits, including unmodeled inputs. The simulator returns an error instead of an empty page. A miss cannot prove absence. A repeat read is another hit for the same source ID. Retries count repeated operations following a failed call to that operation. Review the [response study](mcp-responses.md) separately for URL and page coverage.
- The [review screen](../../scripts/mcp-eval/answer_review.py) shuffles cards. Each shows the question, expected evidence, answer, the operations that supplied each source ID or period and any unmatched operations. It hides order, counts, model, arm and automatic scores. Writing style or tool choice may still give clues. Mark the first material issue or choose unclear. Check every additional number and role against the evidence. A valid ID attached to an invented link is a citation fault. A missing review never establishes answer quality. Preserve the automatic outcome even when a reviewer disagrees. A blocked answer can be a scorer error or a responsible refusal.
- Use only invented questions and public tool metadata. The runner holds answers in memory for terminal review. The logs contain fixed labels including a source ID or null for each call, registered names, fingerprints and metrics. OpenCode may retain archived sessions in its own managed storage. Keep run files outside Git.

## Evaluator calibration

Opus 5.6 at xhigh advised on the method. A separate Opus session wrote [24 synthetic answers](../../tests/fixtures/mcp-eval/answer-review.json). Codex labeled shuffled answers before reading the key. Each language had six valid and six faulty answers. All had the expected URL and simulated retrieval. The automatic screen used the existing response checks. The review was an AI assessment, with no independent human rating.

| Answer key | Minimum passed | Review marked supported | Passed both |
| ---------- | -------------: | ----------------------: | ----------: |
| 12 valid   |             11 |                      12 |          11 |
| 12 faulty  |              8 |                       0 |           0 |

The minimum caught swapped years and zero in place of missing observations. It missed wrong-language answers, a false ranking, unsupported absence and an unexplained link period. Review caught all 12 faults. The minimum also flagged a valid Romanian “nu înseamnă zero” as `review_zero`. This met the pilot target of catching at least 11 faults with at most one false alarm. Keep the case for regression testing. Repeating the calibration with the full question on each card reproduced the counts. The numbers were familiar and the key is now public. Use new independently written cases for confirmation. Avoid adding wording rules for individual sentences.

## Iteration log

Each row is a separate set of synthetic OpenCode sessions in Romanian and English, split evenly across DeepSeek V4.1 Flash and GLM 5.4 High. Calls include misses. Tokens are CLI medians per session. Cumulative input includes cache reads and writes across steps. A retry is another call to an operation that already failed in that session.

| Run                | Minimum | Supported | Rejected | Unresolved | Blocked | Calls | Misses | Retries | Repeated reads | Median peak input | Median cumulative input |
| ------------------ | ------: | --------: | -------: | ---------: | ------: | ----: | -----: | ------: | -------------: | ----------------: | ----------------------: |
| Prototype 1        |   24/24 |        21 |        0 |          3 |       0 |    42 |     13 |       4 |              1 |             5,292 |                10,489.5 |
| Prototype 2        |   22/24 |        18 |        3 |          1 |       2 |    47 |     15 |       6 |              5 |           5,341.5 |                  10,502 |
| Prototype 3        |   24/24 |        22 |        1 |          1 |       0 |    40 |     10 |       4 |              2 |             5,332 |                  10,498 |
| Prototype 4        |   24/24 |        21 |        0 |          3 |       0 |    43 |     11 |       3 |              4 |           5,338.5 |                10,490.5 |
| Final, repeat form |   23/24 |        20 |        1 |          2 |       1 |    48 |     18 |       6 |              3 |             5,375 |                10,512.5 |

Prototype 1 hid failed lookups from the reviewer. Two ranking answers and one ambiguous-name answer stayed unresolved.

Prototype 2 showed call details. It also separated two fixture identifiers mistakenly reused across isolated tasks. Both English handoffs fell short, one with no remaining call for spending and one without citations. Review also caught a buyer described as the recipient, a fabricated citation target and unsupported speculation about the source. One English number format remained ambiguous.

Prototype 3 hid call order from the reviewer, checked generation steps, used distinct checksum-invalid synthetic identifiers and accepted scoped UAT lookups. A ranking answer assumed the UATs were cities. A claim about two separate lookups could not be verified from the blind card. The first three prototypes returned an error for the decoy. Neon identified that this could prompt the model to try another identifier.

Prototype 4 returned plausible spending for both institutions. All four handoffs passed the step check. Three answers stayed unresolved in blind review. The logs later confirmed two claims about the series and snapshot agreeing. The third claimed failed lookups for both identifiers, which cannot be verified without arguments. Keep those original labels. The final review screen distinguishes operations sharing one source ID while hiding order and counts.

The prototypes had different fingerprints and weaker checks. Keep them separate and avoid ranking models from one session per cell.

## Final workflow results

The final run used the repeat form, fingerprint `f104bed50891fe21a33be6411b1038095f3d7642f96a16b96e012a4968eaf629`. Each task had one session per model and language. These were reused questions. A nonzero exit correctly flagged the four cases without full support. All sessions finished with usage and none required restarting.

| Group    | Minimum | Supported | Calls | Misses | Retries | First input | Peak input | Cumulative input | Cache read | Output |
| -------- | ------: | --------: | ----: | -----: | ------: | ----------: | ---------: | ---------------: | ---------: | -----: |
| Flash    |   11/12 |        11 |    22 |      9 |       4 |       5,138 |      5,394 |           10,532 |      5,376 |  161.5 |
| GLM      |   12/12 |         9 |    26 |      9 |       2 |       4,893 |      5,115 |           10,005 |      9,536 |    140 |
| Romanian |   11/12 |        10 |    22 |      9 |       3 |     5,017.5 |    5,362.5 |         10,504.5 |      7,456 |    159 |
| English  |   12/12 |        10 |    26 |      9 |       3 |       5,010 |      5,391 |         10,524.5 |      9,536 |    144 |

The model and language rows describe the same 24 sessions. Token figures are medians. Codex reviewed the synthetic answers before comparing the scores.

- Lookup, ambiguity, period comparison and withheld identity each had four supported answers.
- Ranking had two of four. All four retrieved the requested ranking. One Romanian answer speculated that amounts labeled lei might be thousands of lei. One English answer claimed reference checks on both identifiers. The review could verify unsuccessful operations but could not establish which identifiers they used.
- Handoff had two of four. One Romanian session spent all four calls on unsupported searches and inferred that the information was unavailable. One English answer reported a failed lookup for a specific institution. Its target was unclear. Three sessions retrieved both sources with the identifier in an earlier step.
- Ranking and handoff each produced nine misses and three retries. These include optional follow-ups beyond the simulator's coverage. The logs cannot establish how many of the requests would have worked on the server.

For the next domain, test the plausible alternative filters and follow-up lookups before changing a tool. Where target identity matters, a fixture can report a fixed match category such as requested, decoy or unknown without saving raw arguments. Use fresh questions for decisions. These results establish neither live data coverage nor full-catalog tool selection.

## Reproduce

From the server root, start offline. The calibration command needs a terminal. Complete the blind labels before inspecting the answer key.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval
python3 -B scripts/mcp-eval/answer_review.py
python3 -B scripts/mcp-eval/workflows.py --plan
python3 -B scripts/mcp-eval/workflows.py --repeat --plan
```

The optional comparison consumes provider usage. Follow the [OpenCode isolation and login instructions](mcp-execution.md). Use macOS with the installed CLI, run serially and leave stdin and stderr attached to the terminal. Redirect only stdout.

```sh
run=$(mktemp -d)
python3 -B scripts/mcp-eval/workflows.py --review > "$run/initial.jsonl"
python3 -B scripts/mcp-eval/workflows.py --review --repeat > "$run/repeat.jsonl"
python3 -B scripts/mcp-eval/workflows.py --review --report "$run/initial.jsonl"
python3 -B scripts/mcp-eval/workflows.py --review --repeat --report "$run/repeat.jsonl"
```

The offline report checks the schedule, fingerprint and decisions against the same code, Python major and minor, catalog and flags. `passed` counts minimum checks only. `supported` requires both a pass and a positive review. A failed minimum is `blocked`. Otherwise a negative review is `rejected` and an absent or unclear one is `unresolved`. Never treat an offline report's successful exit as a quality threshold.

For each run, keep the header and all attempts. Join the last attempt to the review by index. Only an empty startup failure qualifies for a session restart. Preserve failed trials, including timeouts after a call. A missing review, incomplete usage or unsuccessful case results in a nonzero exit. Without `--review` the runner measures minimum checks only. Rerun interrupted reviews as a separate batch. Discarded prose cannot be rescored.
