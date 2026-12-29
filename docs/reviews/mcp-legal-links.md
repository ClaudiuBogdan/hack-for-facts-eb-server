# Legal records and incoming links

## Did the first request contain the tools?

[OpenCode documents a two-second wait](https://opencode.ai/docs/mcp-servers/#timeouts) for the initial tool set. A longer connection timeout does not extend that wait. OpenCode can proceed without a still-starting server. A later `tools/list` is insufficient to establish which tools were in the first model request.

The [local diagnostic](../../scripts/mcp-eval/startup_probe.py) uses a temporary empty profile, the installed macOS CLI and a loopback-only fake provider following the [OpenAI-compatible provider configuration](https://opencode.ai/docs/providers/). The CLI cannot access the normal user profile or make external provider calls. The stub returns a fixed response and records only which Transparenta tools were in its first request. No model or login is required.

| Added handler delay | Automatic handshake | Classic handshake | Prestarted with classic handshake |
| ------------------- | ------------------- | ----------------- | --------------------------------- |
| 0 ms                | Both                | Both              | Both                              |
| 1,350 ms            | Both                | Both              | Both                              |
| 3,100 ms            | Neither             | Neither           | Both                              |

These are single observations on OpenCode v2.6.4 in a repeat with the same macOS sandbox policy for both cold and prestarted handlers. An earlier instrumented run received a tool-list response after the first request had already omitted both tools. Timing varies with load. The local test shows that omission is possible and that preloading can help. It cannot establish the exact payload sent by a live provider client.

The two-tool panel loads the Node handler before starting OpenCode. A private pair of named pipes carries the ordinary MCP protocol. The CLI starts only a local relay with `protocol: legacy`, matching the test dispatcher’s `initialize` support. This keeps the actual handler and tool descriptors intact. The harness stops the child and removes the private directory at the end of the run. There is no change to hosted clients, application endpoints or the normal OpenCode configuration.

## What the two tools can establish

The [card projections](../../tests/fixtures/mcp-eval/amendments.json) and [incoming rows](../../tests/fixtures/mcp-eval/law-links.json) came from anonymous public MCP reads. The links request used the act ID with `direction: "in"`, `relation: ["modifica", "completeaza"]` and `limit: 25`. Each captured page had no next cursor. We kept only relation and public source ID in each row. Neither the order nor the number of these references establishes a count of individual legal changes.

| Record                                                                               | References | Identified source acts | What still needs evidence                                         |
| ------------------------------------------------------------------------------------ | ---------: | ---------------------: | ----------------------------------------------------------------- |
| [98/2016](https://transparenta.eu/legislation/acts/72159#act-references-in-heading)  |         22 |                     20 | Two sources appear twice. A source may change several provisions. |
| [300/2013](https://transparenta.eu/legislation/acts/52342#act-references-in-heading) |          1 |                      1 | One reference cannot prove exactly one change.                    |
| [143/2012](https://transparenta.eu/legislation/acts/42008)                           |          0 |                      0 | An empty result cannot prove unchanged wording.                   |

The pilot supplies `get_legal_act` and `get_legal_act_links`. Both variants use the revised act card and the same public rows. The comparison adds only `distinctSourceActsOnPage` and `referencesWithoutSourceOnPage` to the links metadata. These counts apply to the page after filtering and publication checks. An unidentified source contributes no distinct ID. A partial page cannot establish an all-pages total.

The questions request the record and both incoming relation types explicitly. This tests argument construction, evidence retrieval, interpretation and citations. It does not measure free discovery in the complete catalog. Source text, titles and unrelated graph links are outside the replay. The observed response sizes apply to these projections.

## Decision

**Keep the page counters in the evaluator only.** The models already counted the source IDs correctly whenever they retrieved both records. In one answer the agent still asserted 20 separate changes from 20 sources. Another treated the consolidation date as the end of data coverage. Neither inference follows from the records. More fields in every response would have a cost without demonstrated benefit on the most demanding case.

GLM 5.4 High and DeepSeek V4.1 Flash each answered in Romanian and English on three laws, once per response variant. All 24 sessions ended. Two Flash sessions on the same Romanian prompt made no calls. Both had unusually small initial inputs and emitted text resembling tool calls. The local MCP listed the tools, but there is no provider-side proof of their availability. No sessions were replaced.

Of the remaining 22 sessions, all retrieved and cited both sources. Nine encountered 11 errors marked outside the replay and ultimately retrieved the requested evidence. The original trace lacked enough detail to distinguish all input errors from fixture limitations. The measured Node handler had Node permission restrictions and an isolated environment. The revised runner also applies the macOS sandbox directly to the prestarted handler. Only the local diagnostic was repeated after this change. The follow-up offline tests distinguish failed identifiers, aliases, directions and relation filters without storing raw arguments. They cannot reconstruct missing arguments from the original sessions. The synthetic missing-source control deliberately omits one identity and checks the partial page separately from the whole page.

| Matched outcomes                                                | Existing links | With page counts |
| --------------------------------------------------------------- | -------------: | ---------------: |
| Primary pairs without gaps                                      |              3 |                3 |
| Fully supported in primary pairs                                |            2/3 |              1/3 |
| Calls / retries in primary pairs                                |          6 / 0 |            6 / 0 |
| Serialized MCP bytes in primary pairs                           |         18,376 |           18,792 |
| Median peak input tokens in primary pairs                       |          2,312 |            2,373 |
| Cumulative input including caches in primary pairs              |         12,091 |           10,316 |
| Both records and citations, including recovered pairs           |          11/11 |            11/11 |
| Correct references and distinct IDs, including recovered pairs  |          11/11 |            11/11 |
| Correct limits on individual changes, including recovered pairs |           7/11 |            10/11 |
| Fully supported, including recovered pairs                      |           4/11 |             7/11 |
| Calls / retries, including recovered pairs                      |         29 / 3 |           26 / 2 |
| Serialized MCP bytes, including recovered pairs                 |         58,763 |           58,992 |
| Median peak input tokens, including recovered pairs             |          2,312 |            2,298 |
| Cumulative input including caches, including recovered pairs    |         56,385 |           47,169 |

All three gap-free pairs were Romanian. The recovered comparison includes five Romanian and six English pairs. Support went from 3/5 to 3/5 in Romanian and from 1/6 to 4/6 in English. Flash went from 3/5 to 4/5 and GLM from 1/6 to 3/6. These are overlapping slices. Across all attempts support was 4/12 and 7/12, with 56,996 and 47,782 cumulative input tokens respectively. Differences in call counts and model steps affect cumulative inputs.

The 22-row question had 2/4 supported answers in both variants including recoveries. Both gap-free pairs on that law went from supported to unsupported. The primary evidence is small and the two comparisons point in different directions. The original promotion criterion required improvement on the 22-row case with no new unsupported counts, lost retrieval or lost citations. It was not met.

One reviewer checked the answers with model and revision names hidden. Wording can reveal the variant. The strict review counted an unqualified recommendation to report “no changes recorded” as too broad even if a nearby sentence gave zero references. Accepting four such recommendations as shorthand would give 7/11 and 8/11 including recoveries. The 22-row result and decision would stay the same.

For a subsequent experiment, separate failures to resolve the requested act from attempts to investigate another source act. A missing source in a projection cannot demonstrate a missing source in the API. Verify tool visibility before attributing a skipped call to the model.

## Reproduce

From the server root with dependencies installed, run the offline tests. The startup diagnostic also requires the installed macOS OpenCode CLI at `~/.opencode/bin/opencode`, local IPC and permission to bind a loopback port.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval -p 'test_law_links.py'
python3 -B scripts/mcp-eval/startup_probe.py --modes warm legacy auto --delay 0 3100 1350
```

With provider approval, run the [24 fixed slots](../../scripts/mcp-eval/law_links.py) in a private directory outside the repository. The command uses the existing OpenCode login. Both languages, three laws and two models run once per response variant. Pair order alternates by model, law and language. Never overwrite an attempt or commit raw data.

```sh
python3 -B scripts/mcp-eval/law_links.py --private-output "$out" --run {0..23}
python3 -B scripts/mcp-eval/link_review.py "$out" --packets > "$out/packets.jsonl"
```

Review each packet without model and revision labels. The phrasing can reveal the variant. Keep a private JSON object keyed by packet ID with six Boolean fields. Base the labels on the evidence seen in that run.

- `recordedStatus` reports the status shown, without guaranteeing the current text.
- `references` gives the right reference count without claiming a date window.
- `sources` counts distinct identified source acts within the evidence returned.
- `changes` explicitly explains why the number of individual changes or unchanged wording is unproven. A conflicting headline fails this check.
- `language` uses the requested language.
- `other` covers all other material claims and the relevance of cited evidence.

Local commit `698158a5` preserves the measured handler. Its original bundle has SHA-256 `0c768fa1f49c1dc86cdaa66491e7ae08795c5ecbd6ce48d428b172fefa0292d6`. The scorer verifies the current bundle by default. Add `--original-traces` only for those archived runs.

The [scorer](../../scripts/mcp-eval/link_review.py) checks the requested ID, complete incoming coverage of both relations, source ID multiplicity and the returned links. Require both successful lookups even when the empty graph and the card return the same URL. No-call sessions remain attempts. The primary comparison includes matched finished sessions with at least one attempted tool, no replay gap and no budget violation. A missing evidence path fails full support. For split filters require both complete pages with the correct links. Count the union of public IDs because a source can appear in both. On Law 98 the separate pages have 15 and 7 distinct IDs, with two IDs in common. Adding those counts gives the wrong answer. Report split-only answers separately from both matched comparisons. The secondary view requires both tools to have supplied the evidence in each revision and permits recovered gaps. It was added after examining call counts and before reading answers. A gap cannot establish absence in the live API.

```sh
python3 -B scripts/mcp-eval/link_review.py "$out" --labels "$out/labels.json"
```
