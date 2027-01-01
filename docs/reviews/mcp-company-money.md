# Matching a company, a statement and a payment

A fiscal identifier (CUI or CIF) links the records. The registry name identifies a candidate, the statement records annual financial indicators and the PNRR ledger records beneficiary payments. The same number in two results does not by itself identify a transaction.

For a firm named on a purchase, see [PNRR participation and distinct purchases](mcp-pnrr-participation.md). Participation counts and beneficiary payments describe different activities.

## 1. Find the right firm

`resolve_company_filter` searches a published ONRC edition. `dim: "name"` searches a name. `dim: "regnum"` accepts the trade register number. Both return candidate CUIs. A number inside a name stays part of that name. A complete identifier such as `C.I.F. RO 82-001` can be used in a CUI field. The parser recognizes the complete format. A match still requires evidence from the source.

- `meta.ambiguous` concerns the matches observed. A one-row limit can hide a second hit. Even a single observed candidate cannot prove uniqueness. Degraded search can miss candidates.
- On a name or registration hit, `registryCounty` describes the CUI in the pinned edition. It requires a public county, a displayable registry name and a consistent or single observation for each. Partial or conflicting evidence, a directory-only name or a masked form leaves the county out. A county for the current edition cannot establish a past address or payment location.
- `labelSource: "core_organization"` identifies a directory label. The registry edition in the response tells you which scope was checked. A directory label alone cannot establish that the firm occurs in that edition.
- In `list_companies`, a name narrows both an exact CUI and a list of CUIs. Disjoint selections return no matches. Carry the original filters, sort, page size, `registryScope` and, for name searches, `nameCandidates` through later pages. An unpinned continuation can drift. Existing access checks still apply.

### Check ONRC changes

`get_company_snapshot` accepts only `cui`. Its `item.registrationDiff` compares the current edition with the accessible published edition on the latest strictly earlier source date. An edition on the same day as the current one is skipped. Tied earlier dates use the higher edition ID. The fields `fromCaptureDate` and `toCaptureDate` contain source publication dates. The profile link opens the current company page and cannot certify a past version.

- `CHANGED` and `UNCHANGED` concern the public sets of registered names, legal forms, county codes and locality codes. Displayed place names use the current geography directory. A difference cannot date a legal move, rename or financial change.
- `APPEARED` and `DISAPPEARED` describe which edition has a qualified profile. They cannot establish incorporation or closure. A directory label can still be available.
- `AMBIGUOUS`, `NOT_COMPARABLE` and a missing comparison are inconclusive. An empty change list alone cannot establish stability.

`get_company_registry` accepts no arguments. It shows edition availability. Neither operation lets a caller pick the two dates or editions. Unsupported keys are refused instead of falling back to the automatic comparison. For a filing year, use `get_company_financials` with `fiscalYear`.

[Two bilingual questions](../../tests/fixtures/mcp-eval/registry-comparison.json) illustrate a supported comparison and a request for a specific earlier edition that cannot be answered.

## 2. Compare like evidence

| Question                                 | Relevant fields                                                                                                                                                           | Limit                                                                                                                                                                                                                             |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where did this figure come from?         | `get_company_financials` returns the normalized `item.cui`. A row in `item.years` has its own year, source and qualification.                                             | Match the requested financial year and a reported indicator. The top-level link follows the requested fiscal year, or the latest statement when no year was selected. An ANAF URL is a current query and its contents can change. |
| What public money appears for this firm? | `get_company_snapshot` separates `publicMoney.byYear` and `publicMoney.byFlowType`.                                                                                       | Choose the year and instrument together. Contract values, direct acquisitions, commitments and payments answer different questions. A mixed total can be null.                                                                    |
| What was the net beneficiary payment?    | `aggregate_pnrr_payments` accepts a beneficiary CUI and a payment year or date range. Each group reports `totalLei`, `grossLei`, `reversalLei` and `zeroAdjustmentCount`. | The largest group need not be the overall net. Reversals reduce it. A null period cannot establish which year an undated observation belongs to.                                                                                  |
| Is the euro amount complete?             | Compare `eurCount` and `leiCount` with `count` separately. Reported zeros count.                                                                                          | A currency with no reported value has a null amount. A partial sum covers the reporting rows only. Do not infer an exchange rate or add the two currency columns.                                                                 |

### One fiscal year

`get_company_financials` accepts `fiscalYear` alongside the complete tax ID. Omit the year or pass null to retain the history, latest year and trajectory. A year filter selects the already checked public evidence. It does not change the disclosure check or reduce the database reads.

When no public history is returned the item is absent. In an available history a missing typed year gives `years: []` without substituting a later statement. The top-level link is present only for a single typed entry with a source URL. Check `longFormOnly` and `ifrsFormYears` for that year. A null list means unknown coverage. A reported zero remains zero. A withheld or missing metric cannot supply a denominator. The optional year result includes advisory `qualityFlags` for that year alone. An empty list means no dated warning was found. The statement remains unassessed. A null means no single matching typed year or no readable advisory result. A Ministry file link can cover many records. An ANAF statement link can change after capture.

### Contract value compared with turnover

**RO** · Pentru furnizorul 870202, cât însumează contractele atribuite individual de autoritatea 860101 în 2024? Cum se compară cu cifra de afaceri din 2024? Ce nu putem afla despre încasări?

**EN** · How much contract value did buyer 860101 award individually to supplier 870202 in 2024? How does it compare with reported turnover, and what remains unknown about cash receipts?

For the [invented records](../../tests/fixtures/mcp-eval/award-turnover.json), use `{"cui":"870202","fiscalYear":2024}` and a separate `aggregate_procurement` result.

```json
{
  "shape": "stats",
  "scope": {
    "authorityCui": "860101",
    "supplierCui": "870202",
    "grain": "contract",
    "year": 2024,
    "frameworkRole": "all"
  }
}
```

In `contractAmounts`, each individual supplier sum already excludes `unattributedJointLei`. If this breakdown is unavailable, check awards and framework limits in separate requests. An absent value cannot establish a zero. The 394,500 RON ordinary sum and 80,500 RON call-off sum give 475,000 RON. The joint value of 120,000 RON is separate. The 7,600,000 RON framework ceiling may overlap awards. The combined view gives no value for its one undated record. The award-only selection reports 47,400 RON outside the dated total. Its year is unknown.

With reported turnover of 1,250,000 RON the numerical ratio is 38%. The two sources do not establish the buyer's share of revenue, dependence or payment. Award dates, revenue recognition, annual filing periods and VAT treatment can differ. The two datasets have independent publication schedules. Keep each result's source, scope and year with its own figure.

### Why some awards do not count

The count `withValueCount` describes records contributing to a sum. A lower count alone cannot identify how many contracts lacked a price. Joint prices are already outside the individual subtotal.

Where available, `aggregate_procurement_totals` can distinguish the first applicable reason for each exclusion. For the invented company, the following request covers the inclusive calendar year.

```json
{
  "requests": [
    {
      "id": "contracts",
      "filters": {
        "procurementKinds": ["contract_award"],
        "contractKinds": ["ordinary", "call_off"],
        "buyerCode": "860101",
        "supplierCode": "870202",
        "from": "2024-01-01",
        "to": "2024-12-31"
      },
      "valueKinds": ["awarded"]
    }
  ]
}
```

Each excluded fact has one reason. The first matching check wins. A joint award without a usable amount can fall under `not_additive` before the supplier check runs. `no_value` is a separate, later check for an otherwise additive row. Neither reason establishes that the original document lacked a price. Exclusion counts cannot establish every underlying condition.

An undated award lacks the date needed for the selection. It says nothing about a payment date. A withheld supplier filter may also mean no usable mapping was found. The result does not establish a supplier's legal form. Records with a withheld supplier in a disclosure already contribute to the total.

Check the returned scope, publication, time coverage and notes before comparing figures. A zero sum with no counted award rows differs from a zero price on a counted award. A withheld result cannot establish an absence of awards. If a final check detects a changed publication or lost eligibility for a supplier whose facts were read, the server refuses the entire batch. A retry may see a different publication.

### Interpreting payment counts

The beneficiary ledger and the profile can cover the same activity. Their amounts must stay separate. A profile counts incoming public flows. On a yearly `pnrr_payment` row, `pnrrPayment.flowRows` gives the number of stored flows and `pnrrPayment.countBasis` explains the row's `count`. GraphQL clients can select the same fields under `Company.publicMoney.byYear`.

| Count basis                  | What the profile can establish                                                                                                                                           |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `nonzero_payment_references` | Each counted flow has a payment reference and a nonzero amount in lei. A negative amount still counts.                                                                   |
| `nonzero_grouped_lines`      | The count covers nonzero lei lines before grouping. Repeated lines count. A single group can contain several lines that cancel out.                                      |
| `mixed`                      | Both payment sources contribute in the same year. The stored sums and counts can overlap. They do not establish an unduplicated amount or the identity of any duplicate. |
| `unknown`                    | The source or count information is insufficient. Leave the counting method open. Other instruments have no `pnrrPayment` field in MCP.                                   |

A zero adjustment can appear in the ledger without a corresponding flow. Equal net amounts cannot establish identical records. A zero adjustment cannot explain a nonzero amount difference. Check currency coverage and report the observed gap. These totals cannot prove which payment is missing, a common release or what portion of sales came from public funds.

**RO** · Profilul arată 640,32 lei pe trei linii nenule, grupate în două fluxuri. Registrul indică același net pe patru rânduri, inclusiv o ajustare de zero lei. Numeric, ajustarea poate explica diferența de număr. Câte plăți coincid efectiv rămâne necunoscut.

**EN** · The profile shows 817.24 lei across two nonzero payment references. The ledger reports 842.24 lei on four rows, including a zero adjustment. The ledger is 25 lei higher. This difference alone cannot establish one missing payment.

## 3. Worked example

The records below are invented. The [cross-source test](../../tests/integration/companies/company-money-path.test.ts) exercises the actual tools with in-memory sources.

**RO** · „Meridian 73” din Timiș apare cu ce CUI? Care e cifra de afaceri din 2024 și ce plăți PNRR nete figurează în 2025 pentru același beneficiar?

**EN** · Which tax ID identifies the Timiș firm known as Meridian 73? What was its 2024 turnover and its 2025 net PNRR payment amount?

| Tool                      | Arguments                                                                           |
| ------------------------- | ----------------------------------------------------------------------------------- |
| `resolve_company_filter`  | `{"dim":"name","q":"Meridian 73"}`                                                  |
| `get_company_financials`  | `{"cui":"831112","fiscalYear":2024}`                                                |
| `aggregate_pnrr_payments` | `{"filter":{"beneficiaryCui":{"eq":"831112"},"year":{"eq":2025}},"groupBy":"year"}` |

Meridian 73 Laborator SRL, CUI 831112, is the candidate with registry county Timiș. The first result is a different firm. The 2024 statement reports 53,321.17 lei of turnover. The 2025 ledger has 1,250.37 lei gross, 98.05 lei in reversals and 1,152.32 lei net. All four records have lei amounts. Two report a combined 190 EUR. The 2024 statement supplies its own link. The aggregate supplies a filter and amounts without a receipt link.

## 4. Compatibility and checks

The financial statement reader rejects unsupported arguments, including `year`. The optional selector is `fiscalYear`. A call with only `cui` preserves the original response.

Use `pnpm exec vitest run tests/integration/companies/company-money-path.test.ts tests/unit/procurement/ca-money-analysis.test.ts` to check each half of the invented comparison.

The directory, company county profile, project list and facets, contractor rank and payment aggregate reject misplaced top-level parameters. Unsupported field and operator names are refused. An exact organization identifier cannot be an empty object or a fragment of a name. A payment date interval takes `between.from` and `between.to` as calendar dates. Either end can be omitted. An optional null period is neutral and another real restriction is then required. An empty beneficiary list selects no payments.

Payment data require an eligible serving release. A release carrying only MIPE project data can withhold the payment tool's answer. A refusal is not evidence of zero. When supplied and confirmed, `assertReleaseId` is echoed as `query.releaseId`. Payment coverage introduced answer suffix `.a4`. The participation update advances it to `.a5`. Refresh the release and restart stale traversals from page one. A pinned and an unpinned cursor belong to separate traversals. Payment amounts retain decimal strings.

```sh
pnpm exec vitest run tests/integration/companies/company-money-path.test.ts tests/integration/companies/resolve-result-transport.test.ts tests/integration/pnrr/company-payment-scope.test.ts tests/integration/pnrr/organization-filter-scope.test.ts tests/unit/agent/company-payment-routing.test.ts
pnpm exec vitest run tests/unit/shared/flows-incoming-money.test.ts tests/integration/companies/owning-response.test.ts
pnpm eval:mcp
python3 -B -m unittest discover -s scripts/mcp-eval -p test_company.py
```

For a full-year question, `annual_payment_rows` in `scripts/mcp-eval/company.py` accepts a complete annual bucket even if the request spans several years. A narrower date range cannot support a full year. Check the beneficiary, currency coverage and source separately.

The PostgreSQL suite in `tests/e2e/public-money-one-read.test.ts` also covers cancellation, mixed sources, unknown bases and missing amounts. The company profile derives the basis in the same payment read using the public flow projection. No private payment group table or raw reference is needed in the response.

These checks use synthetic data. They establish the contract, sources requested and catalog reachability. They cannot establish production coverage. In bilingual model trials, assess identity evidence, amounts, dates, currency coverage, uncertainty and exact citations separately. Count attempts beyond the tool limit and retain interrupted sessions. Keep private captures outside Git.

[Company statement interpretation](mcp-company-tools.md) · [Procurement amounts](mcp-procurement.md)
