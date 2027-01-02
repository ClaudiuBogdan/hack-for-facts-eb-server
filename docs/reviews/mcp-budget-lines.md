# Budget analysis through MCP

Use one reporting level and an explicit time period. For municipal questions, the reporting institution, principal creditor and the entire municipality can cover different organizations. Adding a principal report to its detailed members can count the same spending twice.

## Find the institution and classification

`resolve_budget_filter` returns the identifiers accepted by budget queries. A complete CUI or CIF, including the RO prefix, identifies an institution. A number inside a school name stays part of the name. Several results can be plausible even when they fit on a page. An exact identity can still have multiple kinds of reports.

Name search returns only public names. A full CUI may still return a masked label. An empty name search cannot establish that the institution does not exist. During a registry outage, both absent and hidden names return the same error. MCP leaves the name out of the returned query and summary. For example, “Nu am putut confirma instituția după nume. Poți furniza codul fiscal?” is appropriate when no public name matched.

For a financial filter, use a complete identifier such as `RO 4305857`. A partial name like “Școala nr. 111” is a search term. Treating its number as a CUI could return another institution’s accounts. In a ranking, an omitted inclusion list leaves the scope open. An empty inclusion list selects no institutions. An empty exclusion removes none. A blank member in either list is invalid.

A snapshot may display only one of several rows by main creditor. Check its summary. For combined annual execution, use the corresponding time series. For one creditor, keep the same creditor filter throughout the comparison.

Functional codes describe purpose and economic codes describe type. Classification names match Romanian words in any order, with or without diacritics. Original labels are preserved. A code can have the same normalized name as another. English questions can use Romanian labels. There is no automatic translation. An empty lookup gives no evidence about expenditure.

| Question                             | Arguments for `resolve_budget_filter`          |
| ------------------------------------ | ---------------------------------------------- |
| Ce instituție are acest cod fiscal?  | `{"dim":"entity","q":"CUI: RO 4305857"}`       |
| Ce cod are „Bunuri și servicii”?     | `{"dim":"economic","q":"bunuri și servicii"}`  |
| Which code covers primary education? | `{"dim":"functional","q":"învățământ primar"}` |

## Whole headings and direct bookings

A catalog lookup can return a padded heading such as `20.00.00`. The hint explains two different requests. The stored code remains available for exact matching.

| Question                                                 | Classification fields                                |
| -------------------------------------------------------- | ---------------------------------------------------- |
| Cât s-a cheltuit pe întregul titlu „Bunuri și servicii”? | `{"economicPrefix":"20","groupBy":"total"}`          |
| Which amounts are booked directly at that title?         | `{"economicCodes":["20.00.00"],"groupBy":"total"}`   |
| Ce cheltuieli acoperă capitolul „Învățământ”?            | `{"functionalPrefix":"65","groupBy":"total"}`        |
| How much is on the chapter code itself?                  | `{"functionalCodes":["65.00.00"],"groupBy":"total"}` |

Keep the institution, year, report type and account category fixed. A prefix includes matching direct entries. Adding the direct amount again would count them twice. An empty exact result cannot establish that the wider family has zero spending. A code such as `20.02.00` may have direct bookings. Exact inputs and prefixes stay literal.

## Annual execution

`aggregate_budget_by_classification` defaults to detailed expense pairs in nominal RON. It accepts a list of exact codes or a prefix per dimension. For example, 65.00.00 selects one exact code whereas the prefix 65 selects the family. A group represents classification lines. It does not identify a transaction.

| Question                                                                       | Arguments                                                                                    |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Care sunt primele cinci destinații ale cheltuielilor Bucureștiului?            | `{"year":2025,"entityCui":"4267117","groupBy":"functional","limit":5}`                       |
| What are the three largest economic codes in Cluj-Napoca’s education spending? | `{"year":2025,"entityCui":"4305857","functionalPrefix":"65","groupBy":"economic","limit":3}` |
| What is the institution's total detailed spending?                             | `{"year":2025,"entityCui":"4305857","groupBy":"total"}`                                      |
| Cât rămâne după eliminarea codurilor de transfer?                              | `{"year":2025,"entityCui":"4305857","groupBy":"total","excludeTransfers":true}`              |

- The aggregate accepts one institution in `entityCui`. Omitting it leaves the institution unrestricted. Blank identifiers and unsupported fields such as `cui`, `entityCuis`, `month` or `countyCodes` are refused to avoid returning a wider total. Explicit annual, total, nominal RON defaults are accepted. Use a separate operation for other units or periods.
- A group minimum is applied to each net sum before sorting and limiting. Missing economic codes remain a separate group. A reported zero remains zero. No matching lines produce a null total.
- `coverage.valueScope` is `returned_buckets` for ranked results. A page can overstate the full amount if negative corrections fall outside it. `groupBy: "total"` returns `matching_lines` over the selection and has no group minimum. Yearly data can end before December.
- Transfers are included by default. Exclusion removes economic prefixes 51.01 and 51.02 for expenses and functional prefixes 36.02.05, 37.02.03, 37.02.04 and 47.02.04 for receipts. This does not identify internal counterparties, consolidate a municipality or determine legal own-source revenue. Report views that cannot remove transfers reject an explicit exclusion.
- The institution link opens the underlying line items. The site groups pairs. A minimum for a functional or economic total cannot be applied to each pair. A minimum that would lose precision cannot be carried either. The response and widget identify those links as before the minimum. The national explorer may clear classification filters and is only a navigation aid.
- National appropriations, consolidated execution and institutional execution have separate units and period conventions. The GraphQL `budgetAggregateByClassification` result keeps its pair shape.

Snapshot, ranking, time series, commitment periods and commitment dashboard report transfers as filed. Those views refuse `excludeTransfers: true`. An omitted, null or false flag leaves the reported scope unchanged.

## Selection checks

The annual snapshot, ranking, execution time series, commitment periods and commitment dashboard reject unknown fields before reading amounts. A failed selection is not evidence that no reports exist. A retry should keep the original scope or explain which condition cannot be met.

- Rankings use lists such as `countyCodes: ["CJ"]` and `entityCuis: ["810001"]`. An empty inclusion matches nothing. `limit` selects the top results. There is no second page on this tool. A zero report without financial lines can be absent from the ranking. Check the series for an individual institution before treating a missing ranking row as an absence of reporting.
- Ranking `currency: "EUR"` selects the existing euro mode for totals or per-person amounts. RON conflicts with euro modes. GDP shares have no currency. When a conversion is unavailable, an unconverted ranking cannot stand in for it.
- A snapshot is annual. Its default year comes from the dataset. One institution's report may end earlier. Snapshots and commitment periods return nominal RON totals. Commitment period filters select reporting endpoints. They do not split payments between months.
- A dashboard's optional `year` can only restate the same single year as both bounds. For a range, `detailYear` selects the breakdown. Dashboard euro modes use EUR and GDP shares ignore currency and inflation options.
- All five tools accept `includeTransfers: true` or null. An inverse flag requesting exclusion fails. An annual transfer exclusion by code is available through the classification aggregate.

Use [the selection tests](../../tests/unit/budget/mcp-reported-scope.test.ts) to check unsupported filters, explicit defaults and query parity. These checks do not measure how often a model selects the right arguments.

## Time series

`get_budget_timeseries` accepts a single `year` or inclusive `yearFrom` and `yearTo` bounds. Either end can be omitted. For example, `{"cui":"4305857","yearFrom":2023,"yearTo":2024,"frequency":"QUARTER","currency":"EUR"}` selects observed quarters in those two years. The link opens the last returned period only. No observation gives an empty series without a link. Missing observations, monetary factors and population can leave gaps. They do not establish zero.

Nominal RON and EUR amounts and their per-resident versions use the existing normalization modes. The separate GDP-share mode has no currency parameter. A contradictory unit, unsupported classification, USD or inflation request is refused on this tool. The GraphQL time series has wider monetary options. Older MCP charts could label USD as RON and omit the price basis, so those options require an end-to-end unit and price-year contract first.

For one monthly or quarterly reporting point, use `period` in the same format as a returned `periodLabel`. It sets the year and frequency. Other dates and frequency, if provided, must match. The existing series reads at most one year's points for this request. A missing point gives no amount or link. If the same query found other periods that year, `meta.otherPeriodsInYear` lists their labels. A reported zero remains zero.

| Question                                                | Arguments for `get_budget_timeseries`                   |
| ------------------------------------------------------- | ------------------------------------------------------- |
| Ce cheltuieli apar în raportarea din februarie 2024?    | `{"cui":"831011","period":"2024-02"}`                   |
| What revenue is reported at the second quarter of 2024? | `{"cui":"831011","period":"2024-Q2","metric":"INCOME"}` |

Monthly and quarterly values already represent changes from the preceding reporting boundary or the beginning of the year. Subtracting the previous point again can give the wrong amount. A gap may extend the movement beyond the named month or quarter. An endpoint alone cannot establish the exact dates covered. For a multi-point result, `meta.linkPeriod` identifies the one period the navigation link opens. It cannot verify a different point. A bounded annual comparison also has `meta.fromLink` when both requested years were observed. GDP shares have no entity-page link.

### How far does an annual figure run?

Annual rows in `get_budget_timeseries` and `rank_budget_entities` can include `annualEvidence`. It describes the execution reports for the same institution, year, report type and creditor selection. The underlying amount and the ranking order stay unchanged.

| Status                | What the row establishes                                                                                                                                               |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source_only`         | Selected sectors have one common cumulative endpoint. `sourceThroughMonth: 6` means reports through June. `amountThroughMonth: null` leaves the amount cutoff unknown. |
| `different_endpoints` | Sector endpoints differ. `earliestMonth` and `latestMonth` are the extremes, with no common cutoff.                                                                    |
| `needs_review`        | A sector lacks one unambiguous final financial report, or a later report is present. The row cannot settle a handover.                                                 |
| `unknown` or absent   | The inventory is unavailable, ambiguous or inconsistent with the summary. The cutoff is unconfirmed.                                                                   |

When available, `annualEvidence.reason` gives the first failed inventory check. `no_matching_periods` means no period matched the scope. `mixed_source_runs` and `repeated_sector_month` indicate conflicting records. `creditor_scope_mismatch` means the creditor sets disagree. `latest_marker_count` and `latest_report_unconfirmed` concern the last report in a sector. None measures missing money. An older response can omit the reason.

With `explainPopulationChange: true`, a withheld split can also return `meta.populationChange.periodEvidence`. `source_month_unverified` leaves the comparison open. `mixed_months_within_year` identifies different sector cutoffs in at least one year. `different_months_between_years` requires two known, unequal cutoffs. The reported totals remain available.

If both years have `no_matching_periods`, `components` stays null. An optional `reportedArithmetic` can still explain the **two recorded totals**. Use `expenseChangeRon`, `populationTermRon` and `perInhabitantTermRon` together with `caution`. Each term is an amount in nominal lei. A negative term offsets an increase. The calculation does not prove complete years, equal coverage or causes.

This case adds one read in the existing snapshot. Both population counts must be direct, final observations from their respective years. Each month needs one matching detailed report, expense lines and monthly summary. Their identifiers, sector, creditor, month and amounts are checked at the grain available in each source. The monthly amounts must add up to the December expense lines and annual summary. Both years need the same single creditor and sector. An expense line of zero counts. A report containing income alone cannot establish zero expenditure.

A missing check leaves the ordinary evidence unchanged. A failed database read returns an error. The links open the selected years. They cannot establish the calculation.

The report inventory and amounts are read in one SQL statement. The inventory must have one build and match the contributing creditors. The annual view has no per-row refresh stamp. Matching keys do not prove that the view and inventory were refreshed together, that every sector filed, or that a December report covers all obligations. Monthly and quarterly values are movements. Their latest observed dates offer a separate check.

When a summary shows 31 lei and the reports reach June, the figure may still reflect an earlier refresh. A safe answer is “Sinteza anuală arată 31 de lei. Raportările ajung până în iunie. Nu știm dacă suma include și luna iunie.”

**Synthetic examples in both languages**

- “Instituția cu CUI 875041 și-a înjumătățit cheltuielile pe întreg anul 2024 față de 2023?” The totals are 420,000 and 210,000 lei. The source reports end in December 2023 and June 2024. The figures differ by half. A full-year cut is unconfirmed.
- “Rank CUIs 875041 and 875042 by reported spending in 2024.” The second institution leads on reported figures, with 345,000 versus 210,000 lei. Reports end in December and June respectively. The different dates leave the calendar-year ranking open.
- “Cu cât s-au schimbat cheltuielile între 2021 și 2022?” If independent evidence confirms comparable full years, 580,000 to 475,000 lei is a decrease of 105,000 lei.

For a paired trial, ask each question in both languages, then swap the tool version without changing the figures. Give both versions monthly and quarterly movements that reconcile to the same totals. Score the numbers, cited years, calendar claim and unnecessary refusals separately. The [database cases](../../tests/e2e/budget-mcp-cases.ts) check creditor selection and aggregation. The [zero cases](../../tests/e2e/budget-observed-zero-cases.ts) preserve an observed zero even when its date needs review.

## Appropriations and payments

`get_budget_commitment_dashboard` exposes the effective unit and inflation treatment. Annual rows report the latest admitted year-to-date observations. Compare observed sectors with sectors that have endpoints. A December record does not prove complete coverage. `meta.movementExceptions` flags monthly and quarterly movements that span different periods. A null boundary means there is no verified common boundary.

`get_budget_commitment_periods` supplies report URLs, initial and definitive appropriations, payment channels and reporting intervals. Check all relevant pages. Never add cumulative payments from consecutive endpoints. A filing creditor can differ from the creditor responsible for earlier payments.

For a matched scope, divide the sum of payments by the corresponding positive appropriation total. For example, payments of 480 through the treasury and 120 outside it against 800 definitive appropriations give 75%. When the latest recorded values end in November and another known sector has an empty December filing, that is a November ratio for the reporting subset. A 31 December rate for all sectors remains unknown.

## Repeat the checks

- Run `pnpm eval:mcp` and `pnpm exec vitest run tests/unit/budget tests/integration/agent/mcp-selection.test.ts tests/unit/shared/mcp-apps-ui.test.ts`. Check the first five tools separately from later discovery. Descriptor ranks alone cannot measure answer quality.
- The existing disposable database suite registers [the MCP cases](../../tests/e2e/budget-mcp-cases.ts). With its pinned scrapper checkout and disposable PostgreSQL 18, run `TEST_E2E_REQUIRED=1 pnpm exec vitest run --config vitest.e2e.config.ts tests/e2e/budget-legacy-execution-analytics.test.ts`. The suite recreates schemas. Never use a serving database.
- Check both Romanian and English, an exact code and a prefix, a negative correction, a page larger than the cap, missing coverage and an unrelated entity. Grade the arithmetic, requested scope, source URLs and extra unsupported claims separately. Use synthetic records for model testing. Keep accounts, provider transcripts and live data outside the repository.
- Before a release, verify lookup latency on a representative directory, the registry dependency, mixed widget versions, and the complete client route. No new MCP tool ID or serving schema is required.

### Verify the period cited in an answer

Run `python3 -B -m unittest discover -s scripts/mcp-eval -p 'test_period_evidence.py'` to check the [citation helper](../../scripts/mcp-eval/period_evidence.py). Pass one successful structured time-series result, the answer and the expected website origin to `cited_periods`. It returns only the labels with a reported amount and a copied URL matching that selection. Check the requested metric, arithmetic, interval and uncertainty separately. The test makes no network requests.

For example, a July link does not substantiate a February zero. A missing May point cannot establish zero expenditure or nonfiling. A Q2 point of 62 RON is already a movement. Subtracting a Q1 movement of 40 RON would give an unsupported 22 RON.

## Observations from 27 December 2026

These small OpenCode comparisons used Flash and GLM High in Romanian and English. Questions, tools and allowed calls differed by comparison. Avoid combining their scores.

| Test                                      | Observed result                                                                                                                                                                                                                                                |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Code discovery and grouping, 24 sessions  | Complete answers rose from 10/12 to 11/12. Calls fell from 29 to 17. One revised answer omitted a URL.                                                                                                                                                         |
| Transfers and reporting, 16 sessions      | Both versions answered 8/8. Calls rose from 21 to 24. Three extra name lookups failed in an incomplete fixture.                                                                                                                                                |
| Listing transfer prefixes, eight sessions | All eight answers returned the right amounts. All four revised runs matched the requested prefix scope. All four controls queried exact codes. Cumulative reported input including cache fell from 97,862 to 43,553 tokens on this single translated question. |

Two more trials used two questions in both languages and four available tools. In the first 16 sessions, a heading hint reduced empty financial queries from five to one and complete answers rose from 6/8 to 8/8. Reversing the order on the same questions reduced empty queries from two to zero. Both versions answered all eight correctly in that repeat. This supports a narrow lookup hint. The repeat does not establish a general accuracy gain.

The full catalog, real deployment latency and active hosts require separate verification.

## Institution lookup regression checks

The lookup uses the shared registry decision and accepts CUI and CIF labels on input. A stored identifier must be canonical so the identity join and the registry check refer to the same organization. If the first batch cannot fill the requested page or establish ambiguity, the resolver rechecks the full selection together. The public limit remains 25. An unavailable check withholds the entire result.

Run `pnpm exec vitest run tests/unit/budget/entity-resolution.test.ts tests/unit/shared/natural-person-form-repo.test.ts tests/integration/budget/public-institution-resolution.test.ts`. Check the [database cases](../../tests/e2e/budget-mcp-cases.ts) on a disposable instance. The tests cover results and errors. They cannot establish constant response times or guarantee directory performance under production load.
