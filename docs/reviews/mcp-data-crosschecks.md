# Production MCP data cross-checks · 2 December 2026

Six public domains were sampled anonymously. MCP and GraphQL agreed on every numerical field compared. Check the qualifications below when using these examples for review. Both interfaces read Transparenta.eu’s serving data. Agreement between them tests the API representation. External publications independently confirm the selected national budget, election and territorial figures.

## Cluj-Napoca’s 2024 expenditure

For CUI `4305857`, the 2024 point in `get_budget_timeseries` is **2,799,613,191.74 RON**. The request used `EXECUTION_DETAILED`, `EXPENSE`, `YEAR` and `TOTAL`, omitting `mainCreditorCui` to include all creditor rows. GraphQL `budgetTimeseries` returned the same decimal with `yearFrom: 2024, yearTo: 2024`. GraphQL `budgetEntitySummary` returned exactly one detailed annual execution row for this entity and year, with the municipality itself as main creditor. Its expense, income and balance were 2,799,613,191.74 RON, 3,444,822,659.28 RON and 645,209,467.54 RON. The MCP snapshot reproduced that row.

The submission example can use the expense figure for the municipality’s **own detailed execution**. The number excludes the broader principal-creditor reporting scope. A snapshot showing just one of several creditor rows would require the timeseries check. The production MCP link to `/buget/4305857` returned HTTP 404. The public entity page opens with a principal-creditor view, so its default totals represent a different scope. The GraphQL report catalog found 12 detailed reports for this CUI in 2024 and identified the December 31 ANAF FXB-EXB-900 report, ID `aa0bd0112a9ac3450792a2c9ea328cf5fb76b3ccb70a29afbbd6b34a9341e191`. Its public XML link returned HTTP 403, so this check could not independently sum the publisher’s rows. [Municipal entity page](https://transparenta.eu/entities/4305857) · [ANAF December 31 report](https://static.anaf.ro/rapfxb/LOT538/20241231_FXB-EXB-900_TREZ216_4305857_4305857_02_87716312.xml)

## National budget approval

`get_budget_approved_totals` and `budgetApprovedTotals` returned **357,353,033 thousand lei** for approved 2025 state-budget revenue. The selected edition was `2025:law_2025_as_sent_to_monitorul_oficial`, fund `STATE_BUDGET`, total `REVENUE_TOTAL`, measure `APPROVED`, year 2025. Both returned one available match in snapshot `a1.88338fdfc33e90b8811f66713ae1f258`, Annex 1, record 0, field `PROGRAM_2025`, printed token `357.353.033`. The independently published Annex 1 of Law 9/2025 gives exactly this number at chapter 0001, subchapter 01, in its “Program 2025” column. The MCP source document included a SHA-256 digest and a null URL. [Law 9/2025 including Annex 1, ANAF](https://static.anaf.ro/static/10/Anaf/legislatie/L_9_2025.pdf)

## Direct acquisitions

`aggregate_procurement_da_totals` and `procurementDaTotals` returned **76,163,276.23 RON excluding VAT** for accepted direct acquisitions finalized on 19 May 2025, nationwide. Both inclusive date bounds were `2025-05-19`. Of 9,945 purchases, 9,940 contributed to the amount. The symbolic-price count was 36. Both interfaces identified the same data and disclosure timestamp, `2026-12-01T08:49:51.114889Z`. This is a check of the published direct-acquisition release across interfaces. The underlying SEAP records were not independently totaled.

## Presidential runoff

`list_election_contests` returned the national presidential contest key `ro:presidential:2025:2025-05-18:president:national`. Using that key with occurrence `ro:presidential:2025:2025-05-18`, office `president` and scope `national`, both `get_election_result` and `electionResult` returned **6,168,642** and **5,339,053** votes. Their shares were 53.60% and 46.40% of 11,507,695 valid votes, including the diaspora. The court’s Decision 43/2025 confirms both vote totals and names Nicușor-Daniel Dan and George-Nicolae Simion respectively. All four turnout figures also agree with the decision: 17,996,537 registered, 11,641,999 voters, 11,507,695 valid votes and 134,234 invalid votes. The API labels the registered and invalid counts `UNCHECKED` even though this independent spot check found the same numbers. [Decision 43/2025, cited original](https://legislatie.just.ro/Public/DetaliiDocument/298229) · [Court decision, paragraph 7, copy inspected](https://www.stiripesurse.ro/media/documents/202505/media-174790782008932800.pdf#page=2)

The live MCP labels the second tally with the party name “ALIANȚA PENTRU UNIREA ROMÂNILOR”. A response naming the candidate needs evidence linking that figure to George-Nicolae Simion. Omitting the contest key requests an office aggregate. Both interfaces returned an empty result for that aggregate, even though the national contest result exists.

## Territorial reference

`get_reference_territory` and `referenceTerritory` agreed for SIRUTA `54975` on identity `1373`, municipality `MUNICIPIUL CLUJ-NAPOCA`, county `CLUJ` / `CJ`, region `Nord-Vest`, and null NUTS code. The municipality’s published list of polling stations independently pairs the locality with SIRUTA 54975. [Cluj-Napoca municipal reference](https://primariaclujnapoca.ro/informatii-publice/comunicate/comunicat-2239/)

## PNRR release status

`get_pnrr_status` and `pnrrCurrentRelease` returned the same release ID, dates and three data-source statuses. Release `pnrr-release-v1:pnrr-v2-20261115T091135Z-05faffb56fa9` is `degraded`. MIPE indicators and projects are served from the 15 October 2026 source snapshot. The ORDS payments capture reports `abstained` with reason `ords_payment_amounts_withheld`. These checks verify that MCP communicates the serving release’s limits. They do not measure actual payments.

## Legal citation coverage

Production `get_legal_act` returned “No matching act” for both `legea 9/2025` and `Legea nr. 9/2025`; GraphQL `legalAct` returned null for the first form. The same bare-citation syntax resolved `legea 10/2025` to act 158639. Law 9/2025 is the published state-budget law, and the separate budget module returns its approved revenue. The public legal index’s coverage of the requested citation is incomplete. [Chamber of Deputies record for Law 9/2025](https://www.cdep.ro/ords/pls/legis/legis_pck.htp_act?an=2025&nr=9)

A search for the exact string `legea 9/2025` returned Law 78/2025 first. A title search returned Law 10/2025 first, a different law concerning social insurance. Neither result supplies an exact ID for the state-budget law. Outgoing references from the promulgating Decree 59/2025 (act 158637) and the correction (act 158959) both explicitly name the state-budget law but return `resolution: unresolved` with no target act ID. Substituting the first search hit would misidentify the law. Searching with a year filter requires the operator form `{"year":{"eq":2025}}`. A bare `{"year":2025}` returned a 2024 act without a validation error.
