# Scaling MCP tool selection

Keep one typed, read-only handler for each operation. Each host decides how many definitions enter a model request. The public catalog, the model's active tools and the calls a user is allowed to make are three separate things.

## Public hosts

[Transparenta.eu](https://transparenta.eu/mcp) and [the API](https://api.transparenta.eu/api/v1/mcp) keep their existing URLs. The server registers every configured tool on every request. It advertises a stable list. A client with deferred search can retrieve and bind typed definitions on demand. A client that eagerly sends every definition still pays that cost. Pagination or a search hit alone cannot make a missing operation callable.

Hosts with prompt support can offer eight example questions, including a [national bulletin comparison](mcp-analytical-capabilities.md#check-a-budget-bulletin-revision). Select a prompt with language **ro** or **en**. It returns one user message and reads no records. Each example requires its underlying tools. The optional [evidence guide](../../src/modules/shared/shell/mcp/guides.ts) is available at `transparenta://guides/evidence`. Clients without these features can ask the same questions in ordinary chat. The [MCP Apps guide](../../widgets/README.md) covers the five existing bindings and four additional views. Older resource addresses still resolve. Text responses remain available independently.

The [OpenAI package](../../plugins/transparenta-eu/README.md) and [Claude package](https://github.com/ClaudiuBogdan/transparenta-claude-plugin) have separate release processes. Neither installs the in-process router. Keep existing focused skills optional. No host needs a generic operation executor.

## Authenticated in-app agent

This applies where the agent is already mounted. The standalone redesign entrypoint serves MCP without mounting chat. No rollout here provisions a provider, changes credentials or turns on chat.

1. With `AGENT_ADAPTIVE_TOOLS=true` the server ranks the current user text against [25 bilingual datasets](../../src/modules/agent/core/tool-catalog.ts). It removes accents, ranks up to two intents and includes the required resolvers. Short follow-ups can reuse successful operation names from the previous assistant message. Retrieved text never ranks tools.
2. To select a dataset explicitly, read `GET /api/v1/agent/datasets` when signed in. Send its `id` as the optional top-level `dataset` on `POST /api/v1/agent/chat`. That turn can use the chosen family and its named companions only. An unavailable or invalid choice fails validation before quota reservation. Omit the field for automatic selection, or the full configured set when the switch is off.
3. At most five data definitions enter a selected turn initially. When alternatives exist, one additional control tool accepts a closed group ID. `expand_tools` returns names only. The next SDK step binds up to five more definitions. The same turn-specific registry supports generation and UI streaming. Old conversation parts never grant access.
4. The adapter checks the exposed set again on execution, serializes parallel calls and allows four data reads. A duplicate after schema normalization, a denial, two invalid attempts or the final answer step stops further reads. An unanswerable question needs clarification or an explicit limitation. A new turn rebuilds the selection.
5. The shared input schema, source disclosure rules and CNP protection remain in effect. HTTP paging uses the identity of the current HTTP request. Chat uses strict sign-in, ownership and quota controls. Keep the two paths separate. Never infer authorization from a dataset, a tool name or saved history.

For example, the signed-in user can request `identity` to distinguish a town hall and a county council, `execution` to compare annual spending or `acts` to trace a law into Parliament. The declaration lists every group and companion. A large dataset can have several groups. A task needing two different expansions must be split or clarified.

### Purchases and payments

A supplier's direct acquisitions, awarded contracts and PNRR cash payments answer different questions. The adaptive selector ignores a payment mention immediately after “not” or “excluding” in English and “nu” or “fără” in Romanian. The complete question still reaches the model. A separate affirmative payment mention still contributes to selection. Explicit datasets, expansion permissions and the public MCP catalog are unchanged. This narrow rule does not interpret longer negations or decide what the records prove.

The [offline regression](../../tests/unit/agent/procurement-routing.test.ts) covers both languages. Four of eight purchase questions initially exposed PNRR tools. After the change, all eight exposed the purchase list without PNRR tools. Positive payment, award and joint requests retained their expected routes. The existing 50 paired questions across three profiles gave the same 300 selections before and after in both 120- and 122-tool fixtures.

There is a context trade-off. In those four changed cases the first five data definitions grew from 6,430 bytes to 9,067–10,557 bytes with the standard configuration, or 9,141–10,815 with both optional searches. The replacement descriptions match ordinary purchase queries and can include general procurement or entity tools. These are compact UTF-8 JSON bytes from `tools/list`, excluding the expansion control. The check measures exposure only. Model input tokens, actual calls and answer quality remain unmeasured for this routing change.

### Analytical comparisons

[Five dataset guides and bilingual checks](mcp-analytical-domains.md) cover enterprise control, local election results, statistics, municipal disclosures and NGO statements. The registry lookup and NGO financial profile can be opened in one group. The tax overview remains available separately. A usable route alone cannot establish that the answer is supported.

## Reproduce the checks

Use Node 24 or newer and the pinned pnpm version. Run `pnpm install --frozen-lockfile` in a clean checkout.

| Command                                                                                                                                                                                           | What it verifies                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm eval:mcp`                                                                                                                                                                                   | Builds the real HTTP catalog against local dummy sources. Checks registration, family coverage, first operation, complete plan and one-expansion reachability. Prints a catalog fingerprint and descriptor sizes. |
| `pnpm exec vitest run tests/unit/agent tests/integration/agent tests/unit/shared/mcp-apps-ui.test.ts tests/unit/shared/kernel-mcp-input-schema.test.ts tests/integration/paging-registry.test.ts` | Exercises the actual SDK, turn and auth boundaries, expansion, CNP protections, old history, quotas, widget aliases and paging. The unit and integration suites run under the existing CI jobs.                   |
| `python3 -B -m unittest discover -s scripts/mcp-eval`                                                                                                                                             | Checks the optional simulator and scorer offline, including swapped identities, unsupported citations and private contact requests.                                                                               |
| `pnpm eval:agent-search dev` and `pnpm eval:agent-search prod`                                                                                                                                    | Separate live [citation and page checks](agent-search-evals.md). Run each after its corresponding deployment.                                                                                                     |

The full fixture has 123 definitions, including two optional legacy procurement searches. The standard configuration has 121. The [single-firm participation summary](mcp-pnrr-participation.md) uses the existing PNRR group and keeps the initial limit at five. A new registration without a group fails the parity check. At least 95% of first operations in each language must be present in five candidates. All plans must be available within one expansion. The expansion metric assumes the right group is chosen. It is an upper bound on discoverability.

The development set has 50 paired questions. A second set adds 12 paired scenarios. Four additional metadata pairs are reported separately as regression cases. The [manual challenges](../../tests/fixtures/mcp-eval/challenges.ts) cover one disclosure, period, denominator or interpretation trap per dataset. Keep translations together. Rerunning these after tuning measures regression. Add genuinely new scenarios for each later experiment.

### Finding individual tools

The [naming and description guide](mcp-tool-metadata.md) covers the four-tool pilot, the difference between names and titles, and the optional model checks for prompts and resources. The catalog report checks identifier syntax and shows the five largest descriptions. Their byte counts help choose what to investigate.

The [catalog evaluation](mcp-catalog-discovery.md) covers every registered operation. It separates bilingual tool choices, exact argument checks, cited decisions and provider input.

The [seven pairs of questions](../../scripts/mcp-eval/discovery.ts) were written independently without the descriptions. The diagnostic uses names, titles and descriptions, weighting rarer words on a logarithmic scale. It measures vocabulary overlap only. A host may use different search logic.

| Tool                              | Key distinction                         | Original rank (RO / EN) | Revised rank (RO / EN) |
| --------------------------------- | --------------------------------------- | ----------------------- | ---------------------- |
| `search_entities`                 | Town halls and county councils          | absent / 32             | absent / 2             |
| `resolve_reference_filter`        | Public institutions and companies       | absent / 49             | 1 / 2                  |
| `resolve_budget_filter`           | Functional and economic codes           | absent / 14             | absent / 1             |
| `get_budget_entity_snapshot`      | Own execution and funded institutions   | absent / 18             | absent / 19            |
| `get_budget_timeseries`           | One creditor and all creditors          | absent / 9              | absent / 8             |
| `get_entity_snapshot`             | Known amounts and complete totals       | absent / 49             | 1 / 46                 |
| `aggregate_procurement_da_totals` | Counted values and all direct purchases | absent / 7              | 1 / 1                  |

With 122 definitions, seven targets reached the first three results, up from zero. Absent means no shared term. The annual snapshot slipped one place in English. Descriptions shrank by 124 UTF-8 bytes overall. These figures compare with the original descriptors at `1f525c6d`.

The agent initially selected 11 of the 14 target operations in the first five. All were reachable. After adding general town hall, money flow and reporting frequency terms it selected all 14. CI requires all 14 in the initial agent selection and at least seven top-three descriptor matches. These are now regression cases. Use fresh prompts for future estimates of generalization.

After the dev rollout, run `pnpm eval:mcp:live dev`. Repeat with `prod` after promotion. The anonymous check covers the negotiated capabilities, local schema, title and description parity, selection coverage, both prompt languages, evidence guide, all nine widget resources and their content hashes and a text search. In production it also compares the two public catalogs. Run citation checks separately to respect anonymous request limits.

### Optional model trial

These commands spend provider quota. They use macOS, Python 3, sandbox-exec and an installed OpenCode CLI with an existing plan. Run one command at a time from the repository root. CI never needs provider access.

```sh
python3 -B scripts/mcp-eval/opencode.py --model flash
python3 -B scripts/mcp-eval/opencode.py --model glm --case council --repeats 3
```

To reproduce the summary, pipe the trial output into `python3 -B scripts/mcp-eval/summarize.py`, or feed it a saved JSONL run from outside the checkout. For a resumed run, concatenate the original and continuation in order. The summary rejects mixed fingerprints and replacement of scored answers. It reports attempts separately from tool retries and fails for incomplete or failed trials. A catalog request only confirms that OpenCode asked for the list. It cannot prove which tools the model saw. A completion without a matching catalog request fails even on a refusal.

The fixed seed rotates three initial catalogs over English and Romanian. Full uses the standard catalog. Adaptive uses the real local ranker. Explicit supplies the correct dataset in advance. The fixture restricts tools to synthetic evidence. OpenCode uses a fixed listing for each fresh session. The real SDK expansion path is tested separately. The simulator covers selected argument shapes, not the full live schemas. A simulator miss needs diagnosis before changing a handler.

Score the exact amount, unit, year, correct assignment of identifiers, ambiguous registration and refusal without a tool call. Count a citation only when the simulated read returned that source ID. This is a minimum content check. Independently review broader claims, scope and omissions before any general quality conclusion.

- Compare paired initial, peak and cumulative input from finished model steps, including cache reads and writes. Keep output tokens and elapsed time separate. Unknown usage stays null. Serialized bytes measure only data descriptors and exclude the control schema, messages and tool results.
- Record every attempt. A retry in this small fixture is another call to an operation that previously returned no evidence. Runtime interruptions are separate. A failed trial with no tool call, completed step or answer may restart twice. Resume a stopped schedule with `--skip N --resume-fingerprint HASH` only for the same fingerprint and completed prefix. Never rerun a wrong completed answer to replace its score.
- Keep provider logs, private prompts, environment files, identifiers from real conversations, raw answers, screenshots and request bodies out of Git. The runner prints fixed labels and numeric metrics. A failed trial distinguishes no call, missing evidence, missing citation, answer mismatch, privacy call and an interrupted session. Check the synthetic source and scorer before attributing an error to tool selection. The temporary server receives public schemas and invented records. It has no production adapter. The CLI controls its own session retention.

## Change and release process

1. Reproduce the failure in both languages and identify the layer. Missing candidate, confusing description, invalid arguments, wrong data and unsupported claim require different fixes.
2. Add a minimal test and a confusable neighbor. Optimize one tool at a time in its source module. Preserve identifiers, protected fields, exact decimals, reporting period, source references and resource bindings. Recheck every dataset and compare before and after.
3. Keep the automatic path opt-in until fresh comparisons show no supported-answer regression, zero disclosure or access failures and substantially lower whole-turn input. Check retries and tail latency. A small successful sample cannot establish non-inferiority. Test native deferral separately on each host.
4. Review the diff and run the server gates. Verify the dev pin, running digest, public MCP initialization, reads, guide, prompts, widgets and live citations before promoting the exact tested pin. Repeat smoke checks in production. Keep the previous digest available.
5. For rollback, disable automatic selection and omit the dataset field to use the full registry. Revert any public descriptor or guide change independently through the normal dev build and verified pin flow. Never roll back source permissions, privacy or paging to recover tool access.
