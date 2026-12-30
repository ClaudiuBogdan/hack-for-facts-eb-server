# PNRR participation, purchases and county payments

A contractor can appear more than once on one purchase. Several contractors can share a purchase. Count published acquisition keys once within the requested set. Participation alone cannot establish wins, payments or a firm's share of a contract.

## Choose the scope

| Question                                                          | Operation                                                                                                | What the answer covers                                                                                                                                                                         |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| How often does a known firm appear?                               | `get_pnrr_firm_participation` with `cui`                                                                 | Public buyer declarations across all roles, excluding purchases by that firm. Returns participation rows, distinct purchases and the most recent capture date across all pages.                |
| Which firms appear most, or what do several firms cover together? | `rank_pnrr_contractors`                                                                                  | Public participation by contractor CUI with optional filters. Excludes missing contractor CUIs and matching buyer and contractor CUIs. A missing buyer CUI does not establish a self-relation. |
| Is the firm also a beneficiary?                                   | `get_pnrr_entity`                                                                                        | The profile includes participation where the same firm is also the buyer. `acquisitionsAsBeneficiary` counts purchases on the buyer side. Payment figures concern the beneficiary.             |
| Which firm did the user mean?                                     | `resolve_pnrr_filters` with `dim` set to `contractor`, or [company identification](mcp-company-money.md) | Check the candidate CUI. A company can have digits in its name. A name match alone can be ambiguous.                                                                                           |

The purchase list is an independent capture. It can be available during a valid project-only MIPE release that withholds the ranking and organization profile. A failed or changing release yields no count. Zero from a successful capture means no matching public rows in this scope. `capturedAt` is the latest observed capture day among the matching purchases. It can be absent. It does not establish the signing date or coverage of a year.

The single-firm tool accepts exactly one CUI. It returns no buyer, purchase, amount or cursor. Its source is the existing `pnrrFirmContracts` reader. In GraphQL, `totalCount` still counts participation rows across pages. `distinctAcquisitionCount` counts purchases in the same scope. The paged list retains the original rows and any buyer-declared whole-contract value. Adding those values would misstate the firm's receipts.

## Read the ranking

- Each firm has `participantRelationCount` and `distinctAcquisitionCount`. The legacy fields `awardCount` in a ranking and `wonAsContractor` in a profile count participation rows in their respective scopes. Role flags are partial.
- `by` selects the order. The default `relationships` and legacy `awards` and `value` sort by row count. `acquisitions` sorts by distinct purchase count. The secondary order by CUI is only for display.
- `tiedContractorCount` includes the displayed firm. `meta.omittedAtCutoff` counts additional firms tied with the last result. The limit is 1–100, default 20.
- `meta.selection` covers **all eligible matches before the limit**. Its `distinctAcquisitionCount` counts a shared purchase once. For the combined coverage of just the leaders, a second query can restrict `contractorCui.in` to their CUIs. Separate firm counts cannot establish overlap.
- GraphQL `pnrrContractorRank` keeps its list shape. Each row can return `selection` and the tie count. A successful empty list has no row metadata.
- Role, CUI and other supported filters apply before all counts. The roles shown reflect only matching rows. A subcontractor can also have other roles. A role label such as `winning_bidder` describes the recorded participation. `unknown` selects unclassified roles. Omit an unused filter. An empty field object is invalid. An empty `in` list selects nothing. The ranking cannot restrict by signing year or buyer. The single-firm summary cannot restrict by role.

## Example with invented firms

**RO** · La câte achiziții PNRR distincte au participat împreună aceste două firme ca subcontractori?

**EN** · How many different PNRR purchases involve either of these firms as a subcontractor?

```json
{
  "filter": {
    "contractorCui": { "in": ["871231", "871232"] },
    "role": { "eq": "subcontractor" }
  },
  "by": "acquisitions"
}
```

**RO** · Fiecare firmă apare pe patru rânduri aferente a trei achiziții. Au o achiziție în comun, deci împreună apar la cinci. Sumele primite de subcontractori rămân necunoscute.

**EN** · Each firm has four participation rows for three purchases. One purchase is shared, so the pair covers five. Amounts paid to the subcontractors remain unknown.

For a ranking, cite the operation and its scope. It supplies no individual purchase URL. A profile link can support the beneficiary payment and participation rows shown on that page. It cannot verify a ranking, an overlap or individual wins.

## County payment evidence

`get_pnrr_county` takes a county SIRUTA string and an optional `assertReleaseId`. It covers all dates. A year, date range or nested `filter` on this profile is rejected because returning an unfiltered number would change the question.

For a payment year, `aggregate_pnrr_payments` accepts `{"groupBy":"county","filter":{"countySiruta":{"eq":"0456"},"year":{"eq":2024}}}`. A county alone is still insufficient for an aggregate. A dated query excludes undated rows.

The following example uses invented records. The six payment rows show 93,000, −13,000, 0, a missing amount, 48,000 and 2,000 lei. The reversal is dated 2023. The 48,000 payment is undated. The others are dated 2024.

- The all-date net is 130,000 lei from five of six rows. In `item.meta.coverage`, `payment.amountLei` counts reported lei amounts, including zero and reversals. `payment.paymentDate` counts rows with a date. When undated payments are present, `payment.undatedAmountLei` uses those rows as its denominator. Here the undated row reports lei. The row missing its amount is a different one.
- The 2024 result is 95,000 lei net from three reported amounts among four rows. `leiCount` counts only the reported amounts. An absent lei amount stays unknown. No conversion fills that gap. The EUR total can include payments also reporting lei. It cannot be assigned to the one row missing lei.
- The payment county can describe the beneficiary. The profile's general `implementation_county` role does not locate the work behind a payment. The county map is a navigation link. Neither a procurement award nor a commitment is a payment receipt.

**RO** · „Suma netă raportată este de 130.000 lei. Cinci dintre cele șase înregistrări au o valoare în lei. Una nu are dată. Județul din evidența plății nu confirmă locul lucrărilor.”

**EN** · “Two 2024 rows show a 56,000 lei disbursement and an 8,000 lei reversal. The net is 48,000 lei.”

When a release withholds payment data, the payment amounts and counts stay null and no payment coverage is supplied. With zero payment rows the count is zero, the sum is null and no coverage percentage can be calculated. A reported net of zero is a different result. REST and GraphQL place profiles omit date and undated-row coverage under either date bound. The selected rows cannot establish the fraction of undated payments outside that window.

A bounded search alone cannot resolve missing dates. In the example, changing the undated payment to a date in 2022 would leave a 2023–2024 aggregate unchanged. The all-date county result would show six dated rows instead of five.

## Checks and compatibility

County payment coverage raises the served answer suffix from `.a5` to `.a6` for all PNRR responses. The underlying ledger ID is unchanged. Refresh stale release IDs and start affected traversals from page one. The independent firm's capture date is separate from the project release. The first implemented single-firm description is the label benchmark for this new operation.

```sh
pnpm eval:mcp
pnpm exec vitest run tests/unit/pnrr tests/integration/pnrr tests/unit/agent/company-payment-routing.test.ts tests/unit/shared/kernel-mcp-input-schema.test.ts
python3 -B -m unittest discover -s scripts/mcp-eval -p test_participation.py
```

The [PostgreSQL regression](../../tests/e2e/pnrr-firm-contracts.test.ts) uses invented rows and the repository's disposable database harness. The [evidence checker](../../scripts/mcp-eval/participation.py) accepts a combined count only when the returned scope supports it. Grade the answer separately for identity, both counts, deduplication, ties, uncertainty and citation scope. Record tool errors, retries and requests made after enough evidence was available.
