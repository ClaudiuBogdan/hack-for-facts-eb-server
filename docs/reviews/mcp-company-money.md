# Matching a company, a statement and a payment

A fiscal identifier (CUI or CIF) links the records. The registry name identifies a candidate, the statement records annual financial indicators and the PNRR ledger records beneficiary payments. The same number in two results does not by itself identify a transaction.

## 1. Find the right firm

`resolve_company_filter` searches a published ONRC edition. `dim: "name"` searches a name. `dim: "regnum"` accepts the trade register number. Both return candidate CUIs. A number inside a name stays part of that name. A complete identifier such as `C.I.F. RO 82-001` can be used in a CUI field. The parser recognizes the complete format. A match still requires evidence from the source.

- `meta.ambiguous` concerns the matches observed. A one-row limit can hide a second hit. Even a single observed candidate cannot prove uniqueness. Degraded search can miss candidates.
- On a name or registration hit, `registryCounty` describes the CUI in the pinned edition. It requires a public county, a displayable registry name and a consistent or single observation for each. Partial or conflicting evidence, a directory-only name or a masked form leaves the county out. A county for the current edition cannot establish a past address or payment location.
- `labelSource: "core_organization"` identifies a directory label. The registry edition in the response tells you which scope was checked. A directory label alone cannot establish that the firm occurs in that edition.
- In `list_companies`, a name narrows both an exact CUI and a list of CUIs. Disjoint selections return no matches. Carry the original filters, sort, page size, `registryScope` and, for name searches, `nameCandidates` through later pages. An unpinned continuation can drift. Existing access checks still apply.

## 2. Compare like evidence

| Question                                 | Relevant fields                                                                                                                                                           | Limit                                                                                                                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where did this figure come from?         | `get_company_financials` returns the normalized `item.cui`. A row in `item.years` has its own year, source and qualification.                                             | Match the requested financial year and a reported indicator. The top-level link refers to the latest statement. An ANAF URL is a current query and its contents can change. |
| What public money appears for this firm? | `get_company_snapshot` separates `publicMoney.byYear` and `publicMoney.byFlowType`.                                                                                       | Choose the year and instrument together. Contract values, direct acquisitions, commitments and payments answer different questions. A mixed total can be null.              |
| What was the net beneficiary payment?    | `aggregate_pnrr_payments` accepts a beneficiary CUI and a payment year or date range. Each group reports `totalLei`, `grossLei`, `reversalLei` and `zeroAdjustmentCount`. | The largest group need not be the overall net. Reversals reduce it. A null period cannot establish which year an undated observation belongs to.                            |
| Is the euro amount complete?             | Compare `eurCount` and `leiCount` with `count` separately. Reported zeros count.                                                                                          | A currency with no reported value has a null amount. A partial sum covers the reporting rows only. Do not infer an exchange rate or add the two currency columns.           |

The payment ledger and the profile can cover the same activity. A zero adjustment can appear in the ledger without a corresponding flow. Identical net amounts cannot establish identical records. A zero adjustment cannot explain a nonzero amount difference. Without common row identifiers and aligned releases, report the difference and leave the cause open. These views cannot establish what portion of sales came from public funds.

## 3. Worked example

The records below are invented. The [cross-source test](../../tests/integration/companies/company-money-path.test.ts) exercises the actual tools with in-memory sources.

**RO** · „Meridian 73” din Timiș apare cu ce CUI? Care e cifra de afaceri din 2024 și ce plăți PNRR nete figurează în 2025 pentru același beneficiar?

**EN** · Which tax ID identifies the Timiș firm known as Meridian 73? What was its 2024 turnover and its 2025 net PNRR payment amount?

| Tool                      | Arguments                                                                           |
| ------------------------- | ----------------------------------------------------------------------------------- |
| `resolve_company_filter`  | `{"dim":"name","q":"Meridian 73"}`                                                  |
| `get_company_financials`  | `{"cui":"831112"}`                                                                  |
| `aggregate_pnrr_payments` | `{"filter":{"beneficiaryCui":{"eq":"831112"},"year":{"eq":2025}},"groupBy":"year"}` |

Meridian 73 Laborator SRL, CUI 831112, is the candidate with registry county Timiș. The first result is a different firm. The 2024 statement reports 53,321.17 lei of turnover. The 2025 ledger has 1,250.37 lei gross, 98.05 lei in reversals and 1,152.32 lei net. All four records have lei amounts. Two report a combined 190 EUR. The 2024 statement supplies its own link. The aggregate supplies a filter and amounts without a receipt link.

## 4. Compatibility and checks

The directory, company county profile, project list and facets, contractor rank and payment aggregate reject misplaced top-level parameters. Unsupported field and operator names are refused. An exact organization identifier cannot be an empty object or a fragment of a name. A payment date interval takes `between.from` and `between.to` as calendar dates. Either end can be omitted. An optional null period is neutral and another real restriction is then required. An empty beneficiary list selects no payments.

Payment data require an eligible serving release. A release carrying only MIPE project data can withhold the payment tool's answer. A refusal is not evidence of zero. When supplied and confirmed, `assertReleaseId` is echoed as `query.releaseId`. The PNRR answer suffix changes from `.a3` to `.a4`. Refresh the release and restart stale traversals from page one. A pinned and an unpinned cursor belong to separate traversals. Payment amounts retain decimal strings.

```sh
pnpm exec vitest run tests/integration/companies/company-money-path.test.ts tests/integration/companies/resolve-result-transport.test.ts tests/integration/pnrr/company-payment-scope.test.ts tests/integration/pnrr/organization-filter-scope.test.ts tests/unit/agent/company-payment-routing.test.ts
pnpm eval:mcp
```

These checks use synthetic data. They establish the contract, sources requested and catalog reachability. They cannot establish production coverage. In bilingual model trials, assess identity evidence, amounts, dates, currency coverage, uncertainty and exact citations separately. Count attempts beyond the tool limit and retain interrupted sessions. Keep private captures outside Git.

[Company statement interpretation](mcp-company-tools.md) · [Procurement amounts](mcp-procurement.md)
