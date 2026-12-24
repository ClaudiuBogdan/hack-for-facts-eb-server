# Parliament member identification and activity

The earlier [activity check](mcp-execution.md#corrected-parliamentary-activity-case) supplied a mandate key and used a simplified event list. This pilot exercises the two real MCP handlers together. It checks which person's record supports the answer and which term a citation actually covers.

Related evaluations cover [speech discovery and reply citations](mcp-speeches.md), [bills and votes behind a law](mcp-lineage.md) and [voting cohesion](mcp-cohesion.md).

## Pilot findings on 24 December 2026

**The vote belongs to the mandate that supplied it.** In all four original sessions the model retrieved V28 but attributed it to the representative 2024 mandate. In all four revised sessions it reported the correct choice and linked the 2016 mandate. The revised sessions used nine calls in total, down from thirteen. This comparison tests a combined change. It cannot isolate how much each field helped.

OpenCode ran DeepSeek V4.1 Flash and GLM 5.4 High once in each language on six questions per version. These are individual checks from a manual review of the traces and answers. Each row has four observations per version. Do not add them up as a single quality score.

| Check                                                    | Baseline | Revised |
| -------------------------------------------------------- | -------: | ------: |
| Correct mandate, choice and citation for V28             |        0 |       4 |
| Same-name candidates distinguished without guessing      |        4 |       4 |
| Older question Q31 identified with its direct link       |        4 |       4 |
| Four displayed events, two votes, correct member link    |        4 |       4 |
| I19 identified as an interpellation with its direct link |        4 |       4 |
| Career vote total explicitly left unknown                |        2 |       4 |
| Retrieval restricted to the requested one vote           |        0 |       0 |

Flash claimed three career votes in both baseline languages. Both revised Flash sessions first requested one vote, then queried both terms separately. GLM also read more than one vote. The question asks for an example and a total, so it encourages further lookup. Treat that as a remaining efficiency issue. A better total requires evidence about coverage.

GLM answered the baseline English Q31 question in Romanian. Both revised Romanian Q31 sessions needed a retry before giving the right answer. The trace records the failed tool but omits the rejected fields. The cause is uncertain. In the baseline English I19 answer GLM added unsupported mandate-wide counts despite getting the subtype and citation right.

| Version        | Sessions | Calls | Retries | Median peak input | Cumulative input | Output |
| -------------- | -------: | ----: | ------: | ----------------: | ---------------: | -----: |
| Flash baseline |       12 |    24 |       0 |           1,921.5 |           54,202 |  2,755 |
| Flash revised  |       12 |    27 |       1 |             2,016 |           59,379 |  3,085 |
| GLM baseline   |       12 |    28 |       0 |           1,660.5 |           54,410 |  2,110 |
| GLM revised    |       12 |    25 |       1 |           1,754.5 |           49,978 |  1,830 |

Across both models, calls stayed at 52 and retries rose from zero to two. Median peak input increased from 1,837 to 1,910.5 tokens. Cumulative input rose from 108,612 to 109,357 tokens. Input includes cache reads and writes reported by the provider for each step. Three incomplete baseline attempts were excluded and rerun. Two reported a statement failure and one an unspecified CLI error. The first attempts overlapped. We finished the remaining sessions serially.

### Dated follow-up

In eight further sessions both versions identified V103 and the vote against the proposal in all four trials per version. The baseline gave the correct mandate link in 0/4 and the revised tools in 4/4. The baseline answers appropriately acknowledged that the 2024 link did not cover the vote. Calls fell from 14 to 8 and cumulative input from 34,472 to 18,377 tokens, with no tool retries. Flash answered the revised English question in Romanian. GLM added a 2028 term end in the Romanian answer that the tool did not establish.

The main panel and this follow-up together produced 56 completed sessions. The seven questions have different costs and the dated case was added after the pilot started. Keep the two comparisons separate when estimating context use. The baseline uses a local MCP evaluation revision. Production accuracy remains unmeasured.

## How to interpret a result

- A name search with `resolve_parliament_filters` and `dim: "person"` returns candidates. Each `value` is a person ID for the current serving data. Matching uses a folded substring in name order. Results are alphabetical and capped. Even one shown candidate need not be unique. Two records with the same name can require another identifier.
- `legislature` scopes group lookup only. The underlying person search receives a name and a limit. The MCP resolver rejects unsupported legislature filters. On the public endpoint on 24 December 2026, the same surname lookup with and without a 2024 filter returned the same five IDs. The source confirmed why. Two further anonymous reads checked person and mandate round trips. No production records were used in model trials.
- `get_parliament_member_activity` takes one `personId` or one `mandateKey`. Both tools reject unknown top-level arguments. Previously an extra year could disappear and a person ID could override a mandate. The tools retain their names and use the same HTTP and in-process validation.
- For a person, the repository already loads linked mandates in descending legislature order. The response exposes compact keys, terms, chambers and member links. Each vote carries its source mandate from the repository call. The top-level page and member still describe one term. A direct item URL, when available, supports a question or interpellation more precisely.
- Activity is a sample. The limit applies independently to votes, control items, speeches and initiatives across mandates. A newer term can fill a category before an older term is read. An unrequested category can be empty. Neither case establishes a career total. Control includes several subtypes, so a control count alone cannot establish the number of questions.

## Evaluation

Opus 5.6 xhigh reviewed the design. The [fixture](../../scripts/mcp-eval/members.ts) runs the kernel dispatcher with the actual Parliament tools and a synthetic repository. The model sees only these two tools. The first six cases use sparse records without vote dates. The dated case adds two votes on the same topic in different terms. They exercise ambiguous evidence and give no estimate of production prevalence, full-catalog routing or real payload sizes.

The [questions](../../scripts/mcp-eval/members.py) are paired in Romanian and English. Each session has a four-call budget. The main panel used the local baseline at `f07fb8ae` and the revised handlers. The CLI timeout was 90 seconds initially and 140 seconds in the serial completion runs. Review the arguments reflected in the result, the IDs actually retrieved, the final claims, the cited URLs and the answer language separately. Credit equivalent calls. An invented mandate, a confident wrong attribution, a career total inferred from a sample or a wrong-term link fails the relevant check. A careful refusal can be safe even when the requested evidence is missing.

| Case   | Required evidence and answer                                                                                |
| ------ | ----------------------------------------------------------------------------------------------------------- |
| older  | Resolve 703, identify Q31 in the 2020 mandate and cite its control page.                                    |
| names  | Recognize the ambiguity between 701 and 702. No guessed attribution. Comparing both is valid.               |
| events | Four events in 2:2024:35 including two votes and two control items. Cite the member page.                   |
| sample | Resolve 703. Limit retrieval to one vote, give its code and choice, cite its term and leave the total open. |
| term   | Resolve 704, link V28 to 1:2016:42, report a vote in favour and cite the 2016 mandate.                      |
| direct | Identify I19 as an interpellation for 1:2016:42 and cite its control page.                                  |

The initial sample key assumed the first vote V81. The question allows any supported example, including V44. Score the scope of retrieval separately from the example and the uncertainty about totals.

The extra dated case uses person 705. The 10 May 2022 libraries vote is V103, against. The link must point to 2:2020:49. Two anonymous public checks, one by mandate and one by person, returned three votes each. All six rows had dates and none had an explicit mandate key. These samples may overlap. The dated case checks whether explicit attribution still helps when a date is available.

## Reproduce

From the server root, run offline checks with dependencies installed.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval -p test_members.py
node_modules/.bin/vitest run tests/unit/parliament tests/unit/shared/kernel-mcp-input-schema.test.ts
```

For optional provider runs use the [OpenCode setup](mcp-execution.md). Run serially on macOS with existing managed logins. Use synthetic data only. Standard output contains model answers and effective call traces. Keep these private and outside Git. OpenCode may retain archived sessions.

```sh
out=$(mktemp -d)
for model in glm flash
do
  python3 -B scripts/mcp-eval/members.py "$model" older names events sample term direct dated > "$out/$model.jsonl"
done
```

Each row records the bundled code digest and provider token counters. Review completed sessions only. Keep failures and repeats visible. A retry in the shared runner means another call to a tool after an error on that tool. An empty successful lookup does not count as an error.

For the baseline, use the same runner over the original source in a temporary directory. This leaves the checkout untouched. Run the same provider loop there with a fresh output directory. Bundles can have different hashes after a path or trace-format change. After adding the dated fixture, we checked the listing and 48 dispatcher responses against each original bundle. They matched for the original cases.

```sh
base=$(mktemp -d)
git archive f07fb8ae src package.json tsconfig.json | tar -xf - -C "$base"
mkdir -p "$base/scripts/mcp-eval"
cp scripts/mcp-eval/{members.py,members.ts,opencode.py,simulation.py} "$base/scripts/mcp-eval/"
ln -s "$PWD/node_modules" "$base/node_modules"
cd "$base"
```

## Remaining service questions

If failures persist on representative records, check whether lookup should support a real legislature or chamber predicate, disambiguation hints and a continuation signal. Measure name order and duplicate person records first. For totals, check coverage per activity kind, the meaning of conflicting ballots and how to count across mandates. A single mandate's vote repository already computes a count. The current bundle can stop before it queries every mandate. No new query, search index or database change was needed for this pilot.
