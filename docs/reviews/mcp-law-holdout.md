# Held-out law investigations

**Keep the original passage questions out of the model score.** All three archived laws passed source verification. The [public capture pilot](mcp-law-public.md) tests edition, publication and parliamentary evidence on these laws separately. The original fictional fixtures still supply evidence for **0 of 3** real laws. Three laws test whether splitting a question helps an agent preserve the exact provision, edition limits, publication and adoption evidence. Law 98/2016 was excluded because it already appeared in routing questions. Keep the candidate descriptions experimental.

## Evidence key

The [fixture](../../tests/fixtures/mcp-eval/law-holdout.json) records the source pages, dates, anchors and checksums. The [verifier](../../scripts/mcp-eval/law_holdout.py) reads pinned, locally archived pages from the scrapper repository. It checks the compressed bytes against the original snapshot, the law and issue headers, the parent and child spans, the cited act and the adoption statement. These checks cover what the archived pages show. Live availability and present legal effect are outside the test.

| Source                                                                                                                                                                                               | First answer                                                                                                          | Follow-up evidence                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| [Law 143/2012](https://legislatie.just.ro/Public/DetaliiDocumentAfis/139986#id_parA19)                                                                                                               | Point 2 of the sole article replaces Article 9 of Emergency Ordinance 119/2011.                                       | The law appeared in issue 517 on 26 July 2012. Its reference to issue 929 of 28 December 2011 concerns the ordinance.  |
| [Law 300/2013](https://legislatie.just.ro/Public/DetaliiDocumentAfis/153510#id_pctA1569)                                                                                                             | Article II point 1 changes Article 5(3)(b) of Law 302/2004.                                                           | Issue 772 of 11 December 2013 carried Law 300. Issue 377 of 31 May 2011 is the cited republication of Law 302.         |
| [Law 267/2006, first occurrence](https://legislatie.just.ro/Public/DetaliiDocumentAfis/73312#id_litA41) · [second occurrence](https://legislatie.just.ro/Public/DetaliiDocumentAfis/73312#id_litA88) | Both annex passages at point 1(d) identify Romania as the sending state. Preserve both locations within the same law. | Issue 595 of 10 July 2006. The agreement date and enactment date are separate. Reject the unrelated ratification vote. |

All three pages state parliamentary adoption. These archived pages alone establish no chamber tally. The separate public lineage capture links a Senate vote to Law 300/2013. The [Senate record for L552/2019](https://www.senat.ro/VoturiPlenDetaliu.aspx?AppID=00C68F3C-9EC0-43A6-9CB0-F30C4ABF8144&Data=2019-12-09) records 90 for, zero against and zero abstentions on a different ratification bill. A correct count or a working URL cannot establish the connection. Preserve the existing [synthetic positive vote control](../../scripts/mcp-eval/test_law_evidence.py) separately.

The records establish published wording only. Require an explicit limit on current consolidation even when the location, status and amendment are right. This catches the Romanian version omission from the [paired pilot](mcp-optional-surfaces.md#paired-description-trial).

## What the replay can prove

The [preflight](../../scripts/mcp-eval/test_law_preflight.py) uses the [same handlers and fake repositories](../../scripts/mcp-eval/law-evidence.ts) as the prior trial. Each law gets five probes per panel. We request the act card by citation, search documents by citation, search sections with the Romanian and English first questions and ask for outgoing references by citation. Each replay stays within four calls. The three panels share the fictional law, so their results are repeated coverage checks.

| Panel          | Act cards | Document hits | RO section hits | EN section hits | Outgoing links |
| -------------- | --------: | ------------: | --------------: | --------------: | -------------: |
| `law-evidence` |       0/3 |           0/3 |             0/3 |             0/3 |            0/3 |
| `law-control`  |       0/3 |           0/3 |             0/3 |             0/3 |            0/3 |
| `law-paths`    |       0/3 |           0/3 |             0/3 |             0/3 |            0/3 |

All 45 calls reached a fixture gap (`unmodeled`, wire code `INVALID_INPUT`). None returned a record or link. The older [record matcher](../../scripts/mcp-eval/legislation_records.py) also matched 0 of the same 15 inputs. These results establish fixture coverage only. They say nothing about live search recall, absence of records or model quality.

| Operation                    | Verified on fictional Law 57/2091 in each panel                                                                                                                | Held-out evidence still missing                                                                                                |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `get_legal_act`              | Act link, `actId`, `canonicalDocumentId` and modified status                                                                                                   | 0/3 identities bound to a verified edition. Status alone cannot establish current wording.                                     |
| `search_legal_acts`          | Two distinct paths. The search URL identifies the result set. Both hits point to the act. The body snippet is null.                                            | 0/4 required passages. Law 267 needs two separate occurrences. No returned wording supports the three findings.                |
| `get_legal_node`             | The body path and document yield a reader URL with `doc` and `nod`, label and range, without text.                                                             | Blocked for all four locations. No verified document and path pair.                                                            |
| `get_legal_act_links`        | Incoming links reach the references section. An outgoing probe on the known fictional act is also unmodeled.                                                   | 0/2 cited acts and quoted issues. An incoming relation cannot establish the target of an amendment.                            |
| `find_act_publications`      | The publication section is linked. `item.issue` is null. A [separate unit fixture](../../tests/unit/legal/mcp-links.test.ts) returns a printed label and date. | Blocked without `actId` for all three laws. Neither `moIssueId` nor `actDate` supplies the printed issue and publication date. |
| `get_parliament_law_lineage` | A linked final vote has its own Chamber of Deputies URL.                                                                                                       | Blocked without `actId`. No adoption passage or linked vote was returned for any of the three. Keep chamber counts unverified. |

The archive proves the four HTML locations, three publication headers, two quoted references and three adoption statements for reviewers. The [v2 reader](../../src/modules/legal/core/v2/forms.ts) accepts a legacy page number as a document reference, but [resolving it](../../src/modules/legal/shell/repo/v2/v2-reads.ts) requires a bound public form. An HTML anchor does not establish a node path. We skipped dependent calls with missing keys. We did not add invented records, fetch linked pages or treat the unrelated Senate vote as visible to the agent.

## Run locally

From the server root, the first command emits six bilingual case-language rows containing only prompts and case indices. The second prints nine panel/law rows and stops for review if coverage changes. The test suites check the replay, reviewer controls and handler contracts. The last command needs the scrapper repository with the pinned objects already present. It disables lazy fetching.

```sh
python3 -B scripts/mcp-eval/law_holdout.py
python3 -B scripts/mcp-eval/test_law_preflight.py
python3 -B -m unittest discover -s scripts/mcp-eval -p 'test_law*.py'
node_modules/.bin/vitest run tests/unit/legal/{mcp-links,v2-mcp-links,v2-forms,v2-outline,v2-search,search-usecase}.test.ts
python3 -B scripts/mcp-eval/law_holdout.py --archive /path/to/hack-for-facts-eb-scrapper
```

The [controls](../../scripts/mcp-eval/test_law_holdout.py) check normalized labels supplied by a reviewer. Map the source behind a returned link to `citedPage`, the chosen law to `page`, and the verified passages to `locations`. Use the fixture’s target label only for a correct finding. Portal page IDs and HTML anchors are reviewer keys. Do not copy them into MCP act IDs or node paths. A missing version limit, cross-law handoff, swapped issue, repeated anchor or invented tally fails independently. A clean label check still requires prose and citation review.

## Original passage experiment, deferred

1. **Unblock evidence before spending.** Obtain authorized, sanitized handler captures for the three laws. Replay them in a separate panel. Require verified law and edition joins, four distinct locations with supporting text, three printed issues and dates, both cited issues with attribution and three adoption statements. Check that the available evidence supports the requested vote uncertainty and the decoy comparison. If a fact remains unreachable, exclude it or narrow the question and freeze a revised rubric before any run. Demonstrate a supported route within each arm’s call budget and real history across turns. Then obtain fresh provider approval.
2. **Freeze one comparison.** Use current public descriptions. Cross three laws, two languages and two models for 12 matched pairs, 24 conversations and 36 user turns. Compare a combined request with the same questions in two turns, preserving actual history. Keep four calls per turn and 120 answer words per investigation, split 60/60 for staged answers. Alternate order within pairs. Never supply the correct ID to rescue a failed handoff.
3. **Score before attribution.** Review masked outputs. Require the first answer and follow-up to pass separately on the same law. Retain every failed first turn in the denominator. Report exact location, version limits, proper attribution, claim-level citations, justified uncertainty and fully supported answers separately. Compare the first four calls as well as total calls, retries, peak and cumulative input, output and elapsed time. The staged arm can use twice the calls, so any improvement may reflect extra budget.
4. **Decide conservatively.** Keep the staged pattern optional unless it improves full support in both languages and both models without new unsupported version or vote claims. Recheck on fresh examples before changing defaults. No provider session has run on these passage questions.
