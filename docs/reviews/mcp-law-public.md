# Publication and parliamentary evidence

The [passage holdout](mcp-law-holdout.md) asks for exact provisions. A separate paired experiment uses only facts reachable for all three laws, with a positive vote control for one. It compares a combined question to two successive questions in the same conversation.

## Public observations

On 25 December 2026 the anonymous public MCP endpoint at `https://api.transparenta.eu/api/v1/mcp` returned the following records. The [projections](../../tests/fixtures/mcp-eval/law-captures.json) keep public law and dossier identifiers, edition evidence, outline entries, reference keys and aggregate votes. No raw search responses, account information, provider logs or private session IDs belong in Git.

| Act                                                         | Document | Gazette issue and date | Chamber and Senate files | Final vote returned                                          |
| ----------------------------------------------------------- | -------- | ---------------------- | ------------------------ | ------------------------------------------------------------ |
| [143/2012](https://transparenta.eu/legislation/acts/42008)  | f1277    | 517, 26 July 2012      | PL-x 55/2012, L5/2012    | None linked                                                  |
| [300/2013](https://transparenta.eu/legislation/acts/52342)  | f216239  | 772, 11 December 2013  | PL-x 335/2013, L308/2013 | Senate, 30 September 2013, 109 for, 3 against, 0 abstentions |
| [267/2006](https://transparenta.eu/legislation/acts/209228) | f46143   | 595, 10 July 2006      | PL-x 401/2006, L472/2006 | None linked                                                  |

Each canonical document's `publicationRaw` agrees with its archived header. The legacy Gazette summary showed `actDate` on all three records. These are different dates. The original edition and its status cannot certify current consolidated wording. All-role lineage reads confirmed the same linked vote set. A missing link establishes nothing about whether a chamber voted. The [Senate dossier](https://www.senat.ro/legis/lista.aspx?an_cls=2013&nr_cls=L308) is separate from the returned vote tally. The tally is an MCP observation, without independent ballot verification.

Use `get_legal_act` with `Legea NUMBER/YEAR`, then use its returned act ID for publications, outgoing links and lineage. Check both the default roles and `roles: ["all"]` with `includeBallots: true`. For search compare bare `Legea` and `Law` citations. Romanian matched the intended act first in 3/3 cases. English direct lookup returned no match in 3/3. English search ranked the target fifth, fourth and fourth respectively.

For passage discovery we tried law-specific section searches and then quoted phrases with the year and instrument filter. Each verified node was read with the returned document and path.

- Law 143, “Articolul 9 se modifică” and 119/2011 found the replacement wording in r9. The outgoing approval reference did not give the cited issue in the target name.
- Law 300, “La articolul 5 alineatul (3), litera b)” and 302/2004 missed the requested point. An outgoing reference did supply the republication details. Other articles cannot establish Article II.
- Law 267, “stat trimiţător înseamnă România” found two matching passages in r23 and r41. These are separate locations. In that study the node call returned a locator alone. That remains the default.

These bounded queries do not measure exhaustive search recall. No index change follows from a single miss.

## What was measured

The [runner](../../scripts/mcp-eval/law_pilot.py) uses six local MCP operations with the [candidate handlers and projected data](../../scripts/mcp-eval/law-captures.ts). The standard production checks remain outside this offline test. Search models the exact identifier route only. Unknown retrieval paths produce a replay gap. The fixture has no independent issue detail lookup. Publication dates remain available in the act card. The local handler adds a vote reader URL to the captured vote. The production response at capture time lacked that URL. This is a replay of selected evidence, not a byte-for-byte production response.

GLM 5.4 High and DeepSeek Flash each receive Romanian and English questions for three acts. The combined turn allows four calls and 120 words. The staged turns allow two calls and 60 words each, with the original session ID verified on continuation. The second question does not supply the law or act ID. Both arms use identical task wording. Measure attempts beyond budget separately from returned evidence.

Review both parts independently. Require the printed issue and publication date, original edition and limits on current wording, both file numbers with years, correct attribution and qualified vote evidence. Require source URLs returned for the relevant law. A positive tally needs its vote link. Never accept a missing link as proof that no vote occurred. A first-turn omission remains a miss even if the second answer supplies the fact.

The [review helper](../../scripts/mcp-eval/law_review.py) checks matching IDs, vote availability and URL membership. Read each answer for claim support separately. A tool hit, URL or model-reported confidence cannot establish correctness by itself. Report dropped pairs and partial sessions. Compare completed pairs with no missing fixture routes. Count the largest input step as peak and sum inputs including cache across steps as cumulative. Neither is serialized catalog size.

## First paired run, 25 December 2026

**Keep follow-ups optional.** Of 12 pairs, seven finished both arms without a replay gap. Two pairs passed only with a follow-up, two passed both ways and three passed neither way. Both extra passes were in Romanian. The two comparable English pairs showed no gain. Every comparable answer for Law 143 failed at least one check. The sample is too small to choose a default.

| Comparable sessions per arm              |   Combined |  Two turns |
| ---------------------------------------- | ---------: | ---------: |
| All claims and links supported           |        2/7 |        4/7 |
| Correct card in time / correct lineage   |      6 / 6 |      6 / 7 |
| Printed issue and date                   |          6 |          6 |
| Edition and limits                       |          4 |          6 |
| Chamber and Senate files                 |          6 |          7 |
| Vote and coverage claims                 |          5 |          6 |
| Claim-level citations                    |          3 |          4 |
| Calls total / retries / blocked attempts | 23 / 0 / 0 | 21 / 0 / 0 |
| Median peak input tokens                 |      5,807 |      6,396 |
| Median cumulative input tokens           |     14,178 |     25,090 |
| Median output tokens                     |        437 |        473 |
| Median elapsed seconds                   |       54.4 |       62.6 |

| Pair group  | Pairs retained of three | Fully supported combined | Fully supported staged |
| ----------- | ----------------------: | -----------------------: | ---------------------: |
| Flash RO    |                       2 |                        0 |                      1 |
| GLM High RO |                       3 |                        1 |                      2 |
| Flash EN    |                       2 |                        1 |                      1 |
| GLM High EN |                       0 |                        — |                      — |

The 24 OpenCode sessions used GLM 5.4 High and DeepSeek V4.1 Flash. Each arm finished 11/12. Two Flash sessions stopped after calls, one in each arm. Nine sessions resumed a turn after zero model steps in that turn, retaining the same session and bundle. Repeated prompts and machine load may affect timings and token counts. Metrics use the final attempts. Retry counts describe tool calls, separate from launcher failures. Across the 22 completions there was one blocked extra call. Five completions hit missing replay routes (four incoming-reference requests and one search). These exclude four pairs, one already lost to interruption. GLM's two Romanian first responses for 143/2012 described plans without calling a tool. Both count as misses, even though the follow-up recovered the law. Tool visibility at generation time remains uncertain.

Opus 5.6 xhigh helped narrow the questions and equalize the budgets. Review used five manual yes/no judgments plus evidence checks. Troubleshooting exposed some assignments. Scoring was tightened after Neon High review, so this is exploratory and partially unmasked. A dossier citation must point to a matching parliamentary file. The Gazette heading alone cannot establish the version. An amendment reference does not prove a specific number of changes. Dense vote coverage from about 2016 does not establish a hard cutoff. The linked 2013 vote is a counterexample. There is only one positive vote case.

The frozen run used bundle SHA-256 `4f8f4f1e75f06bd6baeef600724ed07b2b40e7ad5f05954770b763b7efa0d4e3`. It predates the English exact-citation fix. A bare English identifier could be an empty lookup while another variant could be a replay gap. The current build routes both through exact lookup. Tests require the same IDs for all three laws in both languages and prevent shortcuts for additional constraints. No post-fix model gain has been measured. The original passage holdout remains separate.

## Reproduce

Run the offline checks from the server root. With fresh provider approval, run the second block serially on macOS with configured OpenCode accounts and an empty private output directory outside Git. It runs the current build. Keep raw answers, private labels and provider records out of Git.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval -p 'test_law*.py'
node_modules/.bin/vitest run tests/unit/legal/{citation,mcp-links,v2-mcp-links,v2-search}.test.ts
```

```sh
out=$(mktemp -d)
python3 -B scripts/mcp-eval/law_pilot.py --private-output "$out" --sessions {0..23}
python3 -B scripts/mcp-eval/law_review.py "$out" > "$out/answers.jsonl"
# Review the answers and record judgments before unmasking.
python3 -B scripts/mcp-eval/law_review.py "$out" --labels "$out/labels.json" > "$out/metrics.jsonl"
```

Use one JSON object in `labels.json` keyed by packet key. Each value holds booleans for `publication`, `edition`, `files`, `votes` and `citations`. Keep omissions false. Group eligible rows by `split`, sum successes and calls, and take medians of token and time fields. Report incomplete and uncovered sessions separately. The runner stops on an interruption. Preserve the file and continue only unstarted slots. Never silently replace a session.

Before another paired run, add observed incoming references and search routes, verify both models receive the tools, freeze the scoring rules and use fresh laws in both languages. Continue to offer one-turn use. If exact English lookup regresses, revert its narrow parser change and tests together. The replay is opt-in and does not change the hosted tool list.

## Verify wording in a named edition

For a matching section in `search_legal_acts`, keep the exact `documentId` and `nodePath` together. Article numbers can repeat in annexes. The search snippet may omit a deadline, exception or qualification. In `get_legal_node` the argument is named `path`. For example, for the invented document in the [database test](../../tests/integration/legal/legal-v2.pg.test.ts) the request is

```json
{ "documentId": "f9711", "path": "a4", "includeText": true }
```

When a reader knows the article number, `get_legal_node` accepts that number in place of `path` on an exact `f` form. A string preserves a number such as `5^1`. The following requests use the same test document.

```json
{ "documentId": "f9711", "articleNumber": 4 }
```

```json
{ "documentId": "f9711", "articleNumber": 4, "paragraphNumber": 1, "includeText": true }
```

- **Find the article.** A number alone returns up to five parsed matches. `matchCount` includes matches beyond the page. A repeated number can refer to an annex. `unparsedArticles` counts articles excluded for uncertain numbering. A missing match leaves absence unproved. A null path has no unique reader link.
- **Find the paragraph.** `paragraphNumber` selects a numbered _alineat_ under the article, using the printed number. An explicit article path also works. Automatic selection by article number requires one usable match and no unresolved article numbers. If the paragraph cannot be resolved, `meta.paragraphStatus` is `not_resolved`. Any remaining candidates describe articles only. When text was requested and no single article can be selected, `meta.textStatus` is `no_unique_article`.
- **Check the evidence.** With `meta.locatorStatus` set to `paragraph`, the link points to a parser-assigned position. It may fall inside quoted amendment text. Check the surrounding article before attributing the paragraph to that law. `meta.textStatus` distinguishes `not_requested` and `unavailable` from `public_paragraph` and `public_article`. An edition link without a node identifies only the document.
- A successful text read carries `items[0].text`, the selected form and version in `meta.edition`, a public generation identifier and a reader link for the exact form and path. The portal URL can lead to a later capture. Visible names may be masked. Do not treat a replacement as a verbatim quotation.
- For a numbered paragraph with `includeText: true`, another paragraph in the same short article may mention its number. When both readings pass the existing checks and fit within 2,000 UTF-16 code units together, `meta.article.text` can include the complete article alongside `meta.article.link`. The top-level link and `items[0].text` still identify the requested paragraph. Cite the article for a qualification found elsewhere in it.
- The reader recognizes `alin. (2)` with different capitalization or spacing and skips common references to another article such as `art. 9 alin. (2)`. A chain of references can still bring in extra context. Wording such as “the preceding paragraph” may be missed. Neither the presence nor the absence of this context establishes the rule's scope.
- Text requires a structured public v2 form with one readable whole unit and one chunk up to 256 KiB. The returned article or paragraph is limited to 2,000 UTF-16 code units. A paragraph also needs a verified direct child and safe surrounding article up to 8,000 units. Larger documents may still have a public outline link. A hidden provision, graphic, editorial strike, identity mask, failed content check or insufficient visibility can preclude text. An article is never shortened to fit.
- `exact_form_required` means that the supplied ID does not pin a form. A legacy page number can resolve differently later. `unsupported_source` means the assembly lacks the v2 reader. `unavailable` gives no private reason. None proves the provision absent. Calling without `includeText` still supplies the ordinary locator where available. Unknown arguments such as `asOf` are rejected.
- This is evidence for one edition as read. Consolidations can be unofficial. It does not establish when the wording took effect, that it currently applies, or that a checklist of amendments is complete.

**RO** · În forma indicată, de când curge termenul? Citează excepția în întregime și arată forma, articolul și sursa. Dacă textul nu este verificabil, spune ce lipsește.

**EN** · In the specified edition, when does the period start? Quote the whole exception. Identify the edition, provision and source. If the wording is unavailable, state the gap.

See [article controls](../../tests/unit/legal/article-text.test.ts) for coverage of text boundaries, masking, withheld readings and the distinct response paths. A user can ask where a provision is without requesting its text.
