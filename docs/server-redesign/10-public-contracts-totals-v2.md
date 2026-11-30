# Public contracts: totals v2 (design note)

**Status:** planned. The owner approved the simple shape on 20 Nov 2026 (recorded by procurement-prod in ea0e1dfb4). No code until procurement-prod's money-fact schema and label table land.

## Why

The owner (20 Nov): "I will not force a total in the API layer. That is something we can define from the client. The important part is to have the flexibility of filtering by different procurement, different statuses to have a total value for those filters."

Today the spend gate decides whether a total **may be shown**, and abstains otherwise. Totals v2 **sums what the filters ask**. Each answer also explains, with counts, what went in and what was left out.

**No stored rules.** There are no rule ids, rule versions or rule dictionary. A total is defined by its filters alone:

- The API composes the explanation from the filters it actually applied.
- Profiles (presets) live in the client and expand to filters. The URL keeps the expanded filters.

## Data (procurement-prod)

- **One money-fact table** in ClickHouse, covering direct acquisitions (DA), contract awards (CA) and notices.
  - One row per record per `value_kind`, latest version only.
  - A check that no record appears twice under one `value_kind`.
- **Each row carries** the original currency, the amount in lei, and the VAT basis as published (with VAT, without VAT, or unknown).
- **Contract-award contracts** are counted once across notice versions, keyed on contract number plus conclusion day.
  - A head that is not yet confirmed is included and flagged.
  - A ceiling taken from a list value is flagged.
- **A small label table:** a RO/EN name and a one-line meaning for each status, value kind and procurement kind. The API reads its labels from it and never writes them.

## Defaults (owner, 20 Nov)

| Filter      | Default                                                                                                                              |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Status      | Awarded only                                                                                                                         |
| VAT         | Summed as published, with no conversion. The answer shows the mix (with VAT, without, unknown). VAT basis is also a filter.          |
| Currency    | Totals in lei, plus subtotals per original currency on request. A CA currency the portal has not named yet is keyed `portal:<id>`.   |
| Title (`q`) | A totals filter. Titles are gated by the free-text rule, so a `q` total counts only titles the API may serve (PROC-37DX, PROC-R87F). |
| Joint wins  | Counted once in market totals. The per-firm split is deferred (PROC-4JSX).                                                           |

**Supplier-scoped totals:** joint contracts are left out of a firm's sum, and the answer reports exclusion `association_unattributed` with its count ("N joint contracts, value not attributed"). There is no split rule.

## v1 scope (kept small)

One batch read, totals only. Breakdown, series, concentration and value-sorted records come later as separate steps, under the client rules below.

### Request

`procurementTotals(requests: [ProcurementTotalRequest!]!)` takes at most 8 requests per field. MCP serves the same as the tool `aggregate_procurement_totals`. The 8-request cap is per field, so GraphQL aliases can repeat it; the per-pod read cap still bounds the load.

| Field               | Meaning                                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`                | A client key, echoed back.                                                                                                                 |
| `filters`           | See the list below.                                                                                                                        |
| `valueKinds`        | `awarded`, `reported`, `estimate`, `framework_ceiling`, `calloff`, `modification_delta`, …: one total per kind, never summed across kinds. |
| `currencySubtotals` | Boolean; adds a subtotal per original currency.                                                                                            |

**Filters:**

- procurement kind, contract kind, status keys (`published` is the status of market consultations and advertising notices, which award nothing; it is left out by the awarded default);
- date range, on the day the money happened (`award_day`: DA finalization, CA conclusion, notice publication; fixed per procurement kind, so not a filter);
- buyer; supplier (D6-aware: a withheld supplier matches nothing);
- CPV levels; county or SIRUTA;
- VAT basis;
- title `q`.

### Answer, per request

- **Echo:** `id`, `factBuild` and `disclosureKey`. `disclosureKey` is `off`, `unavailable` (never cache) or the supplier_privacy publication; clients key caches by (factBuild, disclosureKey).
- **D6 now, not only as of the build:** a supplier filter is checked against the current publication as well as the build's supplier map. A code that is not public matches nothing, answers the `withheld_d6` note with no count, and is never echoed (`filtersApplied.supplierCode` is null). A publication during a supplier read asks for a repeat.
- **`filtersApplied`:** the resolved, canonical filters, including the defaults that were applied.
- **`included`:** the procurement kinds, statuses and value kinds the filters select, as `{key, labelRo, labelEn, meaningRo, meaningEn}` from the label table (the explanation calls them "Selected"). Records within that selection that are not counted are in `exclusions`, with counts.
- **`totals`:** one entry per value kind, `{valueKind, sumLei, recordCount, withValueCount, vatMix: {withVat, withoutVat, unknown}, currencies?: [{currency, sum, count}]}`. Money is decimal strings.
- **`exclusions`:** a list of `{key, labelRo, labelEn, count, valueLei | null}`.
  - Keys, one per record in this order: `status:<status>` (a status not asked for; `identity_review` has its own key), `not_additive` (an asked status whose value is not summed, e.g. notices, which award nothing), `no_value`, `undated` (only with a date range), `association_unattributed` (only under a supplier filter).
  - A status a newer build adds before the API knows it still appears as `status:<status>` with its count, so the invariant holds; it becomes a filter value when the API adds it.
  - `withheld_d6` is a note with no count, not an exclusion.
  - Rows that are included but flagged (unconfirmed heads, list-value ceilings) are reported as `flags` with counts.
- **`disclosures`:** included records reported with their count and money, `{key, labelRo, labelEn, meaningRo,
meaningEn, valueKind, count, valueLei}`: `withheld_supplier` (records whose supplier D6 withholds) and, without a
  supplier filter, `joint_win` (contracts won jointly; PROC-006, root 29 Nov). Under a supplier filter joint wins are
  the `association_unattributed` exclusion instead, so no answer counts them twice. `joint_win` takes its label from
  the label table's `flag:joint_win`. Disclosures are already in the total and may overlap (a joint win whose
  supplier D6 withholds is in both): never add them up. `joint_win` follows the record's joint-win flag, so it
  can differ from the analysis supplier breakdown's `joint` bucket, which holds the records with no single supplier
  reference (a joint win with a withheld supplier sits in its `withheld` bucket).
- **`explanation`:** `{textRo, textEn}`, composed by the API from `filtersApplied`, the labels, the exclusions and the flags. The client prints it verbatim.
- **`allowed`:** `{valueKinds}`, the value kinds that are summed for the asked procurement kinds (DA: awarded; CA: awarded, framework ceiling, modification change; notices: none), taking over the role of `moneyVerdicts`. Orders join with the value-sorted records step.
- **Failures:** a missing fact table or label table answers `ServiceUnavailable`, failing closed and never a guessed total. An unknown filter key or value answers `InvalidInput` naming the field.

### Rules that do not change

- D6 and the privacy gates stay. They are not quality gates.
- Quality no longer abstains. The population is what the filters select (procurement and contract kind, value kind, buyer, supplier, CPV, place, VAT basis, `q`, and the date range, which keeps undated records). Within it, every record that is not counted is listed in `exclusions` under one key, with counts. Records outside the selection (a dated record outside the range, another buyer) are not part of the population and are not exclusions.

### Tests (on real dev data as well as fixtures; reported with the first deploy)

1. **Invariant:** for the same filters, per `valueKind`, the included records plus every exclusion equal the population.
2. **Equality:** a firm's total equals its supplier-breakdown row under the same filters, sum and count. This applies once the breakdown v2 step exists. Until then, v1 checks the firm's total against the legacy supplier breakdown's attributed figures, reported as a comparison and not asserted.

### Load

One read per distinct non-status filter set (lists are sorted, so equal sets in another order share it), through the per-pod cap of 3 ClickHouse reads shared with every other ClickHouse read. A busy pod answers GraphQL `SERVICE_UNAVAILABLE` with `extensions.retryAfterSeconds` (a resolver error: HTTP 200) and MCP `errorType: ServiceUnavailable` with `retryAfterSeconds`. A missing build table also answers ServiceUnavailable.

## Rules the later steps must follow (client, 20 Nov)

1. **`association_unattributed` applies to every per-firm sum,** not only the firm's own total:
   - the supplier ranking (breakdown by supplier, which replaces `valueWithheldAssociationSum`);
   - top-1/top-5 concentration;
   - the supplier profile.
     A firm's ranking value equals its page value.
2. **Every money read returns the explanation** (included and excluded, with counts): breakdowns and series as well as the headline totals.
3. **Records sorted by value use the same defaults** (awarded only, the VAT and currency notes), so the list and the total describe the same set.

## Existing callers

- `procurementStats`, `procurementSeries`, `procurementBreakdown`, `procurementRecords` and `moneyVerdicts` stay unchanged on the legacy facts until the client has moved.
- Old fields are marked `@deprecated` once the client confirms. They are deleted only after that, with the owner's sign-off.

| Today                                                   | v2                                                    |
| ------------------------------------------------------- | ----------------------------------------------------- |
| `recordCount`, `withValueCount`                         | The same names, on each total                         |
| `valueAwardedSum`                                       | `totals[awarded].sumLei`                              |
| `avgValueAwarded`                                       | Derived (decimal: sum ÷ withValue)                    |
| `undatedInScope`                                        | `exclusions[undated]`                                 |
| `moneyVerdicts`                                         | `allowed`, plus the exclusions                        |
| Breakdown `shareOfScope`, `valueWithheldAssociationSum` | Breakdown v2 (`exclusions[association_unattributed]`) |
| Series, top-1/top-5 concentration                       | Their v2 steps, under the same filters                |

## Rollout

- Behind `PROCUREMENT_TOTALS_V2`, default off.
- The fact table and the label table are probed per request, so nothing depends on them existing.
- Review by Sol at xhigh; pre-push and pre-sync notices to root.

## The analysis contract grain from the money build (PROC-KB0Z, 28 Nov)

Root's decision (28 Nov): with legacy procurement retired, the analysis API's `contract` grain is read from
the money build, behind `PROCUREMENT_CA_ANALYSIS_ENABLED` (default off; on for Chronos dev only). Slice a
serves stats and series; slice b adds breakdowns (procedures included: money build 2 carries the procedure
type).

- **Same facts as totals.** The source reuses `moneyWhere`, the build's floor (`servedCaFloor`), the totals'
  D6 rule and `exclusionOf`, so a figure equals `procurementTotals` for the same keys.
- **Counts (root, 28 Nov).** `recordCount` is the record population: every contract-award record of the
  scope, any status, one per contract (`awarded` for ordinary contracts and call-offs, `framework_ceiling`
  for framework agreements). With no window it equals totals' `population` count; with a window it counts
  the dated records in it, as the contract-award views' lists do, and undated records are `undatedInScope`
  (so `recordCount + undatedInScope` is totals' windowed `population`).
  `withValueCount` and every lei figure are the records totals count. A supplier scope leaves joint wins out of
  money and reports their money as `valueWithheldAssociationSum`.
- **Record kinds.** An unset `frameworkRole` counts ordinary contracts and call-offs, never a ceiling (the
  legacy default counted standalone or unstamped contracts only). `framework_ceiling` selects framework
  agreements, whose money is the ceiling; `all` selects both.
- **Build id.** The money build id followed by the floor day (`YYYYMMDD`): a floor that moves under one build
  is a new build for pins and caches.
- **The floor as a field (client, root 30 Nov).** Every contract block and records page from the money build
  carries `meta.caAwardDayFrom` (YYYY-MM-DD, the floor its figures count from, the same day as in the build id;
  null on other grains), so a client reads it rather than parsing the build id. A contract award refused as
  before the floor (`NOT_FOUND`, `extensions.reason` `OUTSIDE_PUBLISHED_WINDOW`) carries `extensions.floor`,
  the release's published floor.
- **Breakdowns (slice b).** By authority, supplier, CPV division, group, class, category and code
  (canonical 8-digit level keys; a code coded at a coarser level is unknown), procedure type (the portal
  label, as money build 2 carries it) and buyer county. One statement per breakdown tallies each key by the
  totals rule; the totals are the sums of the same rows, so buckets reconcile by construction.
- **Supplier buckets.** A firm's bucket holds the contracts it won alone, so its ranking value equals its own
  page value. Key `withheld` holds every supplier not named (under D6, or without a public id in the build;
  a code today's D6 set no longer lists is folded in before ranking). Key `joint` holds every contract won
  jointly, unattributed. Both are always returned as their own top buckets after the ranked firms, outside
  `topN` (client, 28 Nov). Names come from the direct-acquisition names gate of the DA publication the
  request reads, for that answer only; a ranked code whose naming may not be shown abstains the breakdown.
- **Kept supplier rankings (PROC-82X4 slice 1, root 29 Nov).** The names gate costs about 0.45 ms a code
  (a national 2025 ranking clears 9,654 codes: 4.4 s on prod, 29 Nov), so each process keeps a supplier
  ranking's skeleton: which codes rank, their figures, and the withheld / joint / other fold. Its key is
  the scope, `topN`, `rankBy`, the money build and floor, the D6 publication (`disclosureKey`, which every
  D6 change and every naming refill moves) and the DA publication of the names gate. Names are never kept:
  every request reads the clearance and name of each code it shows, fenced by code, and recomputes in full,
  uncached, when one no longer clears. One computation runs per key, and at most two full supplier rankings
  run at once in a pod (at most eight more wait, each up to 5 s, then are refused as busy and retryable; an
  admitted read past 30 s frees its slot and answers a retryable timeout). At most 64
  skeletons are kept, least recently used dropped first, each for at most 30 minutes, under a fixed-size key
  digest with at most `topN + 4` buckets (under 2 MB a pod). Nothing is kept without a D6 stamp, for a
  supplier-scoped ranking, for a ranking that shows no firm, or for an abstention or error; answers stay
  `no-store`. Once a breakdown or facets answer is built, every code a names-gated block shows (v3 direct
  acquisitions, money-build contract awards) is re-cleared through the names view, then checked against a
  fresh D6 publication last; the answer is refused as retryable if one no longer clears or is no longer
  public (a hide, the view's grant revoked, or a D6 removal during the request). Residual: a clearance change with no stamp (none
  is possible today: the view's `code_shown` is constant true and naming rows move the stamp) would leave a
  tail code's money in `other` rather than `withheld` until the next stamp; aggregate only, no code shown.
- **Withheld supplier scopes.** A supplier scope the build reads nothing for (not public now, or no public
  id) abstains with a caveat, as totals answer `withheld_d6`, never "0 contract awards".
- **Records (owner via procurement-prod, root 30 Nov).** `procurementRecords` lists the records one stats
  block counts. Ids, order and total come from the money build with the stats' own WHERE and shapes (dated
  only in a window), so `total` is the block's `recordCount`; date, `valueRon`, status, kind and CPV are the
  build's, and `valueRon` is the lei the figures count (null where they count none, as a joint win in a
  supplier scope), so the values sum to `valueAwardedSum`. Every order ends in the record id. Title, buyer
  and supplier come from the contract-award views by key (`ca_records_public` and its winners, gated as those
  surfaces gate them; a build id the release re-keyed through `ca_record_keys_public`); a joint award, or a
  winner the gate withholds, names no supplier. A build record the release no longer holds is still listed,
  with the build's fields only and `detailsAvailable` false, and the page says how many; with the views off
  or unreadable every row is listed that way. A withheld supplier scope abstains as its stats do. Answers are
  `no-store`. Under money build 2 and release 2, 642 of 859,630 listed ids (0.07 %) have no details
  (procurement-prod, 30 Nov); build 3 lines them up.
- **Not served yet.** Concentration, distinct counts and the other dimensions (status, record kind,
  framework role, buyer region and SIRUTA) abstain on this source (`GENERATION_LACKS_CAPABILITY`) rather
  than fail a request. Buyer region and SIRUTA, status, title search and value bounds are refused by name
  as scope fields. Supplier geography stays refused (capability `supplierGeography`, D4/M3).

## One supplier-code rule on every surface (PROC-DG0B, 28 Nov)

Root's decisions (28 Nov), all fail closed. A supplier code may scope a read, key a ranking, name a row or be
echoed only when D6 lists it public AND the names view (`procurement_v3.supplier_names_public`) has a row that
shows it (`code_shown` true). One predicate decides it: `clearsSupplierCode` in `core/supplier-naming.ts`.

- **No row is not cleared.** The view holds a row per `supplier_naming` row, not per D6 code (procurement-prod,
  28 Nov), so a code the naming refill has not reached yet (release 2's new public codes, between the publish
  writes and the refill) has none. On 28 Nov: 0 of 145,790 D6 codes lacked a row, and `code_shown` is true by
  construction (view 120010).
- **No registry fallback.** Without the view's grant every supplier is hidden: rows and rankings are withheld,
  supplier scopes match nothing. The pre-grant registry rule (`party_public_names`) bypassed `code_shown`.
- **Supplier scopes.** DA analysis (`supplierCui`, every shape) and the DA release filter
  (`supplierFiscalCode`, purchases and totals) look the code up in the read's own snapshot; an uncleared code
  matches nothing, exactly like a code D6 withholds (no separate abstain that would tell which codes D6 lists
  but the view hides). The contract grain abstains. `procurementTotals` withholds the filter (`withheld_d6`,
  `filtersApplied.supplierCode` null), clearing a batch's codes in one read after D6 and before its fresh D6
  check.
- **Echoes.** `canonicalScope` names a supplier code only when every block's key is the current D6 key and the
  view clears it; otherwise `supplierCui=withheld`.
- **Rankings and rows.** The contract ranking folds an uncleared code into `withheld` before the cut. The DA
  ranking refuses the breakdown when a ranked code has no row or a hidden one, as for a hidden code before (a
  fold before ranking comes with PROC-82X4). DA rows (purchases, analysis records) and contract-award rows
  serve such a supplier withheld.
- **Caching.** Clearance is view state no key covers, so every answer with a supplier scope or a supplier
  filter is `Cache-Control: no-store` (analysis, `procurementTotals`, the DA release list and totals), and so is
  every GraphQL answer that serves a DA supplier's identifier (a DA party's `fiscalCode` or `partyId`, a DA
  supplier ranking's keys, DA supplier totals groups, a DA record's supplier `cui` or code-only `displayName`),
  named or not.
- **Races.** A lookup and its read share a snapshot (DA) or are bracketed by the D6 key checks (totals, the
  contract grain); a publish between them is refused as before. A view-only change during a request (a revoked
  grant) is caught after the answer: an answer that echoes a code, and a supplier-filtered total, re-read the
  clearance and are refused as retryable if it is gone; the DA release's after-read settlement also refuses a
  read the view's grant was revoked during. A grant revoked between the view's privilege probe and its read clears
  nothing, the same answer a D6-withheld code gets (the standalone and contract-grain lookups; a DA read's own
  lookup errors instead, retryably). A naming row that appears mid-request comes with a publish, which the reads
  refuse.
- **Code form.** `0014399840` is `14399840` on every lookup (D6, the view, the build's supplier map).
- **Retained exceptions (owner decisions, unchanged).** Two paths show a code that D6 does not list, and both
  need a view row that shows it, so the view rule holds: step 2b DA rows (a code shown without D6, row level only,
  never a scope, bucket or count) and the contract-award winner gate for registry-named companies seen only in
  awards (owner, 25 Nov).
- **Known, for PROC-82X4.** DA supplier counts (`groupCount` of supplier totals, distinct suppliers,
  concentration) still count a D6-public code without a view row as its own supplier, with no code or name;
  folding it before grouping comes with the fold-by-exception change. The legacy ClickHouse grain (off on
  Chronos dev, the v3 rollback) applies the view to supplier scopes; its rankings and records keep D6 alone.
  The contract grain needs the DA v3 grain on (as on Chronos dev): without it the grain reads no names gate, so
  its supplier answers abstain while the scope echo may still name a cleared code.
