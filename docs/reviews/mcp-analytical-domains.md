# Analytical answers across five datasets

A useful answer identifies the unit, population, period and evidence for each comparison. The examples below use invented records. The public tool IDs and endpoints stay the same. In the in-app agent the first menu still holds at most five data tools. A single expansion can expose additional registered operations. It returns no data.

The [comparison guide](mcp-analytical-capabilities.md) covers budgets, company cohorts, procurement, Parliament, legislation and PNRR history.

## Find the right evidence

| Question                                                  | Tools                                                                                                                                                                       | What can be established                                                                                                                                                              |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Which public enterprises report to an authority?          | `search_public_enterprises`, `get_public_enterprise_profile`, `list_public_enterprise_indicators`                                                                           | Current members, reported authority edges and dated indicator cells. Historical membership by itself gives no effective date or ownership percentage.                                |
| Who led locally and across the whole contest?             | `list_election_events`, `get_election_event`, `list_election_contests`, `get_election_result`, `list_election_result_scopes`, `list_election_competitors`                   | Ballot dates, rounds, jurisdiction, reported tallies and available shares. A lead alone does not establish election. The event-wide competitor list does not establish who advanced. |
| Which population or monetary series is comparable?        | `search_ins_datasets`, `resolve_ins_territory`, `get_ins_series`, `get_ins_territory_snapshot`                                                                              | A dated series can supply exact observations by territory, period, unit and category. Latest default values can have different periods.                                              |
| What did a municipal disclosure check find?               | `resolve_primarii_filters`, `list_primarii_entities`, `get_primarii_entity_transparency`, `aggregate_primarii_transparency`                                                 | Recorded category checks, status groups and available staffing evidence. No salary amounts or compliance verdicts.                                                                   |
| Which organisation and fiscal year does a record support? | `get_ngo_registry_coverage`, `list_ngo_registry_records`, `get_ngo_registry_record`, `get_ngo_registry_profile`, `get_ngo_profile_overview`, `get_ngo_organization_profile` | Observations, candidate profiles, tax observations and published statement cells. A public-utility flag alone cannot establish funding.                                              |

### Public enterprises

`filter.authorityCuis.in` selects current control records. `filter.currentOnly.eq=false` also admits historical members. A formatted CUI takes the identifier path. Name lookup considers at most 50 identity candidates before applying registry filters. A blank name is accepted alongside a real filter. A blank name alone could otherwise broaden the search.

The indicator filters are `years.in`, `kpiCodes.in` and `sourceSheets.in` inside `filter`. Keep the requested sheet, version and unit together. Version labels have no implied order. A null `snapshotId` leaves coverage unknown. With a snapshot, `meta.next` may require another page.

> RO — „În foaia Raport, versiunea B, cele două valori sunt 1.500,50 și 300,25 mii lei. Restanțele însumează 1.800.750 lei. Datele nu confirmă o plată.”
>
> EN — “The register identifies a controlling authority. It gives no effective date or majority stake for 2022.”

### Elections

The contest list identifies races for an `occurrenceKey`. An event also exposes `offices[].contestKey` when the office has exactly one contest on that ballot day. The grouped read returns no key for zero or several contests. A key does not guarantee local results. A single national contest can have local results. A lookup without the contest key can miss them. `contestKey` selects a specific contest, and `scopeKey` identifies the place within it. Office-level figures may be available separately. County and diaspora parliamentary queries can also resolve a constituency total.

When `get_election_result` returns a result with `participation: null`, `meta.turnoutBlockers` identifies the affected count and reason. For example, `POSTAL_VOTED_ENVELOPES` concerns received envelopes in the numerator. `POSTAL_REGISTRATIONS_NOT_IN_SOURCE` concerns the denominator. The two raw counts can still be present. Their ratio cannot establish a turnout ranking across those scopes. A computed rate can use an `UNCHECKED` figure, so calculation alone does not establish independent verification.

A valid-vote share requires compatible counts. A suspect tally or valid-vote denominator leaves the corresponding share unavailable across MCP, REST and GraphQL. Raw values and flags remain visible. Missing or suspect registrations can prevent a turnout calculation while the vote share remains usable. Combine disjoint raw counts before dividing. Exclude overlapping aggregates and additional mandate phases.

> RO — „În prima localitate sunt 0 voturi din 580 valabile. În a doua sunt 110 din 440. Împreună înseamnă 10,78%. Nu pot stabili prezența cumulată deoarece numărul de alegători înscriși este suspect.”
>
> EN — “Salcia led in the locality with 576 of 960 valid votes. Cobalt led nationally with 52%. These figures alone do not certify the elected candidate.”

### INS statistics

A snapshot is a latest-default lookup. Historical periods and source dimension pins belong on `get_ins_series`. Look at `dataStatus`, `matchStrategy`, `period`, `unit`, `scaleFactor` and `currency` for each dataset. `meta.withData` counts observations, including null cells. `meta.withValue` counts non-null values, including zero. `meta.notReturned` lists distinct requested codes that were omitted. The original `requested` count includes repeated entries.

Use one publication when paging a source series. A missing default does not establish that the dataset has no rows. A series with no municipality coverage cannot answer a municipal share question. An amount in euros can be an alternative presentation of the same quantity in lei.

> RO — „În 2020, municipiul reprezenta 150.000 din cei 400.000 de locuitori ai județului, adică 37,5%. Județul reprezenta 4% din populația națională din aceeași serie.”
>
> EN — “The county amount increased by 300,000 lei, or 25%. This dataset has no locality-level numerator for the municipal share.”

### Municipal transparency

`filter.county.eq` uses the recorded county spelling. `missingCategory.in` reads the stored list of missing required categories. `publishesCategory.in` selects current checks, optionally qualified by `categoryState.eq`. The default is `found`. A state by itself cannot identify the category.

Each `category_coverage` row counts one current check per municipality with a recorded state for that category. `recordedChecks` includes found, not found, blocked and unknown. `meta.uncheckedCategories` identifies categories with no checks in the selection. To calculate how many municipalities have no check for a particular category, subtract its recorded count from the distinct municipality count for the same filters. An unknown check is already included. The profile's document inventory can span snapshots.

> RO — „Organigrama a fost găsită la 45 din 60 de verificări, iar numărul de angajați la 41 din 55. Diferența este de circa 0,45 puncte procentuale. Niciuna dintre verificări nu acoperă toate cele 80 de primării.”
>
> EN — “Twelve searches found no salary information. Fifteen were blocked, three were inconclusive and twenty had no recorded check. We cannot say how many town halls failed to publish.”

### NGOs

An observation ID identifies a row in one edition. A literal registry number can identify several candidates. Report the identity method and any conflict. Different names need not mean different legal entities. A historical observation's `snapshot.sourceUrl` identifies the source edition. Its `link` can navigate to the current registry, as indicated by `meta.linkScope`. The list link opens the selection at its first page.

The admitted tax ID links an organisation to its available statement years. `financialYears` accepts one to three distinct years. `meta.notReturned` describes the requested years missing from the response. A blank cell, a reported zero and a year without a statement are distinct. Use `fiscalYear` for the period and check the meaning of each indicator in that year's dictionary. Some labels are reused across years. Quality flags prompt review. A fiscal `queryDate` dates a check. `inactivatedOn` or `reactivatedOn` can establish an effective date when supplied. An inactive tax status does not establish dissolution.

> RO — „Cinci observații folosesc trei numere de registru. Două observații menționează utilitatea publică. Nu pot deduce câte persoane juridice sunt sau dacă au primit bani.”
>
> EN — “Income rose from 200,000 lei in 2021 to 250,000 in 2022. The 2023 statement was unavailable. The aid field was blank in 2021 and reported zero for 2022.”

## Replay and grade

The [bilingual cases](../../tests/fixtures/mcp-eval/analytical.json) give candidate tool paths. The [evidence checks](../../scripts/mcp-eval/analytical_evidence.py) accept successful structured replies from the controlled synthetic fixtures. They compare specific identifiers and amounts. They are unsuitable for grading changing live data. The illustrative aid indicator in these cases has no general code mapping.

```sh
python3 -B -m unittest discover -s scripts/mcp-eval -p test_analytical_evidence.py
pnpm exec vitest run tests/unit/agent/tool-turn.test.ts tests/unit/shared/kernel-mcp-input-schema.test.ts
pnpm exec vitest run tests/unit/public-enterprises tests/unit/elections tests/integration/elections tests/unit/ins-native tests/unit/primarii-transparency tests/unit/ngos
pnpm eval:mcp
```

For example, `missing("salary", results)` returns the evidence still needed for the salary comparison. Supply the returned structured bodies in order. Even an empty set only means that the supporting facts are present. Review the answer independently for the requested amounts, scope, uncertainty, additional claims and the exact links available to the reader. Preserve calls beyond the budget as failed attempts. Count provider input tokens and UTF-8 bytes separately.

The tests use synthetic data. No provider account is needed for these checks. Keep raw model output, local paths and account details out of Git. [Tool selection](mcp-tool-selection.md) explains what is active in each host.
