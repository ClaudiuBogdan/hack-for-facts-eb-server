/**
 * Companies module — GraphQL SDL slice (plan §6). All types `Company*`-prefixed
 * (§14.8); extends root `Query` + `type Entity`. The `CompaniesFilter` input is
 * GENERATED from the §7 spec via the kernel `toGraphQLInput(spec)` so REST/GraphQL/
 * MCP never drift. Kernel scalars (`CUI`, `Money`, `Date`, `BigInt`, `SIRUTA`,
 * `JSON`, `PageInfo`, `Entity`) are referenced, never redefined.
 *
 * Lists are connection-only (cursor); the company list is keyset-paginated by the
 * active sort. `totalCount` is BOUNDED (≤10,000) + `totalEstimated` (§14.4) — a
 * large unfiltered list never `COUNT(*)`s 3.99M rows.
 */

import { toGraphQLInput } from '@/modules/shared/index.js';

import { companiesFilterSpec } from '../../core/filters.js';

const filterInput = toGraphQLInput(companiesFilterSpec);

const objectsAndQuery = /* GraphQL */ `
  enum CompanySort {
    NAME
    REGISTRATION_DATE
    CUI
  }
  enum CompanyResolveDim {
    NAME
    REGNUM
    CAEN
    COUNTY
  }
  enum CompanyMatchConfidence {
    SAFE
    UNMATCHED
  }
  enum CompanyGroupBy {
    COUNTY
    STATUS
    CAEN_DIVISION
  }

  "ONRC registry publication state. A state, never a count: UNPUBLISHED, WITHDRAWN and UNAVAILABLE never mean an empty registry and never fall back to legacy registry rows."
  enum CompanyRegistryState {
    "One accessible edition is published and pinned for this response."
    PUBLISHED
    "No ONRC edition is published."
    UNPUBLISHED
    "The active edition is not available now."
    WITHDRAWN
    "This runtime cannot read the publication (migration or grant missing)."
    UNAVAILABLE
  }
  "A CUI in the pinned scope. NOT_IN_EDITION: no qualified public profile in the pinned edition (absent, held, ambiguous or privacy-hidden) - never 'not legally registered'."
  enum CompanyRegistryCuiState {
    IN_EDITION
    NOT_IN_EDITION
    UNPUBLISHED
    WITHDRAWN
    UNAVAILABLE
  }
  "How a CUI-level value is qualified. A value is shown only for SINGLE_OBSERVATION, CONSISTENT_OBSERVATIONS and (non-geography, non-status) PARTIAL_OBSERVATIONS; MULTIPLE_VALUES, MISSING and UNRESOLVED carry no value."
  enum CompanyRegistryBasis {
    SINGLE_OBSERVATION
    CONSISTENT_OBSERVATIONS
    PARTIAL_OBSERVATIONS
    MULTIPLE_VALUES
    MISSING
    UNRESOLVED
  }
  "Evidence completeness of the CUI's CAEN/status observations. Only COMPLETE / COMPLETE_EMPTY support a negative (absence) answer."
  enum CompanyRegistryCoverage {
    COMPLETE
    COMPLETE_EMPTY
    PARTIAL
    UNRESOLVED
  }
  "ONRC_EDITION: the pinned edition's qualified public name. CORE_ORGANIZATION: the directory spine's name (platform identity hub), not an observation of this edition."
  enum CompanyNameSource {
    ONRC_EDITION
    CORE_ORGANIZATION
  }
  "Where a compatibility status label comes from: this API's static nomenclature, or the code itself. Never an ONRC-observed label."
  enum CompanyStatusLabelSource {
    API_NOMENCLATURE
    CODE
  }
  enum CompanyLegalPersonEligibility {
    ELIGIBLE
    EXCLUDED
    UNRESOLVED
  }

  "The ONRC registry envelope every registry-bearing response carries, empty results included. Bind cursors, caches and saved views to scopeKey; read it fresh with companyRegistry."
  type CompanyRegistryEnvelope {
    "Always onrc."
    source: String!
    state: CompanyRegistryState!
    "The pinned edition; null unless PUBLISHED."
    editionId: BigInt
    sourceSnapshotId: String
    "ONRC's publication date of the edition's source files (civil date)."
    sourcePublishedAt: Date
    interpretationVersion: String
    dimensionPolicyVersion: String
    "The legal-person eligibility policy every profile of the edition carries; null when the edition shows no public profile."
    eligibilityPolicyVersion: String
    "Version of the published edition; it changes whenever the published edition changes."
    publicationEpoch: BigInt
    "Version of what the API may show of the companies; it changes with every new edition and at other times. Compare it only for equality."
    accessEpoch: BigInt
    "Fixed text when not PUBLISHED."
    reason: String
    "Opaque key of this scope (state, edition, both epochs)."
    scopeKey: String!
  }

  "A CUI-level value with the basis that qualifies it."
  type CompanyRegistryValue {
    value: String
    basis: CompanyRegistryBasis!
  }
  "The date ONRC RECORDED (civil date, day precision, no time zone) with its basis. Never a founding date, an age or a legally current registration date."
  type CompanyRegistryDate {
    value: Date
    basis: CompanyRegistryBasis!
  }

  "The pinned edition's qualified profile of one CUI."
  type CompanyRegistryCuiProfile {
    identityObservations: Int!
    identifierCount: Int!
    unresolvedIdentifierCount: Int!
    unidentifiedObservations: Int!
    name: CompanyRegistryValue!
    legalForm: CompanyRegistryValue!
    recordedDate: CompanyRegistryDate!
    "Derived geography: complete consensus only."
    countyCode: CompanyRegistryValue!
    "Canonical county name from the territory hub (current presentation data, not edition evidence)."
    countyName: String
    uatSirutaCode: CompanyRegistryValue!
    uatName: String
    "Complete status consensus of every resolved identifier; never a priority pick. Null value on conflict, partial or unresolved evidence."
    statusCode: CompanyRegistryValue!
    caenCoverage: CompanyRegistryCoverage!
    statusCoverage: CompanyRegistryCoverage!
    legalPersonEligibility: CompanyLegalPersonEligibility!
    eligibilityReason: String
    eligibilityPolicyVersion: String!
  }

  "One public resolved identifier group: a lookup group of the normalized observed registration identifier, not a legal alias and not a legal registration entity."
  type CompanyRegistryIdentifier {
    "Stable: <editionId>:<identifierKey>."
    id: String!
    identifierKey: String!
    identityRowCount: Int!
    "The PUBLIC status code set."
    statusCodes: [String!]!
    "Any public original 1048 on this identifier, also next to a conflicting code."
    hasActiveObservation: Boolean!
    "Presentation summary of ONE complete identifier; not the active filter and not the CUI status."
    statusSummaryCode: String
    statusSummaryBasis: String!
    statusObservations: Int!
    unparsedStatusObservations: Int!
    countyCodes: [String!]!
    countyBasis: String!
    caenObservations: Int!
    unparsedCaenObservations: Int!
    unknownRevisionCaenObservations: Int!
  }

  "Safe public provenance of one original source row (no manifest, object-store reference, raw token or address)."
  type CompanyRegistryProvenance {
    "OD_FIRME | OD_CAEN_AUTORIZAT | OD_STARE_FIRMA."
    resourceKey: String!
    sourceRowNumber: Int!
    sourceRowSha256: String!
    "The resource's official URL from THIS edition's manifest."
    sourceUrl: String
    sourceFileSha256: String
    sourcePublishedAt: Date
  }

  "One original public OD_FIRME row of the pinned edition."
  type CompanyRegistryIdentityObservation {
    "Stable: <editionId>:<resourceKey>:<sourceRowNumber>."
    id: String!
    identifierKey: String
    name: String
    euid: String
    legalForm: String
    "Civil date ONRC recorded on this row; never a founding date."
    recordedDate: Date
    "date | datetime | blank | unparsed_shape | invalid_calendar | invalid_time."
    recordedDateState: String!
    countyCode: String
    uatSirutaCode: String
    provenance: CompanyRegistryProvenance!
  }

  "A CAEN label from the CURRENT database catalog by exact (revision, code): never frozen in or observed by the edition."
  type CompanyCaenCatalogLabel {
    label: String!
    "caen_<revision>."
    system: String!
    "current_db_catalog."
    source: String!
  }

  "Class state of one ONRC CAEN observation, in evaluation order. Only CLASS rows are classified activity keys; the others stay evidence (listed and counted, never labelled)."
  enum CompanyCaenClassState {
    "A known revision and a 4-digit code with a nonblank catalog label of that exact (revision, code)."
    CLASS
    "Short source code — class/group ambiguous: the original token was not exactly 4 digits and was padded (code is the padded value)."
    SHORT_TOKEN
    UNKNOWN_REVISION
    "No nonblank catalog label for the exact (revision, code)."
    UNLABELED_KEY
    "No parsed code."
    UNPARSED
  }

  "One original public OD_CAEN_AUTORIZAT row of the pinned edition."
  type CompanyRegistryCaenObservation {
    id: String!
    identifierKey: String!
    "code | missing | invalid."
    parseState: String!
    "The parsed code; for SHORT_TOKEN the padded value (class/group ambiguous)."
    code: String
    "known | missing | invalid."
    revisionState: String!
    "rev0..rev3 when known; an unknown revision gets no label."
    revision: String
    classState: CompanyCaenClassState!
    "Set only for a CLASS row: the current catalog label of its exact (revision, code)."
    catalogLabel: CompanyCaenCatalogLabel
    provenance: CompanyRegistryProvenance!
  }

  "One original public OD_STARE_FIRMA row of the pinned edition. Labels stay NULL until a source bundle binding is proved."
  type CompanyRegistryStatusObservation {
    id: String!
    identifierKey: String!
    parseState: String!
    code: String
    label: String
    labelSource: String
    provenance: CompanyRegistryProvenance!
  }

  "Registry evidence of one CUI in the pinned scope. Conflicting public observations are retained and listed, never priority-picked."
  type CompanyRegistryEvidence {
    registry: CompanyRegistryEnvelope!
    cuiState: CompanyRegistryCuiState!
    profile: CompanyRegistryCuiProfile
    identifiers: [CompanyRegistryIdentifier!]!
    identityObservations: [CompanyRegistryIdentityObservation!]!
    caenObservations: [CompanyRegistryCaenObservation!]!
    statusObservations: [CompanyRegistryStatusObservation!]!
    "True when a list reached its bound (200 identifiers, 500 rows per kind); complete counts are on profile/identifiers."
    observationsTruncated: Boolean!
  }

  "A published, accessible ONRC edition a client may pin or compare against."
  type CompanyRegistryEdition {
    editionId: BigInt!
    sourceSnapshotId: String!
    sourcePublishedAt: Date
    interpretationVersion: String!
    dimensionPolicyVersion: String!
    "True for the edition the current scope pins."
    current: Boolean!
  }

  "Compact registry read for client pinning. Read fresh, never cached: metadata only, never an access authorization for cached data."
  type CompanyRegistryCapabilities {
    registry: CompanyRegistryEnvelope!
    scopeKey: String!
    editions: [CompanyRegistryEdition!]!
    "Filter fields evaluated against the pinned edition (refused with SERVICE_UNAVAILABLE when not PUBLISHED)."
    registryFilterFields: [String!]!
    caenRevisions: [String!]!
  }

  "A compatibility status: the code of the pinned edition's complete status consensus, with display text from this API's static nomenclature (labelSource). Never an ONRC-observed label."
  type CompanyStatus {
    code: String!
    label: String!
    labelSource: CompanyStatusLabelSource!
  }
  "A distinct parsed public status code the pinned edition observes, with the edition's observed label (null until a source bundle binding is proved)."
  type CompanyStatusFlag {
    code: String!
    label: String
  }

  "The pinned edition's derived-geography consensus (an address that may contribute derived geography, complete agreement only). SAFE = a UAT consensus value; UNMATCHED = a county consensus without one. Null when neither exists (bases on registry.profile)."
  type CompanyTerritory {
    sirutaCode: SIRUTA
    uatName: String
    countyName: String
    matchConfidence: CompanyMatchConfidence!
  }

  "Deprecated compatibility shape: display is always empty (no address is served); county mirrors territory.countyName; locality is null."
  type CompanyAddress {
    display: String!
    county: String
    locality: String
  }

  type CompanyFiscal {
    vatPayer: Boolean
    "= is_inactive. The ONLY fiscal-inactivity boolean. NOT operating-active; is_active (its exact complement) is intentionally dropped (§13-R1)."
    declaredFiscallyInactive: Boolean
    "The ANAF fiscal CAEN code (TVA cod_CAEN as normalized; legacy field name): a source observation, not a published principal or main activity."
    mainCaenCode: String
    "Source-reported CAEN revision; ANAF TVA publishes none, so it is null (never inferred)."
    mainCaenRev: String
    "No longer served; always null."
    registeredName: String
    "ANAF's state date for this answer (status_date), never the retrieval time; null when unknown."
    asOf: Date
  }

  "Activity: one per (revision, code, class state) the pinned ONRC edition publicly observes (source onrc), then the ANAF fiscal CAEN code (source anaf: a source observation, never a principal or main activity; ANAF TVA publishes no revision). Never older editions, derived comparisons or ANAF's no-activity sentinel."
  type CompanyCaenActivity {
    code: String!
    rev: String
    "ONRC entries: the observation class state (only CLASS carries a label). Null for the anaf entry."
    classState: CompanyCaenClassState
    "Current database catalog label of the row's OWN known revision, for an ONRC entry only when CLASS; null when the revision is unknown (never borrowed from another source or revision, never an edition-frozen label)."
    label: String
    "onrc: observed in the pinned edition; anaf: the ANAF fiscal CAEN code (a source observation, not a principal activity)."
    source: String!
    "current_db_catalog when label is set."
    labelSource: String
    "Read only when selected (with Company.mainActivity, the same statement and recheck). true only on the ONRC CLASS row whose exact (revision, code) is the selected key of the ANAF-ASSUMED main activity, false on the other ONRC CLASS rows, while that assignment is CURRENT in this pinned edition; null otherwise (the anaf row, a SHORT_TOKEN / UNKNOWN_REVISION / UNLABELED_KEY / UNPARSED row even with the same digits, an assignment that is pending, withdrawn, unavailable or absent, a CLASS row the flag view does not list, and every row when the bounded flag list of 2000 keys is unreadable or past its bound; mainActivity itself is still served). An assumption from ANAF, never an ONRC principal flag."
    isMainCaen: Boolean
    "Same gates as isMainCaen: the row's leading-zero-free digits equal the ANAF assumed token's (e.g. ONRC 0610 and ANAF '610'). Distinct from isMainCaen: true on every CLASS row with those digits (several revisions), also when another key was selected or none."
    matchesAssumedMainCode: Boolean
  }
  "Restricted in companies_v2; public profile returns an empty list until an authorized surface is added."
  type CompanyRepresentative {
    name: String!
    role: String!
  }
  type CompanyEuBranch {
    branchName: String
    country: String
    euid: String
    fiscalCode: String
  }

  type CompanyFinancialYear {
    year: Int!
    "Publisher of this statement year: 'anaf' (FY2019+) or 'mfp' (FY2008–2018 bulk). The seam is CHECK-enforced at 2019 — clients should mark it when charting across it."
    sourceSystem: String!
    "The exact ORIGINAL source value, held or not (see qualification): a source observation, not a qualified figure."
    turnover: Money
    "The exact ORIGINAL source value (see qualification)."
    netProfit: Money
    "The exact ORIGINAL source value (see qualification)."
    netLoss: Money
    "bigint as string — source outliers overflow int4; never a JS number. The exact ORIGINAL source value (see qualification)."
    employees: BigInt
    "The 20 typed metrics, exact ORIGINAL source values (see qualification)."
    summary: JSON!
    "Nullable in v2 profiles; canonical statement lines live in companies_v2.financial_indicators."
    lines: JSON
    "Where the statement was published."
    source: CompanyStatementSource!
    "The statement's qualification under the ACTIVE published admission policy. Only REPORTED values may enter a derived figure or comparison; NOT_ASSESSED means no value may (it never means reported)."
    qualification: CompanyStatementQualification!
    "The form this statement is marked with, read only where ONE company's statements are shown (company, companyFinancials). On a FY2019+ statement IFRS means ANAF published it on its IFRS statement layout. Null = not marked: never 'the ordinary form'. Also null on lists and batches (not read there) and when the marker is not readable (CompanyFinancials.ifrsFormYears is then null too). Never join or compare a marked year with an unmarked one. The net result of an IFRS-form statement comes only from qualification.netResult."
    reportingForm: CompanyReportingForm
    "How the form is known: anaf_statement_layout (the statement's layout is ANAF's IFRS layout). Null exactly when reportingForm is."
    formEvidence: String
  }

  "The publisher's reporting form a company-year is marked with: the form the publisher used (the Ministry of Finance's IFRS file, or ANAF's IFRS statement layout), not the company's accounting basis. One value today. A statement without a mark is UNMARKED, which proves no other form."
  enum CompanyReportingForm {
    IFRS
  }

  "Whether the evaluator could qualify a statement. NOT_ASSESSED carries a reason and no statuses."
  enum CompanyQualificationAssessment {
    ASSESSED
    NOT_ASSESSED
  }

  "Per-metric evaluator status, the seven values the analytics release publishes. REPORTED = admitted by the named extraction/mapping policy, NOT an economic certification of the figure."
  enum CompanyMetricStatus {
    REPORTED
    "Admitted, but the source value is NULL (never 0)."
    MISSING
    "The metric is not admitted for this fiscal year."
    NOT_ADMITTED
    "The statement layout is not admitted, or the policy withholds this metric for that layout."
    HELD_PROFILE
    "A reviewed hold on this exact statement and metric (the original stays visible)."
    HELD_OBSERVATION
    "A quality flag or metric issue the policy names holds it."
    HELD_QUALITY
    "net_result only: a present component is not reported."
    HELD_COMPONENT
  }

  type CompanyMetricQualification {
    "Evaluator metric name: turnover, net_profit, net_loss, employees, total_revenue, total_expenses, gross_profit, gross_loss, receivables, current_assets, fixed_assets, cash_and_bank, prepaid_expenses, deferred_income, subscribed_capital, inventories, debts, provisions, total_equity, patrimony_regie, net_result."
    metric: String!
    status: CompanyMetricStatus!
  }

  """
  The qualification of one statement by the published evaluator (sql-v1),
  under the write-once admission policy of the active analytics publication.
  It never changes the original values. Reasons when NOT_ASSESSED:
  qualification_unavailable (this runtime cannot read the evaluator),
  no_active_policy, policy_missing, policy_unsupported,
  evaluator_unsupported_policy_feature, policy_unreadable, policy_unqualified,
  unrepresentable_reported_value, net_result_out_of_range,
  qualification_malformed. An unknown reason is still not assessed.
  """
  type CompanyStatementQualification {
    assessment: CompanyQualificationAssessment!
    "Null exactly when ASSESSED."
    reason: String
    "The analytics release whose published policy evaluated the statement."
    releaseId: String
    policyVersion: String
    policySha256: String
    "Approval date of the POLICY. Never a source, processing or freshness date."
    policyApprovedOn: Date
    evaluatorVersion: String
    "All 21 metrics when ASSESSED (20 source metrics, then net_result); empty when NOT_ASSESSED."
    metrics: [CompanyMetricQualification!]!
    netResultStatus: CompanyMetricStatus
    "The evaluator's net result (profit − loss, an absent side as 0 only when admitted), exact; set only when netResultStatus is REPORTED. Never the stored generated financials.net_result."
    netResult: Money
    "The reviewed reason of an observation hold naming this statement."
    holdReason: String
    "How the statement no longer matches the reviewed hold; the hold stays in force."
    holdDrift: [String!]!
  }

  "One public MFP file line that supplied cells of a statement."
  type CompanyStatementContribution {
    "The capture the line belongs to (mfp:<collection>:<year>:<resource>)."
    sourceSnapshotId: String!
    "The line's row number in that file; null when not recorded."
    rowNumber: String
    "The captured file URL; null when not readable."
    url: String
    "The indicators this line supplied."
    indicators: [CompanyStatementContributionIndicator!]!
  }

  "One indicator a contributing line supplied: its MFP code and the statement's own name for it (codes are named per statement layout)."
  type CompanyStatementContributionIndicator {
    code: String!
    name: String
  }

  "Where a statement was published. ANAF: the bilanț web-service query for THIS statement's own fiscal year and CUI (the request the ingester makes); it answers with ANAF's CURRENT data, which can differ from the retained capture, and is not a custody proof. MFP: the exact data.gov.ro resource it was read from. url is null when not recorded or not bindable to this statement: never guessed, never another publisher's or statement's URL."
  type CompanyStatementSource {
    "anaf | mfp"
    sourceSystem: String!
    "The anchor: the current ANAF query of this statement, or the MFP file of its selected capture. A cross-copy statement has more files: see contributingSources."
    url: String
    "anaf_statement (the current ANAF query of this statement) | mfp_resource; null with url."
    urlKind: String
    "Fingerprint of the statement's indicator code/name layout: not its values, not its bytes."
    statementProfileHash: String
    metricRuleVersion: String!
    "The selection ledger's basis for this typed statement (e.g. sole_candidate; cross_copy_union when MFP published its lines split across files). Null when not read, not readable, or no ledger row."
    selectionBasis: String
    "MFP statements: every public file line that contributed cells, anchor first, with the indicators each supplied, so each value traces to its own file. Null for ANAF statements (one answer: see url), on lists, and when the ledger is not readable."
    contributingSources: [CompanyStatementContribution!]
  }

  "A dated, warn-only legacy anomaly flag on one (cui, year) statement. Advisory: qualifies a figure, never suppresses one."
  type CompanyFinancialQualityFlag {
    year: Int!
    flagCode: String!
    metricName: String!
    "'info' | 'review' | 'warning' today; open domain (kept String so a new upstream class cannot break an advisory surface)."
    severity: String!
    "Exact decimal string in the METRIC'S OWN UNIT - RON for money metrics, a headcount for employees, a ratio for ratio checks. NOT always money; do not blanket-format as RON."
    numericValue: String
    "Same unit rules as numericValue (e.g. employees_outlier threshold is the headcount 1000000, not RON)."
    thresholdValue: String
  }

  """
  Dated advisory flags + MEASURED corpus-wide context. Absence semantics are
  load-bearing: a missing flag is NOT an assessment. The legacy table stores
  anomalies only, keeps no per-statement assessment receipt and is not tied
  to the statement revision it saw (newest flags 2026-08-25, financials
  rebuilt 2026-09-27), so a statement year without a flag must be rendered as
  "unassessed" - never as checked or clean, whether or not the year is in
  assessedYears. assessedYears is a SET of years holding at least one flag
  corpus-wide (FY2020 has none; FY2008-2018 predates the lane) - context, not
  coverage of any one statement. The rule set also evolves (4-6 flag codes
  per year).
  """
  type CompanyFinancialQualityAssessment {
    "Ascending distinct years holding at least one flag corpus-wide (today: 2019, 2021-2025). Context only: not a per-statement assessment receipt."
    assessedYears: [Int!]!
    "Creation date of the NEWEST flag row; not a last-assessment watermark (a re-run refreshes existing flags without changing their creation date) and does not establish whether the current statement revision was assessed."
    assessedAt: Date
    flags: [CompanyFinancialQualityFlag!]!
  }

  "Latest vs prior statement year. A delta uses only REPORTED values of that metric in both years under the same policy digest, evaluator and release (the net from the evaluator's netResult); one held metric removes only its own delta. Money deltas are exact at the inputs' own scale (two places minimum). Each null delta names its reason: reporting_form_changed (the two years are on different reporting forms, or Ministry IFRS-file years, known from ifrsFormYears or longFormOnly (filerClass ir), lie between them: checked first, all three deltas), not_assessed, policy_incompatible, latest_not_reported, prior_not_reported, not_exact."
  type CompanyFinancialTrajectory {
    fromYear: Int
    toYear: Int
    turnoverDelta: Money
    netResultDelta: Money
    employeesDelta: BigInt
    turnoverDeltaReason: String
    netResultDeltaReason: String
    employeesDeltaReason: String
  }

  "Financial statements recorded under a CUI, served as attributed source observations (sourceSystem per year). The namespace is the CUI, NOT company membership: the CUI may have no core organization (e.g. MFP-era filers) or be a public non-company organization (NGO, public body). A statement is withheld when a known core organization for the CUI is non-public."
  type CompanyFinancials {
    "The standard typed history (what FILED counts); empty when the CUI has only long-format statements."
    years: [CompanyFinancialYear!]!
    latest: CompanyFinancialYear
    trajectory: CompanyFinancialTrajectory
    "Statements kept outside the typed history by policy (long format only), newest first. [] = none known; null = this runtime cannot read the selection ledger (unknown, never 'none')."
    longFormOnly: [CompanyLongFormStatement!]
    "The Ministry of Finance IFRS-file years (filer class ir, FY2012-2018) with their figures, newest first; each is also a longFormOnly statement. Never part of years, latest or trajectory. [] = none; null = this runtime cannot read the IFRS-form views (unknown, never 'none'), and then no year carries a reportingForm either."
    ifrsFormYears: [CompanyIfrsFormYear!]
  }

  """
  One company-year of the Ministry of Finance's IFRS file (filer class ir).
  SOURCE OBSERVATIONS with a verified mapping, OUTSIDE the analytics
  admission policy: not qualified, without qualification statuses, and never
  part of the typed history, its latest year, its trajectory, a summary or
  hasFinancials. Draw or compare them only with other years on the same form:
  never across a change of form, an unmarked year or a missing year. Served
  only for a public statement witnessed by a public line of the same file and
  layout, and withheld when a known organization for the CUI is non-public.
  """
  type CompanyIfrsFormYear {
    year: Int!
    "Publisher: mfp (the Ministry of Finance)."
    sourceSystem: String!
    reportingForm: CompanyReportingForm!
    "How the form is known: mfp_filer_class_ir (the Ministry published the statement in its IFRS file)."
    formEvidence: String!
    "The reporting form's net turnover as filed, exact: not the sales line of an IFRS income statement. Null = no figure (a blank source cell, or a layout without exactly one verified rule for the metric), never 0."
    turnover: Money
    "As filed, exact. Null = no figure (a blank source cell, or a layout without exactly one verified rule for the metric); an explicit zero is 0."
    netProfit: Money
    "As filed, exact. Null = no figure (a blank source cell, or a layout without exactly one verified rule for the metric); an explicit zero is 0."
    netLoss: Money
    "Net profit minus net loss, only when both are served; null otherwise, never a one-sided figure."
    netResult: Money
    "Average number of employees: a headcount as a decimal string, never money. Null = no figure (a blank source cell, or a layout without exactly one verified rule for the metric)."
    employees: BigInt
    "The Ministry's data.gov.ro file the line was read from; null when not recorded or not readable."
    sourceUrl: String
    "The capture (mfp:<package>:<year>:<resource>), exactly as recorded."
    sourceSnapshotId: String!
    "The line of that file the figures were read from; null when no figure cell is retained."
    sourceRowNumber: String
    "Fingerprint of the statement's indicator layout: not its values, not its bytes."
    statementProfileHash: String!
    "The metric rule version whose per-layout rules resolved the figures."
    metricRuleVersion: String!
  }

  "A statement the selection ledger promoted in LONG FORMAT ONLY (e.g. MFP IFRS filers, class ir), witnessed by a public indicator line of the same CUI, year, publisher, anchor capture and layout. File-level only: it names no physical row and claims neither that the selected line nor that every line is retained. Metadata only: no value, summary or qualification, and it certifies no economic figure. Not a year without a filing. The figures of the Ministry IFRS-file years among them are served separately, as CompanyFinancials.ifrsFormYears."
  type CompanyLongFormStatement {
    year: Int!
    "Publisher (mfp)."
    sourceSystem: String!
    "The publisher's filer class from the selection evidence (e.g. ir), verbatim; null when not recorded."
    filerClass: String
    "The anchor capture, exactly as recorded."
    sourceSnapshotId: String!
    "The anchor file's data.gov.ro URL (a statement assembled from several copies has others); null when not recorded or not readable."
    resourceUrl: String
  }

  "Closed set of diffable fields. COUNTY/LOCALITY compare the edition's derived geography (county code / UAT SIRUTA) and report canonical names. Status is not diffed: observed status sets are evidence on the profile, not a change."
  enum CompanyRegistrationField {
    LEGAL_NAME
    LEGAL_FORM
    COUNTY
    LOCALITY
  }

  "An observation-set comparison of two published editions: never a legal rename, registration or deletion."
  enum CompanyRegistrationDiffStatus {
    CHANGED
    UNCHANGED
    "A qualified public profile only in the later edition (newly observed, newly public or newly qualified); no registration is implied."
    APPEARED
    "A qualified public profile only in the earlier edition; no deletion, striking-off or cause is implied."
    DISAPPEARED
    "No comparison happened; see reason (registry_<state>, first_edition, not_in_edition, not_in_either_edition, evidence_bound_exceeded = more distinct public values than the comparison reads, never compared on a partial set). Never collapsed into UNCHANGED or null."
    NOT_COMPARABLE
    "A field holds several public values on at least one side and the sets differ: no single change is asserted."
    AMBIGUOUS
  }

  type CompanyRegistrationChange {
    field: CompanyRegistrationField!
    "Public display values as the editions show them (exact text; geography as canonical names)."
    from: String
    to: String
  }

  """
  Comparison of the CUI's public identity observations in the PINNED edition
  (the parent profile's edition) and the newest accessible published edition
  with an earlier source date. The first edition has nothing to compare
  (NOT_COMPARABLE, reason first_edition) and never reports a disappearance.
  Dates are ONRC source publication dates, never retrieval times.
  """
  type CompanyRegistrationDiff {
    fromEditionId: BigInt
    toEditionId: BigInt
    fromCaptureDate: Date
    toCaptureDate: Date
    status: CompanyRegistrationDiffStatus!
    "Set when NOT_COMPARABLE."
    reason: String
    "Non-empty only when status = CHANGED."
    changes: [CompanyRegistrationChange!]!
  }

  "Source observation dates, never our write or fetch times; null when unknown."
  type CompanyAsOf {
    "Source publication date of the pinned ONRC edition; null unless PUBLISHED."
    onrc: Date
    "ANAF's state date (status_date) for the fiscal answer."
    anaf: Date
  }

  "Incoming public flows naming the company as payee (kernel FlowsRepo, grain-gated; never mixes registry + flow grains): awards, direct acquisitions, PNRR payments and commitments, one flowType per instrument. Direct acquisitions start in 2018 and are the reviewed purchases only: accepted, with a confirmed value (directPurchaseCoverage has their period). No sum here is money received or proof of payment."
  type CompanyPublicMoney {
    "The RON sum when all flows are of one flowType; 0 can then also mean that no record has an amount. Null when they are of more than one: unlike instruments, such as a commitment and its payments, are never added here. byFlowType has the sum per instrument. Whoever wants procurement in all can add two named sums, procurement_contract and direct_acquisition."
    totalRon: Money
    "Records of every flowType; it counts records, not money."
    flowCount: Int!
    "Per-(year, flowType) breakdown; year is null for records without a date."
    byYear: [CompanyPublicMoneyYear!]!
    "Per-flowType rollup (year-agnostic), largest total first."
    byFlowType: [CompanyPublicMoneyFlowType!]!
    "Up to 50 rows, one per payer and flowType (a payer with two instruments stands in two), largest total first; rows with equal totals (or none known) in payer-code text order, then by flowType."
    topPayers: [CompanyPublicMoneyPayer!]!
  }
  enum CompanyDirectPurchaseState {
    "publicMoney has direct acquisitions of this company."
    COVERED
    "No direct acquisition of this company is shown in the period. This does not say that it has none."
    NONE_SHOWN
  }
  "The period direct acquisitions are read from, by the day they were concluded. Until March 2018 the portal recorded each product as an acquisition of its own: the numbers of acquisitions before and after are not comparable, their sums are."
  type CompanyDirectPurchaseCoverage {
    from: Date!
    "The day of the newest counted purchase, of any supplier. The last days can still lack purchases whose value is not confirmed yet."
    through: Date!
    state: CompanyDirectPurchaseState!
  }
  type CompanyPnrrPaymentEvidence {
    "The number of stored flows contributing to this year. One group can represent several lines."
    flowRows: Int!
    "What count represents. Neither payment references nor groups prove matching ledger records or a common release."
    countBasis: CompanyPnrrCountBasis!
  }
  enum CompanyPnrrCountBasis {
    "One reference per flow with a nonzero amount in lei."
    nonzero_payment_references
    "Nonzero lei lines counted before grouping, including lines that cancel out."
    nonzero_grouped_lines
    "Both projections contribute to this year. Counts and amounts may overlap."
    mixed
    "Insufficient evidence to interpret the count."
    unknown
  }
  type CompanyPublicMoneyYear {
    "PNRR payment flows only. A mixed basis can count the same activity twice. A zero net can contain nonzero lines."
    pnrrPayment: CompanyPnrrPaymentEvidence
    year: Int
    flowType: String!
    "The RON sum of the records that have an amount. It is also 0 when no record has one: the amount is then unknown, not zero."
    totalRon: Money!
    count: Int!
    "Records that have an amount. 0 beside a count above 0: no amount is known, and totalRon says nothing. An amount can be missing in the source or left out by the platform's rules; this does not tell which."
    knownAmountCount: Int!
  }
  type CompanyPublicMoneyFlowType {
    flowType: String!
    "The RON sum of the records that have an amount. It is also 0 when no record has one: the amount is then unknown, not zero."
    totalRon: Money!
    count: Int!
    "Records that have an amount. 0 beside a count above 0: no amount is known, and totalRon says nothing. An amount can be missing in the source or left out by the platform's rules; this does not tell which."
    knownAmountCount: Int!
  }
  type CompanyPublicMoneyPayer {
    cui: CUI
    name: String
    flowType: String!
    "The RON sum of the records that have an amount. It is also 0 when no record has one: the amount is then unknown, not zero."
    totalRon: Money!
    count: Int!
  }

  "Basis of the derived activity selection. A derived selection, never a principal or main activity."
  enum CompanyActivityBasis {
    "The only classified ONRC observation in the edition (not an exclusive authorization: see coverage and unqualifiedObservationCount)."
    ONRC_SINGLE_CLASS
    "One of several classified ONRC observations, selected because the usable ANAF fiscal code has the same digits (ANAF publishes no revision)."
    ONRC_CLASS_ANAF_NUMERIC_MATCH
    "Several classified ONRC observations; none selected."
    ONRC_MULTIPLE_CLASSES
    "No classified ONRC observation; the usable ANAF fiscal code (revision unpublished; catalog candidates only)."
    ANAF_FISCAL_CODE
    "No classified ONRC observation; a usable ANAF fiscal code without any catalog label: a source observation, not a classified sector."
    ANAF_FISCAL_UNCATALOGUED
    "No qualified selection. NOT 'no activity': the evidence and coverage say what exists."
    NO_QUALIFIED_SELECTION
  }
  "The original form of the ANAF fiscal CAEN code, as its qualification receipt proves it. Which forms are usable is decided by the database form policy (anafCodeUsable, anafCaenFormPolicy)."
  enum CompanyAnafCaenForm {
    FOUR_DIGIT
    "Three-digit source token; the current normalizer pads it to four digits; its interpretation (class or group) is unqualified. Not usable under anaf-caen-form-policy-v1."
    THREE_DIGIT
    "Padded from 1-2 digits."
    SHORT
    MISSING
    INVALID
    "The raw observation could not be proven to be the serving one."
    UNBOUND
    "No valid receipt for the current fiscal observation."
    UNQUALIFIED
    "No public fiscal row."
    ABSENT
  }
  "How the ANAF fiscal code relates to the classified ONRC keys (evaluated in this order: ANAF_MISSING, ANAF_NOT_USABLE, ANAF_PLACEHOLDER, NO_CLASS_KEY, then the digit match)."
  enum CompanyAnafOnrcAgreement {
    "The code equals the code of exactly one classified ONRC key."
    MATCH_ONE_KEY
    "The code equals the code of classified keys in several revisions (no selection)."
    MATCH_MULTIPLE_REVISIONS
    DIFFERS
    NO_CLASS_KEY
    ANAF_MISSING
    "0000 / 9999: never usable."
    ANAF_PLACEHOLDER
    ANAF_NOT_USABLE
  }
  "One catalog candidate of a CAEN code: the catalog revision of the row, never an inferred source revision."
  type CompanyCaenCatalogCandidate {
    revision: String!
    label: String
  }
  "The derived activity selection of one company in the pinned ONRC edition (a derived selection, never the published principal activity), with its evidence and both source dates."
  type CompanyActivitySelection {
    basis: CompanyActivityBasis!
    "ONRC or ANAF; null for multiple/no selection."
    source: String
    code: String
    "ONRC only; never set for ANAF (ANAF publishes no revision)."
    revision: String
    "ONRC: the exact catalog label of (revision, code). ANAF: identical nonempty text across every catalog revision (CONSENSUS), else null."
    label: String
    "EXACT (ONRC), CONSENSUS / CONFLICT / MISSING (ANAF); null without a code."
    descriptionStatus: String
    "Revision-qualified catalog candidates; never an inferred source revision."
    descriptions: [CompanyCaenCatalogCandidate!]!
    "True for every basis: a derived selection, never a published principal activity."
    derived: Boolean!
    "Distinct classified ONRC (revision, code) keys of the CUI in the edition."
    classKeyCount: Int!
    "ONRC observation rows that are not CLASS (short token, unknown revision, unlabeled key, unparsed)."
    unqualifiedObservationCount: Int!
    "Exact number of public ONRC observation rows of the CUI (aggregate, not the 500-row display list)."
    observationCount: Int!
    caenCoverage: CompanyRegistryCoverage!
    editionId: BigInt!
    "The edition's source publication date."
    editionSourceDate: String
    "The ANAF fiscal CAEN code as served (also when not usable)."
    anafCode: String
    anafCodeForm: CompanyAnafCaenForm!
    "Whether the ANAF code is usable: its form is admitted under anafCaenFormPolicy (DB-decided) AND it is not a placeholder (0000/9999, agreement ANAF_PLACEHOLDER). A placeholder is never usable."
    anafCodeUsable: Boolean!
    "The database form policy that decided anafCodeUsable (e.g. anaf-caen-form-policy-v1)."
    anafCaenFormPolicy: String
    "ANAF's fiscal status date (YYYY-MM-DD)."
    anafStatusDate: String
    agreement: CompanyAnafOnrcAgreement!
  }

  "Whether this runtime could read the ANAF-assumed main activity of the company."
  enum CompanyMainActivityAvailability {
    "An assignment exists (see activity.currentness)."
    ASSIGNED
    "Readable, but no assignment has been derived for the company yet. NOT 'no main activity'."
    NO_ASSIGNMENT
    "This runtime cannot read the main-activity surfaces (not deployed or not granted). Nothing is inferred."
    UNAVAILABLE
  }
  "The role of the main activity: an assumption from ANAF, never an ONRC principal flag."
  enum CompanyMainActivityRoleBasis {
    "The ANAF fiscal cod_CAEN of the company's current public fiscal row, ASSUMED to be its main activity."
    ANAF_ASSUMED_MAIN
  }
  "Decided at read time by the data layer."
  enum CompanyMainActivityCurrentness {
    "Every pin of the refresh (edition and publication epoch, catalog, policies, corrections) and the company's full fiscal tuple still hold."
    CURRENT
    "The last assignment with its dates; inputs moved since. Never called current; no main flags."
    PENDING_REFRESH
    "The company's fiscal row is no longer public: every ANAF field and the interpretation are suppressed."
    SOURCE_WITHDRAWN
    "The pinned edition is withdrawn, or this response's registry scope is not published: ONRC fields and the interpretation are suppressed."
    ONRC_UNAVAILABLE
  }
  enum CompanyMainActivityStatus {
    "Exactly one qualified ONRC class key of the pinned edition has the token's digits."
    RESOLVED
    "Several revisions of the same code: the latest known revision was selected (all candidates listed)."
    RESOLVED_LATEST_REVISION
    "A four-digit ANAF token without a matching ONRC class key: the assumed code with an UNKNOWN revision and no label."
    NO_ONRC_MATCH
    "A non-four-digit token without a matching ONRC class key: no code is assumed from padding."
    UNRESOLVED_TOKEN_FORM
    "All zeros or 9999: never matched."
    TOKEN_PLACEHOLDER
    "Not a digit token (sign, decimal, exponent, letters, non-ASCII digits, boolean, object, array)."
    TOKEN_INVALID
    "No public fiscal row, or no cod_CAEN in it. Missing evidence, not 'no main activity'."
    SOURCE_MISSING
    "The original raw token could not be bound to the served fiscal observation."
    SOURCE_UNBOUND
    "A reviewed correction selected the key."
    CORRECTED
    "A reviewed correction withheld a resolution."
    CORRECTION_WITHHELD
  }
  enum CompanyMainActivityMatchBasis {
    "A four-digit original equal to the ONRC code."
    EXACT
    "Equal after stripping leading zeros on both sides (ANAF '610' / '000610' and ONRC 0610)."
    LEADING_ZERO_MATCH
  }
  enum CompanyMainActivityRevisionBasis {
    UNIQUE_ONRC_MATCH
    LATEST_MATCHING_ONRC_REVISION
    REVIEWED_CORRECTION
  }
  enum CompanyMainActivityTokenForm {
    FOUR_DIGIT
    OTHER_DIGIT_FORM
    ZERO_PLACEHOLDER
    PLACEHOLDER_9999
    INVALID
    ABSENT
  }
  "The JSON type of the original ANAF token."
  enum CompanyMainActivityJsonType {
    STRING
    NUMBER
    NULL
    ABSENT
    BOOLEAN
    OBJECT
    ARRAY
  }
  enum CompanyMainActivityEvidenceCustody {
    "Attested from the immutable raw exchange."
    ARCHIVED_EXCHANGE
    "A retained raw observation (the mutable pointer had moved)."
    RETAINED_CUSTODY
    "Legacy: the original raw response may no longer be retained (the token and hashes are)."
    POINTER_BOUND_AT_DERIVATION
    "No raw evidence bound."
    UNBOUND_AT_DERIVATION
  }
  enum CompanyMainActivityHistoryKind {
    "Outcome changes (status, token, candidates, selected key and frozen label, correction, policy)."
    OUTCOMES
    "Evidence changes (fiscal observation, dates, custody, ONRC diagnostics) with an outcome unchanged or changed."
    EVIDENCE
  }
  enum CompanyMainActivityHistoryState {
    AVAILABLE
    "This runtime cannot read the history surfaces. Nothing is inferred."
    UNAVAILABLE
  }
  "The selected exact ONRC class key."
  type CompanyMainActivityKey {
    "rev0..rev3: the revision of the selected ONRC key (ANAF publishes none)."
    revision: String!
    code: String!
    "The catalog label of exactly (revision, code), frozen when derived."
    label: String!
    "frozen_at_derivation."
    labelSource: String!
  }
  "A matching qualified ONRC class key (no label is frozen for candidates)."
  type CompanyMainActivityCandidateKey {
    revision: String!
    code: String!
  }
  type CompanyMainActivityEdition {
    editionId: BigInt!
    "ONRC source date of the edition (YYYY-MM-DD)."
    sourcePublishedAt: String
    "The company's ONRC CAEN coverage in that edition (diagnostic)."
    caenCoverage: String
  }
  "ANAF evidence of the assignment. Null as a whole under SOURCE_WITHDRAWN."
  type CompanyMainActivityAnafEvidence {
    "The original ANAF cod_CAEN token, served ONLY when it is an economic-code digit form (string or number; ASCII digits after trim; at most four significant digits; at most 32 characters: e.g. '610', '0610', '000610', '9999', '0000'). Any other original (an object, contact-like text, a phone-like number) is null here while tokenForm / jsonType keep the diagnostic."
    originalToken: String
    jsonType: CompanyMainActivityJsonType
    tokenForm: CompanyMainActivityTokenForm
    "Leading-zero-free ASCII digits; null when not a digit token or all zeros."
    canonicalDigits: String
    "A bound four-digit original only; never a padded code."
    assumedCode: String
    "The v3 form diagnosis of the same observation (four_digit, three_digit, short, missing, invalid, unbound or unqualified); null otherwise."
    v3Form: String
    "ANAF requested fiscal-status date (YYYY-MM-DD). Not a legal effective date."
    statusDate: String
    "The fiscal loader's retrieval time (ISO-8601 UTC, six fractional digits). Not a raw capture time, never a legal effective date."
    retrievedAt: String
    sourceUrl: String
    "Null exactly when the evidence has no fiscal source: then every fiscal locator, date, id, custody and token field here is null too (distinct from SOURCE_WITHDRAWN, where the whole object is null)."
    sourceSnapshotId: String
    sourceHash: String
    rawCaptureId: BigInt
    rawCustodyId: BigInt
    evidenceCustody: CompanyMainActivityEvidenceCustody
  }
  "The ANAF-ASSUMED main activity (policy anaf-assumed-main-caen-v1): ANAF's fiscal CAEN code matched as leading-zero-free digit text to the company's qualified ONRC class keys of one pinned edition, latest known revision. An assumption, never an ONRC principal flag. All times are derivation, retrieval or source dates, never legal effective dates."
  type CompanyMainActivity {
    policy: String!
    basis: CompanyMainActivityRoleBasis!
    currentness: CompanyMainActivityCurrentness!
    "The company's fiscal row is no longer public: anaf is null as a whole, also when currentness reports ONRC_UNAVAILABLE first. Say nothing about an ANAF code."
    anafWithdrawn: Boolean!
    "The served ANAF source is under an integrity hold (an authenticated contradiction proved it corrupt): never CURRENT (PENDING_REFRESH, or ONRC_UNAVAILABLE / SOURCE_WITHDRAWN which take precedence), interpretation and token-derived fields suppressed, no flag. False does not by itself explain another pending state."
    integrityHeld: Boolean!
    "Null under SOURCE_WITHDRAWN and ONRC_UNAVAILABLE, and under PENDING_REFRESH when the interpretation is withheld (e.g. the served source is under an integrity hold): then matchBasis, revisionBasis, resolved, candidates, correctionId and the token-derived ANAF fields are null too. Never a current key."
    status: CompanyMainActivityStatus
    matchBasis: CompanyMainActivityMatchBasis
    revisionBasis: CompanyMainActivityRevisionBasis
    "RESOLVED, RESOLVED_LATEST_REVISION and CORRECTED only."
    resolved: CompanyMainActivityKey
    "Every matching qualified class key, latest revision first; null when the interpretation is suppressed."
    candidates: [CompanyMainActivityCandidateKey!]
    correctionId: BigInt
    anaf: CompanyMainActivityAnafEvidence
    "Null under ONRC_UNAVAILABLE."
    edition: CompanyMainActivityEdition
    "Derivation time of the outcome (ISO-8601 UTC); never a legal effective date."
    derivedAt: String!
    "Derivation time of the current evidence (ISO-8601 UTC)."
    evidenceAt: String!
    refreshedAt: String!
    resolutionId: BigInt!
    supportId: BigInt!
    refreshId: BigInt!
    "Semantic content epoch of the main state (moves only when some outcome changed)."
    contentEpoch: BigInt!
    "Opaque client cache identity: a digest of the whole served row (content epoch, resolution, support, currentness, refresh, edition and every visibility masking, e.g. a source withdrawal under ONRC_UNAVAILABLE or a withheld interpretation) plus this response's scope gate. The content epoch alone is not enough."
    cacheKey: String!
  }
  type CompanyMainActivityRead {
    availability: CompanyMainActivityAvailability!
    "Fixed text for NO_ASSIGNMENT and UNAVAILABLE."
    reason: String
    "Set only when ASSIGNED."
    activity: CompanyMainActivity
  }
  type CompanyMainActivityOutcomeAnaf {
    originalToken: String
    jsonType: CompanyMainActivityJsonType
    tokenForm: CompanyMainActivityTokenForm
    canonicalDigits: String
    assumedCode: String
  }
  "One outcome of the company's main-activity history (derivation history)."
  type CompanyMainActivityOutcome {
    resolutionId: BigInt!
    previousResolutionId: BigInt
    refreshId: BigInt!
    reasons: [String!]!
    policy: String!
    basis: CompanyMainActivityRoleBasis!
    "Null unless both the ANAF source and the ONRC edition are still visible."
    status: CompanyMainActivityStatus
    revisionBasis: CompanyMainActivityRevisionBasis
    matchBasis: CompanyMainActivityMatchBasis
    "Null when anafWithdrawn."
    anaf: CompanyMainActivityOutcomeAnaf
    editionId: BigInt
    candidates: [CompanyMainActivityCandidateKey!]
    resolved: CompanyMainActivityKey
    correctionId: BigInt
    "Derivation time (ISO-8601 UTC); never a legal effective date."
    derivedAt: String!
    "The company's fiscal row is no longer public: ANAF fields and the interpretation are suppressed."
    anafWithdrawn: Boolean!
    "The edition is no longer published, or this response's registry scope is not published: ONRC fields and the interpretation are suppressed."
    onrcWithdrawn: Boolean!
  }
  type CompanyMainActivityEvidenceAnaf {
    sourceSnapshotId: String
    sourceHash: String
    "ANAF requested fiscal-status date. Not a legal effective date."
    statusDate: String
    "Loader retrieval time (ISO-8601 UTC, six fractional digits). Never a legal effective date."
    retrievedAt: String
    sourceUrl: String
    rawCaptureId: BigInt
    rawCustodyId: BigInt
    evidenceCustody: CompanyMainActivityEvidenceCustody
    originalToken: String
    jsonType: CompanyMainActivityJsonType
  }
  "One evidence record of the company's main-activity history."
  type CompanyMainActivityEvidenceEntry {
    supportId: BigInt!
    previousSupportId: BigInt
    resolutionId: BigInt!
    refreshId: BigInt!
    editionId: BigInt
    "Null when anafWithdrawn."
    anaf: CompanyMainActivityEvidenceAnaf
    caenCoverage: String
    "Derivation time of this evidence record (ISO-8601 UTC)."
    evidenceAt: String!
    anafWithdrawn: Boolean!
    onrcWithdrawn: Boolean!
  }
  "One bounded, newest-first page of the main-activity history. Derivation and source-observation history, never legal effective dates."
  type CompanyMainActivityHistoryPage {
    state: CompanyMainActivityHistoryState!
    reason: String
    kind: CompanyMainActivityHistoryKind!
    "kind OUTCOMES."
    outcomes: [CompanyMainActivityOutcome!]!
    "kind EVIDENCE."
    evidence: [CompanyMainActivityEvidenceEntry!]!
    hasNextPage: Boolean!
    "Pass as after for the next page (bound to this CUI and kind)."
    endCursor: String
    "The registry scope the page was read and rechecked under."
    registry: CompanyRegistryEnvelope!
    note: String!
  }

  "A directory company (public company spine) by CUI. ONRC fields are the pinned edition's QUALIFIED consensus values (null on conflict, absence, unresolved evidence or a non-published registry), with all public observations under registry. Fiscal (ANAF) and financial sections are independent of the registry state."
  type Company {
    cui: CUI!
    orgId: BigInt!
    "Display name: the edition's qualified public name, else the directory spine's name (see nameSource)."
    name: String!
    nameSource: CompanyNameSource!
    "Qualified CUI legal form of the pinned edition."
    legalForm: String
    "The single public resolved identifier key; null with none or several (see registry.identifiers)."
    codInmatriculare: String
    "The edition's qualified RECORDED date (registry.profile.recordedDate). NEVER a founding date or age."
    registrationDate: Date
    registrationDatePresent: Boolean!
    "Complete status consensus of the pinned edition; null on conflicting, partial or unresolved evidence (the observations stay listed)."
    headlineStatus: CompanyStatus
    "Deprecated: distinct parsed public status codes of the pinned edition (use registry.statusObservations)."
    statusFlags: [CompanyStatusFlag!]!
    territory: CompanyTerritory
    address: CompanyAddress!
    fiscal: CompanyFiscal
    caenActivities: [CompanyCaenActivity!]!
    "Public representative names are withheld until the v2 restricted person data has an access-gated API path."
    representatives: [CompanyRepresentative!]!
    financials: [CompanyFinancialYear!]!
    "Dated advisory quality flags + corpus-wide context (a missing flag is unassessed, not clean); lazily resolved. Nullable for per-field error isolation (audit H2) - an advisory failure must not null the whole profile."
    financialQualityAssessment: CompanyFinancialQualityAssessment
    "Two-edition comparison under the SAME pinned edition as this profile, read only when selected, with this Company and under its single final recheck: a scope or access move refuses the whole Company, never just this field. Nullable for per-field isolation of an ordinary comparison failure (H2)."
    registrationDiff: CompanyRegistrationDiff
    "Not part of the ONRC edition contract: always empty (never served from the legacy projection)."
    euBranches: [CompanyEuBranch!]!
    "ONRC registry evidence of this CUI in the pinned scope (envelope, CUI state, qualified profile, identifiers, observations with provenance)."
    registry: CompanyRegistryEvidence!
    "The derived activity selection (never 'principal' or 'main activity'), read only when selected, under the SAME pin and final recheck as this Company. Null when the ONRC edition is not published or the CUI has no profile in it. A company with more than 2000 distinct observation groups is refused on this field (never a truncated selection)."
    activitySelection: CompanyActivitySelection
    "Incoming public flows naming the company as payee (awards, acquisitions, commitments), via the kernel FlowsRepo; not proof of payment. Null when none is shown. Direct acquisitions before 2018 are not in it: see directPurchaseCoverage."
    publicMoney: CompanyPublicMoney
    "The period of the direct acquisitions in publicMoney, also when publicMoney is null. Read with publicMoney: when one fails, so does the other."
    directPurchaseCoverage: CompanyDirectPurchaseCoverage
    "The publisher's own day of the project list the pnrr_commitment records in publicMoney were taken from: not a load time. Null when the company has none, when they come from another source, and when the day is not known; never an error of its own. It is read after the sums: when a new list arrives in between, one answer can have its day beside the earlier sums."
    pnrrCommitmentsAsOf: Date
    "The ANAF-ASSUMED main activity (never an ONRC principal flag), read only when selected (or when caenActivities selects isMainCaen / matchesAssumedMainCode), under the SAME pin, then rechecked fresh after every other part of this Company settled and once more when the whole operation settled. Unreadable surfaces are availability UNAVAILABLE, never an error of this Company. Nullable: a part refused (e.g. the main activity changed twice during the request) is this field's error."
    mainActivity: CompanyMainActivityRead
    asOf: CompanyAsOf!
  }

  "Lean per-entity company summary (Entity.company / entity-360). NOT the full Company list/profile shape — it carries only the cross-source slice the contributor returns."
  type CompanyEntitySummary {
    cui: CUI!
    name: String!
    nameSource: CompanyNameSource!
    legalForm: String
    headlineStatus: CompanyStatus
    vatPayer: Boolean
    declaredFiscallyInactive: Boolean
    "The edition's qualified RECORDED date; never a founding date."
    registrationDate: Date
    registrationDatePresent: Boolean!
    territory: CompanyTerritory
    latestFinancial: CompanyFinancialYear
    registryCuiState: CompanyRegistryCuiState!
    registry: CompanyRegistryEnvelope!
    asOf: CompanyAsOf!
  }

  type CompanyResolveHit {
    dim: CompanyResolveDim!
    "NAME/REGNUM: the CUI. CAEN: the bare code (the broad caenCode filter). COUNTY: the canonical county name."
    value: String!
    label: String!
    cui: CUI
    confidence: Float
    "CAEN: the catalog revision (rev0..rev3)."
    revision: String
    "CAEN: the exact onrcCaen selector <revision>:<code>."
    key: String
    "NAME/REGNUM: onrc_edition | core_organization. CAEN: current_db_catalog. COUNTY: territory_hub."
    labelSource: String
    "NAME/REGNUM: published county of this CUI for a complete ONRC name and county in this edition, when available. Not the place of payment."
    registryCounty: String
  }
  "A resolve answer with its metadata. NAME/REGNUM: hits read and rechecked under ONE registry scope (registry, scopeKey; set for zero hits too), and decided again when the whole operation completed. CAEN/COUNTY: independent catalog reads; registry and scopeKey are null (catalog labels carry no ONRC provenance)."
  type CompanyResolveResult {
    "The same hits companyResolve returns."
    hits: [CompanyResolveHit!]!
    "For NAME, the index was stale, unwitnessed or unavailable. Stale candidates still receive current labels. False for REGNUM/CAEN/COUNTY."
    degraded: Boolean!
    "More than one hit."
    ambiguous: Boolean!
    "NAME/REGNUM: the scope the hits were read under. Null for CAEN/COUNTY."
    registry: CompanyRegistryEnvelope
    "NAME/REGNUM: registry.scopeKey. Null for CAEN/COUNTY."
    scopeKey: String
  }
  type CompanyCaenHit {
    code: String!
    rev: String
    label: String
  }

  "One facet bucket. COUNTY/STATUS: each CUI counts once, under its consensus value or an explicit basis bucket (basis set; key '(<basis>)'; '(not_in_edition)' for a spine without a profile); a county key is the county code, label its canonical name; a status label is the API nomenclature. CAEN_DIVISION: key '<revision|unknown>:<2 digits>', distinct CUIs per bucket, buckets overlap."
  type CompanyGroupCount {
    key: String!
    label: String
    count: Int!
    basis: String
  }
  type CompanyCoverage {
    territoryMatched: Int
    territoryUnmatched: Int
    note: String!
  }
  type CompanyCountyProfile {
    groupBy: CompanyGroupBy!
    groups: [CompanyGroupCount!]!
    "The filtered population (distinct CUIs), never a sum of overlapping buckets."
    denominator: Int!
    coverage: CompanyCoverage!
    registry: CompanyRegistryEnvelope!
  }

  "Landing aggregate for the /companies hub, served from a per-process cache bound to the registry scope: every read rechecks the current scope; a publish, rollback, withdrawal or access change is never served from an older entry, and a non-published registry is an error (never zeros). computedAt is the instant the legs ran."
  type CompanyHubStats {
    "Every company on the CUI directory spine. NOT the whole ONRC registry."
    totalCompanies: Int!
    "Spine companies with ANY public original 1048 observation on a resolved identifier of the pinned edition, counted on its own: a CUI with a conflicting code counts here and sits in the (multiple_values) status bucket."
    activeCompanies: Int!
    "Status consensus breakdown (one bucket per CUI, explicit basis buckets), count-desc."
    statusMix: [CompanyGroupCount!]!
    "Top 10 county consensus buckets among ACTIVE companies; basis buckets excluded (see coverage)."
    topCounties: [CompanyGroupCount!]!
    "(revision, CAEN division) buckets among ACTIVE companies. NULL: not computed, never 'no division' (the division grouping is served only for companies named by cui, at most 10,000). A list of overlapping buckets, distinct CUIs per bucket, only once divisions are stored per edition and this API reads them."
    caenDivisions: [CompanyGroupCount!]
    "Territory coverage of the ACTIVE population."
    coverage: CompanyCoverage!
    registry: CompanyRegistryEnvelope!
    "ISO-8601 instant the legs were computed."
    computedAt: String!
  }

  "A lean company list row (the connection node). NOT the full Company profile. Fetch the full Company via company(cui)."
  type CompanyListItem {
    cui: CUI!
    orgId: BigInt!
    name: String!
    nameSource: CompanyNameSource!
    legalForm: String
    headlineStatus: CompanyStatus
    "Canonical county name of the edition's complete county consensus."
    county: String
    vatPayer: Boolean
    declaredFiscallyInactive: Boolean
    "The edition's qualified RECORDED date; never a founding date."
    registrationDate: Date
    registrationDatePresent: Boolean!
    registryCuiState: CompanyRegistryCuiState!
    "Any public original 1048 on a resolved identifier; null unless IN_EDITION."
    hasActiveObservation: Boolean
    statusBasis: CompanyRegistryBasis
    countyBasis: CompanyRegistryBasis
    recordedDateBasis: CompanyRegistryBasis
  }

  type CompanyEdge {
    node: CompanyListItem!
    cursor: String!
  }
  "totalCount is bounded ≤10,000; totalEstimated flags the cap (§14.4). Cursors bind the filter, the name query q, the sort, the page size (first) AND the registry scope: a later page with another of these is refused (INVALID_INPUT, restart pagination), never continued at a shifted position."
  type CompanyConnection {
    edges: [CompanyEdge!]!
    "hasNextPage: with an exact totalCount, true only while rows remain. With a capped database count (totalEstimated without nameCandidateCapped) it is optimistic: a full page near the cap may be followed by an empty one. The name-candidate cap alone never sets it."
    pageInfo: PageInfo!
    totalCount: Int
    "True when totalCount may not be the complete match count: the bounded count hit its cap, or nameCandidateCapped."
    totalEstimated: Boolean!
    "q reached the name-candidate cap (50): more companies may match the name. The list and totalCount cover only these top candidates, so paging cannot reach others; refine the name to change the candidate set (filters apply after the cap and cannot add candidates)."
    nameCandidateCapped: Boolean!
    "English disclosures for this list (name-candidate cap, degraded name search, omitted withheld identifiers); the same caveats list_companies returns over MCP."
    caveats: [String!]!
    registry: CompanyRegistryEnvelope!
  }

  extend type Query {
    "Directory company profile by CUI (pinned registry evidence + fiscal + financials + public money). Needs a PUBLISHED edition (SERVICE_UNAVAILABLE otherwise): a company name is served only with the edition that says which legal form it is; companyFinancials still answers."
    company(cui: CUI!): Company
    "Filterable company list. q (name) resolves via Meili first, then hydrates by CUI; connection-only. Needs a PUBLISHED edition (SERVICE_UNAVAILABLE otherwise), for the rows' names as for registry filters/sorts. Nullable: an error isolates to this field instead of nulling the whole response (audit H2)."
    companies(
      filter: CompaniesFilter
      q: String
      sort: CompanySort = NAME
      first: Int = 20
      after: String
    ): CompanyConnection
    "Full financials series + computed latest + trajectory + long-format-only statements for a CUI. Source observations by CUI: a result does not assert that the CUI is a company or listed in the company directory (see CompanyFinancials). Null only when neither a typed nor a long-format statement is known."
    companyFinancials(cui: CUI!): CompanyFinancials
    "Resolve free text to a filter value: name→CUI (Meili candidates rehydrated from the public spine), regnum→CUI list (the pinned edition's normalized identifier), caen→code with revision and onrcCaen key, county→canonical. NAME and REGNUM need a PUBLISHED edition (SERVICE_UNAVAILABLE otherwise). Nullable for per-field error isolation (audit H2)."
    companyResolve(dim: CompanyResolveDim!, q: String!, limit: Int = 10): [CompanyResolveHit!]
    "companyResolve with its metadata (degraded, ambiguous) and, for NAME/REGNUM, the registry scope of the hits. registryScope (NAME/REGNUM only): the scopeKey the caller's page is bound to; a key this API did not issue, or a scope that is not the pinned one (also after a move during the request), is refused with INVALID_INPUT, never re-pinned. Omit it to take the current scope. limit <= 0 returns no hits, still scoped. Nullable: a refusal nulls this field only."
    companyResolveResult(
      dim: CompanyResolveDim!
      q: String!
      limit: Int = 10
      registryScope: String
    ): CompanyResolveResult
    "Count-ranked county/status/CAEN-division profile over the list's exact predicates. groupBy=COUNTY requires a selective filter. groupBy=CAEN_DIVISION needs the companies named by cui: a cui eq, or a cui in list of at most 10,000 CUIs, which other predicates may narrow. Without one (no filter, a county, a status), or with a CAEN-code predicate (caenCode, onrcCaen, also under exclude), it is refused with INVALID_INPUT, never answered in part. Needs a PUBLISHED edition. Nullable for per-field error isolation (audit H2)."
    companyCountyProfile(
      filter: CompaniesFilter
      groupBy: CompanyGroupBy = COUNTY
    ): CompanyCountyProfile
    "Cached landing aggregate for the /companies hub, bound to the current registry scope. Nullable for per-field error isolation (audit H2)."
    companyHubStats: CompanyHubStats
    "The current ONRC registry envelope, scope key and accessible published editions, read fresh (for client pinning)."
    companyRegistry: CompanyRegistryCapabilities
    "Bounded newest-first page (first 1..50) of the ANAF-assumed main activity's OUTCOME or EVIDENCE history, read under one pinned registry scope and rechecked. Null when the CUI is not a public directory company. Derivation / source-observation history, never legal effective dates. Nullable for per-field error isolation."
    companyMainActivityHistory(
      cui: CUI!
      kind: CompanyMainActivityHistoryKind = OUTCOMES
      first: Int = 20
      after: String
    ): CompanyMainActivityHistoryPage
  }

  extend type Entity {
    "Company summary for this entity by CUI (link-not-merge; via the cross-source contributor). Lean slice, not the full Company profile."
    company: CompanyEntitySummary
  }
`;

export const companiesTypeDefs = `${objectsAndQuery}\n\n${filterInput}`;

export const anafSecondaryTypeDefs = /* GraphQL */ `
  enum CompanyAnafTaxpayerClass {
    LARGE
    MEDIUM
  }

  type CompanyAnafEdition {
    taxpayerClass: CompanyAnafTaxpayerClass!
    effectiveDate: Date!
  }

  type CompanyAnafPdf {
    sourceUrl: String!
    fileSha256: String!
    page: Int!
    fileOrdinal: Int!
  }

  type CompanyAnafSecondaryLink {
    branchCui: CUI!
    parentCui: CUI!
    edition: CompanyAnafEdition!
    pdf: CompanyAnafPdf!
  }

  type CompanyAnafSecondaryEdge {
    cursor: String!
    node: CompanyAnafSecondaryLink!
  }

  type CompanyAnafSecondaryConnection {
    edges: [CompanyAnafSecondaryEdge!]!
    visibleObservationCount: Int!
    pageInfo: PageInfo!
  }

  type CompanyAnafSecondaryRead {
    availableEditions: [CompanyAnafEdition!]!
    selectedEditions: [CompanyAnafEdition!]!
    asSecondary: [CompanyAnafSecondaryLink!]!
    asCentral: CompanyAnafSecondaryConnection!
  }

  extend type Query {
    "Dated ANAF observations in both roles. Omit effectiveDate for the latest list per class. An empty list means unknown."
    companyAnafSecondaryLinks(
      cui: CUI!
      effectiveDate: Date
      first: Int = 20
      after: String
    ): CompanyAnafSecondaryRead
  }
`;
