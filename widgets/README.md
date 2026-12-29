# Transparenta.eu MCP Apps

These views are optional. A client that supports MCP Apps discovers the HTML address on the tool and loads it through `resources/read`. An ordinary MCP client receives the same text and structured evidence. A card cannot grant access. The server applies the normal policy on every call, including a map drill-down.

## Which questions benefit from a view?

| Tool                                 | Reader action                                                                                            | Limit to keep visible                                                                                                                   |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `compare_ins_population`             | Compare counties, choose a county, then inspect its localities. Search the table by name or code.        | Registered domicile on 1 January. A gap or a zero base has no percentage.                                                               |
| `compare_budget_lines`               | Switch between signed changes and the two reported amounts. Open a code for exact figures.               | Net change covers all matched codes, even when only some are listed. Different reporting cutoffs block the comparison.                  |
| `aggregate_budget_by_classification` | Compare category shares or amounts. Open a row for its exact amount and code.                            | Grouped views use only returned rows. The total mode covers all matching lines. Signed corrections and missing amounts suppress shares. |
| `rank_budget_entities`               | Read the ordered rows, expand a row and inspect its unit.                                                | Per-person modes use `perCapita`. The denominator year is unavailable. A missing ranking link stays absent.                             |
| `get_budget_timeseries`              | Compare observed points and open the exact table.                                                        | Gaps stay open. The site link, when available, refers to the last returned period.                                                      |
| `get_pnrr_project_history`           | Use `view: "progress"` to compare physical and financial readings. The default history shows dated rows. | Capture dates can differ from work dates. Financial progress does not establish payment.                                                |
| `get_legal_act_links`                | Group incoming sources or outgoing domestic targets and inspect the references.                          | A page may be incomplete. References, identified acts and substantive changes are different counts.                                     |
| `search_entities`                    | Distinguish similar names by type, identifier and county.                                                | An unavailable search or incomplete source cannot establish absence.                                                                    |
| `get_entity_snapshot`                | Inspect flows by direction and kind and review source availability.                                      | Keep payment, contract and commitment values separate. A partial sum is labeled.                                                        |

A shared procurement ceiling cannot establish a supplier payment. Keep that answer in text. The other data tools retain their ordinary output unless the owning module explicitly declares a view.

## Population comparison

“Cum s-a schimbat populația după domiciliu în fiecare județ între 2021 și 2026?” and “How did registered domicile counts change across counties from 2021 to 2026?” use one bounded operation.

```json
{ "fromYear": 2021, "toYear": 2026 }
```

Pass `"countyCode": "CJ"` to request Cluj localities directly. A card following a national result passes the original years, the selected code and `expectedRevision` copied from `meta.revisionId`. A stale release, inconsistent parent, refusal or failed request leaves the previous selection intact. Changing the selection invalidates an older pending reply. Search, sorting, local pagination, theme changes and returning to the national view need no reads. Hosts without follow-up support can issue the county request in chat.

- The INS module uses one read-only snapshot, the existing POP107D publication admission and one batch of series for the parent and up to 128 areas. The two years are exact, with all ages and both sexes in persons. The separately published parent never comes from summing displayed rows.
- A row has `code`, `name`, `before`, `after` and `changePct`. Counts are decimal strings or null. A positive starting count and a known ending count support `100 × (after − before) / before`. The tool returns up to eight significant digits. Color bands use the unrounded ratio derived from the exact counts.
- `meta.returned` counts areas, `paired` counts complete pairs and `zeroBase` counts pairs starting at zero. Missing or ambiguous source cells remain null. Percentages use thresholds of 2% and 5% in both directions. Zero is neutral. Hatching denotes a missing rate. Bucharest is one statistical municipality for this measure.
- The evidence link opens the dataset. A current boundary does not reconstruct historical administrative boundaries. Unknown outlines leave the rows available in a table. Changed publication pins require the existing INS admission process.

## Build and test

The host chooses each sandbox origin. The cards use no external network resources and need no persistent origin. Claude rejects a website URL in `_meta.ui.domain`. The [ChatGPT compatibility field](https://developers.openai.com/plugins/reference) `openai/widgetDomain` retains the website origin for link handling. Check native host rendering and submission validation separately.

Use the repository's installed dependencies. The widget build updates the checked-in bundles and their content hashes. Keep previous shipped addresses in the resource declarations so a cached descriptor can still be fetched. Preserve the existing tool IDs and both host metadata aliases.

```sh
pnpm widgets:build
pnpm typecheck
pnpm exec vitest run tests/unit/ins-native/mcp-population.test.ts tests/unit/budget/ranking-filter-contract.test.ts tests/unit/legal/mcp-links.test.ts tests/unit/shared/mcp-apps-ui.test.ts tests/unit/shared/mcp-optional-surfaces.test.ts tests/integration/agent/mcp-selection.test.ts
pnpm eval:mcp
node --import tsx scripts/mcp-eval/optional-surfaces.ts
node --import tsx scripts/mcp-eval/check-execution.ts
```

The [browser smoke test](test/smoke.mjs) uses a caller-supplied Playwright installation with Chromium. From the server root, pass the path to a project containing Playwright. An optional second argument selects a Chromium executable.

```sh
node --import tsx widgets/test/smoke.mjs /path/to/project-with-playwright
```

The test obtains the actual generated documents from a local fixture app. Its SDK bridge delivers synthetic results in sandboxed iframes. Link requests are intercepted. The test exercises tool refusal, navigation, stale replies, mismatched data, keyboard interaction, locale, missing values, progress and page scope. It needs no model account. The separate execution checker verifies argument acceptance against dummy backends and does not measure source availability.

The regular build reads checked-in geometry only. To reproduce the outlines, use a client clone containing commit `62f34d1c972bb96f2c8c9d3c6094e1eea3932b35`.

```sh
python3 scripts/prepare-widget-map.py /path/to/hack-for-facts-eb-client
pnpm widgets:build
```

Boundaries are simplified from [ANCPI via geo-spatial.org](https://geo-spatial.org/vechi/download/romania-seturi-vectoriale) under [OGL-ROU 1.0](https://data.gov.ro/base/images/logoinst/OGL-ROU-1.0.pdf). The asset contains drawing paths and geographic identifiers. Population observations travel only in the tool result.

## Before release

1. Rebuild and check the hash of each registered resource. Compare text and structured results and verify that gated errors contain no data. Keep geometry and HTML out of model-facing tool results.
2. On an authorized dev deployment, compare two exact dates with `get_ins_series`. Include national, county, locality and Bucharest figures. Check missing years and an outdated publication. Confirm whether the deployment has all three optional source modules enabled.
3. In separate fresh ChatGPT and Claude sessions, check inline rendering, mobile width, keyboard navigation, light and dark themes, source opening and the county follow-up. Verify an ordinary text-only client independently. Record SDK test results separately from hosted behavior. Record serialized bytes separately from any inference-token reports.
4. To roll back, restore the prior implementation, registration and generated assets together. Retain the previous address mappings where compatible and refresh discovery. A host may retain an already cached iframe until a fresh result is opened.
