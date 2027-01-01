# Procurement amounts and comparisons

An award records a contract value. A framework agreement sets a limit. A call-off is an order that can draw on a framework. Adding the ceiling to the orders can count the same purchase twice. None of these figures proves payment.

## Which operation answers the question?

| Need                                                                            | Operation                                                                                | Evidence                                                                                                                            |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| One contract population, including ordinary awards, orders and framework limits | `aggregate_procurement` with `shape: "stats"`, contract grain and `frameworkRole: "all"` | When the contract money source is available, `contractAmounts` separates the three kinds in a single read.                          |
| Several buyers, suppliers or value kinds in one build                           | `aggregate_procurement_totals` when listed                                               | One named request per selection. Compare the same dates, status and value kind. A modification amount has its own date and meaning. |
| Line-by-line support                                                            | `aggregate_procurement` with `shape: "records"`                                          | Check the record ID, date, contract and value kinds, eligibility and whether details were available. A page may be incomplete.      |
| Direct acquisitions                                                             | The direct-acquisition records or totals operation when listed                           | Keep their counted value and date basis separate from contract awards. A buyer can purchase for other institutions.                 |
| A share of observed comparable money                                            | GraphQL `procurementShare`                                                               | Same explicit grain and period, one build, genuine subset and comparable basis. This GraphQL field is not an MCP operation.         |

The purchase default on the contract money source includes ordinary awards and call-offs. `standalone` and `call_off` select them individually. `framework_ceiling` selects agreements. A record kind narrows the selected roles. For example, asking for `framework_agreement` while keeping the purchase default gives an empty intersection. The earlier analytical source has different defaults. Check the returned scope and source notes.

## Worked questions

These identifiers and amounts are synthetic. They show argument shapes and the evidence expected in an offline evaluation.

**RO** · La cumpărătorul 870421, cât s-a atribuit în 2025 prin contracte obișnuite și subsecvente? Ce plafon apare separat la acordurile-cadru? Ce s-a plătit?

```json
{
  "shape": "stats",
  "scope": {
    "grain": "contract",
    "authorityCui": "870421",
    "year": 2025,
    "frameworkRole": "all"
  }
}
```

O valoare de 2.350,75 lei provine din singurul contract obișnuit. Două dintre cele trei contracte subsecvente contribuie cu 1.000 lei. Împreună dau 3.350,75 lei din valori de atribuire cunoscute. Unul dintre cele două acorduri are un plafon calculabil de 12.000 lei. Plafonul rămâne separat. Datele nu stabilesc suma plătită.

**EN** · How much of the 2025 award value was attributable to supplier 870523 individually? Which amounts belonged to joint awards and framework limits?

```json
{
  "shape": "stats",
  "scope": {
    "grain": "contract",
    "supplierCui": "870523",
    "year": 2025,
    "frameworkRole": "all"
  }
}
```

The example shows 323.05 lei of ordinary awards and 426.95 lei of call-offs attributable individually. The response leaves the 1,200 lei joint price unallocated. This price is already outside the individual subtotal and can appear for more than one supplier. The 5,000 lei framework limit is separate. Neither an allocation to one member nor cash received follows from the joint award.

### Checking individual records

**RO** · Care au fost primele două achiziții directe finalizate de autoritatea 863405 în 2023, inclusiv cele nereușite?

**EN** · Which two direct purchases did buyer 863405 finalize first in 2023, including unsuccessful ones?

```json
{
  "shape": "records",
  "scope": { "authorityCui": "863405", "year": 2023, "grain": "direct_acquisition" },
  "sort": "date_asc",
  "pageSize": 2
}
```

For `shape: "records"`, `aggregate_procurement` requires one `scope.grain`, either `contract` or `direct_acquisition`. For `shape: "stats"` an omitted grain can return several groups. Each group has its own count, date basis and coverage.

Selected fields from the synthetic response are shown below. The example uses invented transactions and makes no claim about a real buyer.

```json
{
  "query": {
    "scope": {
      "authorityCui": "863405",
      "year": 2023,
      "grain": "direct_acquisition"
    },
    "shape": "records"
  },
  "items": [
    {
      "date": "2023-02-20",
      "status": "accepted",
      "valueRon": "1850.35"
    },
    {
      "date": "2023-04-06",
      "status": "expired",
      "valueRon": null
    }
  ]
}
```

The accepted purchase contributes 1,850.35 lei, excluding VAT. The expired purchase has no counted amount. It cannot establish a zero price or a payment. Missing details in a record also cannot establish that the source never published them.

For a supplier comparison, verify both parties under `query.scope`. A call-off and an agreement for the same parties in one year may be related. Their amounts and dates alone cannot prove a link. [Buyer and supplier checks](mcp-analytical-capabilities.md#check-which-filters-reach-a-tool) cover batches and dropped filters.

## Reading the result

- `recordCount` covers the selected records. In a dated selection, `undatedInScope` reports additional matching observations with no date. They are excluded from the dated counts and amounts. Their actual period is unknown. A disclosure timestamp cannot establish the date through which awards are complete.
- `withValueCount` counts contributions to the reported lei sum. A missing lei equivalent, ineligible record or unallocated joint win can leave a value out. A real zero contributes zero. A null amount cannot establish zero. The statistics block does not specify whether published values include VAT. Where available, the totals operation reports the VAT breakdown separately.
- A mixed selection has no combined monetary scalar. Read each `contractAmounts` entry using `contractKind`, `valueKind`, `sumLei`, both counts and `unattributedJointLei`. Components are available only on an eligible contract money read. For a ceiling-only selection, the ceiling is in `valueCeilingSum`.
- Counts can be ranked across roles. An explicit mixed price ranking returns an input error. A mixed monetary series is unavailable. For a ceiling series, use the contract grain, the ceiling-only role and `measure: "valueCeilingSum"`. The previous awarded-value selector remains accepted for that scope and the response identifies the ceiling measure.
- In the contract money source, a missing or zero denominator yields a null share. A recorded zero numerator over a positive compatible denominator yields `"0.0000"`. A redundant or wider selection is an invalid subset. Check GraphQL errors before rendering an empty chart.
- For follow-ups, keep the same scope and the returned build pin when supported. A publication or visibility change can invalidate a result. An unavailable source or withheld response cannot establish absence. Cite the returned identifiers and scope. Only use record links actually returned by an appropriate source.

## Repeat the checks

```sh
pnpm exec vitest run tests/unit/procurement/ca-money-analysis.test.ts tests/unit/procurement/ca-money-records.test.ts tests/unit/procurement/analysis-records.test.ts tests/unit/procurement/share-validation.test.ts tests/unit/agent/procurement-routing.test.ts
pnpm eval:mcp
```

The [contract tests](../../tests/unit/procurement/ca-money-analysis.test.ts) exercise both source arrangements, 15 role and kind selections on each side, and two levels of narrowing. The 900 decisions have an independent set table and integer arithmetic. The [page tests](../../tests/unit/procurement/ca-money-records.test.ts) reconcile unique records to their own amount category in all four sort orders. The catalog check tests reachability and definition size. It cannot measure answer quality.

For agent comparisons, keep the questions and supported amounts fixed. Record actual tools listed, arguments, coverage, follow-up reads, tokens including cache, unsupported claims and interrupted runs separately. A preloaded response tests interpretation. A new task with no starting result also tests tool selection. Use synthetic cases only. Keep raw model traces and account details outside Git.

[Budget execution and classification](mcp-budget-lines.md) · [Agent evaluation](mcp-agent-evaluation.md)
