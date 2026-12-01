/**
 * Companies module — filter spec (plan §7). One `CollectionFilterSpec`; the kernel
 * derives the GraphQL input + SQL conditions + the stable `fhash` from it. The
 * module only DECLARES the spec.
 *
 * Aliases MUST match the repo FROM clause:
 *   `o`  core.organizations (the directory spine)
 *   `f`  companies_v2.fiscal_status (ANAF)
 *   `p`  companies_v2.onrc_published_profiles, bound to the pinned edition
 *   `i`  companies_v2.onrc_published_identifier_profiles (repo semijoin)
 *   `c`  companies_v2.onrc_published_caen_observations (repo semijoin)
 *
 * The ONRC fields are VIRTUAL (repo-intercepted): they compile against the
 * pinned edition only, and a request carrying one while no edition is
 * published is refused (`ServiceUnavailable`), never answered as empty.
 *   - `status`, `county`, `caenCode`, `onrcCaen` are ONE positive semijoin over
 *     the identifier profiles: every given criterion must hold on the SAME
 *     resolved identifier (status/county/CAEN of separate registrations never
 *     combine). Each CUI is listed once.
 *   - `legalForm`, `registrationDate`, `registrationDatePresent` read the CUI's
 *     qualified profile scalar (null when the evidence conflicts).
 *   - every `exclude` / absence form needs complete evidence: unknown,
 *     partial, unresolved or hidden evidence is never read as absence.
 * `hasFinancials` stays a virtual EXISTS over public statements.
 * ANAF fields (`vatPayer`, `declaredFiscallyInactive`, `mainCaenCode`) are
 * physical and independent: `declaredFiscallyInactive=false` is only ANAF's
 * declared-fiscal-list state, never an ONRC activity state.
 */

import type { CollectionFilterSpec, FilterInput } from '@/modules/shared/index.js';

/** Edition-bound filter fields (refused while no ONRC edition is published). */
export const COMPANY_REGISTRY_FILTER_FIELDS = [
  'status',
  'county',
  'caenCode',
  'onrcCaen',
  'legalForm',
  'registrationDate',
  'registrationDatePresent',
] as const;

/** Repo-intercepted virtual filter fields (kernel composer must skip these). */
export const COMPANY_VIRTUAL_FIELDS = [...COMPANY_REGISTRY_FILTER_FIELDS, 'hasFinancials'] as const;

/** Driving predicates that bound a `groupBy=county` aggregate. */
export const COMPANY_AGGREGATE_DRIVING_FIELDS = [
  'county',
  'status',
  'caenCode',
  'onrcCaen',
] as const;

/**
 * The most companies `groupBy=caenDivision` is served for: the longest `cui`
 * list it accepts. The grouping reads every named company on its own, through
 * the published views bound to its CUI. Measured on the serving database on
 * 27 November 2026: a list of 10,000 CUIs in 0.9 s, and in 0.3 s with a
 * county and a status beside it. A longer list is refused, never answered in
 * part.
 */
export const CAEN_DIVISION_MAX_COMPANIES = 10_000;

/** The operators each CAEN field compiles to a predicate (registry-sql.ts). */
const CAEN_CRITERION_OPS = {
  caenCode: ['eq', 'in', 'prefix'],
  onrcCaen: ['eq', 'in'],
} as const;

/** The operand shapes `stringValues` (shell/repo/filter-helpers.ts) reads per operator. */
const OPERAND_READ: Readonly<Record<string, (value: unknown) => boolean>> = {
  eq: (value) => typeof value === 'string' || typeof value === 'number',
  in: (value) => Array.isArray(value) && value.length > 0,
  prefix: (value) => typeof value === 'string',
};

const hasOperand = (ff: unknown, ops: readonly string[]): boolean => {
  if (typeof ff !== 'object' || ff === null) return false;
  const record = ff as Readonly<Record<string, unknown>>;
  return ops.some((op) => OPERAND_READ[op]?.(record[op]) === true);
};

/** A CAEN predicate actually applies: an empty `{}` field compiles to none. */
export const hasCaenCriterion = (filter: FilterInput): boolean =>
  Object.entries(CAEN_CRITERION_OPS).some(
    ([field, ops]) => hasOperand(filter[field], ops) || hasOperand(filter.exclude?.[field], ops)
  );

/** Why a filter cannot scope `groupBy=caenDivision`. */
export type CaenDivisionScopeRefusal = 'cuiRequired' | 'cuiListTooLong' | 'caenPredicate';

/**
 * Whether a filter can scope `groupBy=caenDivision`: null, or the reason it
 * cannot. Decided on the filter alone: a refused grouping issues no statement.
 *
 *  - The filter must NAME its companies: a `cui` eq (a string or a number),
 *    or a `cui` in list. The list holds at most `bound` entries, counted as
 *    given and beside an eq too: every entry is a bound parameter of the
 *    statement. Every other predicate only narrows the named companies. A
 *    county, a status or an exclusion names no company: such a scope is never
 *    cut short when it is small, so it costs what its whole driving set
 *    costs, whatever its population.
 *  - A CAEN-code predicate (`caenCode`, `onrcCaen`, also under `exclude`) is
 *    not accepted beside them. The database evaluates it for every identifier
 *    of the county and status next to it, not for the named companies:
 *    measured at 8.1 s for 5,000 CUIs and 11.0 s for 10,000 in one county,
 *    where the same lists without it took under a second.
 */
export const caenDivisionScopeRefusal = (
  filter: FilterInput,
  bound: number
): CaenDivisionScopeRefusal | null => {
  const cui: unknown = filter['cui'];
  // Only the criterion's OWN operands, in the shapes that are sure to compile
  // to a condition on the CUI: the filter compiler enumerates own keys.
  const operands =
    typeof cui === 'object' && cui !== null && !Array.isArray(cui) ? Object.entries(cui) : [];
  let named = false;
  let listed = 0;
  for (const [op, value] of operands as [string, unknown][]) {
    if (op === 'eq' && (typeof value === 'string' || typeof value === 'number')) named = true;
    if (op === 'in' && Array.isArray(value)) {
      named = true;
      listed = value.length;
    }
  }
  if (!named) return 'cuiRequired';
  if (listed > bound) return 'cuiListTooLong';
  return hasCaenCriterion(filter) ? 'caenPredicate' : null;
};

export const companiesFilterSpec: CollectionFilterSpec = {
  collection: 'companies',
  fields: [
    {
      name: 'cui',
      type: 'string',
      ops: ['eq', 'in'],
      column: { alias: 'o', column: 'cui' },
      array: true,
      exclude: true,
      description: 'Normalized CUI (1–13 digits). Index seek on organizations_cui_uq.',
    },
    {
      name: 'county',
      type: 'string',
      ops: ['eq', 'in'],
      column: { alias: 'i', column: 'county_codes' },
      array: true,
      exclude: true,
      description:
        'County code (e.g. CJ, B) or county name (diacritic-folded, no unaccent), resolved through public county territories. Positive: a resolved identifier of the pinned ONRC edition whose derived-geography county set holds it, on the same identifier as the other ONRC criteria. exclude: only companies whose complete county consensus is known and differs (multiple, partial, missing or unresolved geography never matches a negative). Refused while no edition is published.',
    },
    {
      name: 'status',
      type: 'string',
      ops: ['eq', 'in'],
      column: { alias: 'i', column: 'status_codes' },
      array: true,
      exclude: true,
      description:
        'ONRC status code (e.g. 1048 funcțiune, 1084 radiată). Positive: ANY public original status observation on a resolved identifier of the pinned edition carries the code, also next to a conflicting code on that identifier; on the same identifier as the other ONRC criteria. Not a priority pick and not the CUI headline. exclude: only companies with complete status evidence and no such code. Never merged with ANAF declaredFiscallyInactive. Refused while no edition is published.',
    },
    {
      name: 'caenCode',
      type: 'string',
      ops: ['eq', 'in', 'prefix'],
      column: { alias: 'c', column: 'caen_code' },
      array: true,
      exclude: true,
      description:
        'Broad CURRENT ONRC class match: the 4-digit code (prefix: 1-3 digits) in ANY known revision among the qualified CAEN class observations (four-digit original token, known revision, catalog label) of the pinned edition, on the same identifier as the other ONRC criteria. Short tokens, unknown revisions and unlabeled keys never match. No older editions and not the ANAF fiscal CAEN code (use mainCaenCode). The same digits can mean different activities in different revisions: use onrcCaen for one revision. exclude: only companies with complete CAEN coverage and no qualified class observation of the code. An unparsed or unknown-revision observation makes coverage partial, so that company is not kept; a short token or unlabeled key with the same digits does not block the exclusion. No qualified match is not proof that no source observation or activity exists. Refused while no edition is published.',
    },
    {
      name: 'onrcCaen',
      type: 'string',
      ops: ['eq', 'in'],
      column: { alias: 'c', column: 'caen_code' },
      array: true,
      exclude: true,
      description:
        "Exact ONRC CAEN selector '<revision>:<code>' (revision rev0, rev1, rev2 or rev3; e.g. rev2:6201, rev0:1111), as returned in companyResolve(dim: CAEN) key. Matches a qualified public class observation (four-digit original token, known revision, catalog label) of exactly that revision and code in the pinned edition, on the same identifier as the other ONRC criteria. exclude needs complete CAEN coverage (an unparsed or unknown-revision observation makes it partial) and means no qualified class match. Refused while no edition is published.",
    },
    {
      name: 'legalForm',
      type: 'string',
      ops: ['eq', 'in'],
      column: { alias: 'p', column: 'legal_form' },
      array: true,
      exclude: true,
      description:
        "The pinned edition's qualified CUI legal form (no value when public observations conflict). exclude: only a known single or consistent value that differs. Refused while no edition is published.",
    },
    {
      name: 'vatPayer',
      type: 'bool',
      ops: ['eq'],
      column: { alias: 'f', column: 'is_vat_payer' },
      exclude: true,
      description: 'ANAF VAT-payer flag (joins fiscal_status; no index).',
    },
    {
      name: 'declaredFiscallyInactive',
      type: 'bool',
      ops: ['eq'],
      column: { alias: 'f', column: 'is_inactive' },
      exclude: true,
      description:
        "ANAF declared-fiscally-inactive-list flag. false is only ANAF's list state: NOT an ONRC status and NOT operating-active (§13-R1).",
    },
    {
      name: 'mainCaenCode',
      type: 'string',
      ops: ['eq', 'in'],
      column: { alias: 'f', column: 'main_caen_code' },
      array: true,
      exclude: true,
      description:
        'ANAF fiscal CAEN code (fiscal_status.main_caen_code, legacy name; a source observation, not a principal activity; ANAF TVA publishes no revision; no index; residual). Independent of the ONRC caenCode/onrcCaen observations.',
    },
    {
      name: 'registrationDate',
      type: 'date',
      ops: ['between'],
      column: { alias: 'p', column: 'recorded_date' },
      description:
        "The pinned edition's qualified RECORDED date (the date ONRC recorded; civil date, day precision): NEVER a founding date or an age. Companies without a qualified value do not match. Refused while no edition is published.",
    },
    {
      name: 'registrationDatePresent',
      type: 'bool',
      ops: ['isNull'],
      column: { alias: 'p', column: 'recorded_date' },
      description:
        'Recorded-date presence (§14.2). isNull:false = a qualified recorded date; isNull:true = every public observation lacks a date (basis missing). Conflicting or unresolved dates match neither. Refused while no edition is published.',
    },
    {
      name: 'hasFinancials',
      type: 'bool',
      ops: ['isNull'],
      column: { alias: 'o', column: 'cui' },
      description:
        'EXISTS over companies_v2.financials (coverage probe; repo-intercepted virtual).',
    },
  ],
  sort: { default: 'name', allowed: ['name', 'registrationDate', 'cui'] },
};

/**
 * Status display text for COMPATIBILITY fields only (`CompanyStatus.label`,
 * status facet labels): this API's static nomenclature, never an
 * ONRC-observed label (observed labels stay NULL until a source bundle
 * binding is proved).
 */
export const COMPANY_STATUS_NOMENCLATURE: Readonly<Record<string, string>> = {
  '1084': 'radiată',
  '1048': 'funcțiune',
  '1074': 'întrerupere temporară de activitate',
  '1049': 'dizolvare',
  '1052': 'lichidare',
  '1070': 'faliment',
  '1107': 'insolvență',
  '1057': 'reorganizare judiciară',
};

export const COMPANIES_FILTER_SPECS = {
  companies: companiesFilterSpec,
} as const;
