import { err, ok, type Result } from 'neverthrow';

import {
  invalidInput,
  type ApiError,
  type CollectionFilterSpec,
  type FieldFilter,
  type FilterInput,
} from '@/modules/shared/index.js';

import { normalizeNgoText } from './filters.js';

import type { NgoRegistrySnapshot } from './types.js';

/** The complete words of the finder: each has its text on the website, so a new one is agreed first. */
export const NGO_FINDER_WORDS = {
  NgoFinderStatementState: ['filed', 'none_served', 'no_approved_cui'],
  NgoFinderTrend: ['rising', 'falling', 'mixed'],
  NgoFinderActivity: ['active', 'probably_active', 'inactive', 'unclear'],
  NgoFinderReason: [
    'status_disagrees',
    'status_not_recognised',
    'no_approved_cui',
    'no_recent_statement',
    'income_not_usable',
    'no_income',
  ],
  NgoFinderConflict: [
    'registrationDate',
    'name',
    'category',
    'status',
    'publicUtility',
    'county',
    'locality',
  ],
  NgoFinderSignalKind: ['registry_status', 'statement', 'tax_registration'],
  NgoFinderSignalValue: [
    'registered',
    'dissolved',
    'in_liquidation',
    'struck_off',
    'status_disagrees',
    'status_not_recognised',
    'income_above_zero',
    'income_zero',
    'income_negative',
    'income_flagged',
    'income_not_assessed',
    'income_blank',
    'none_served',
    'tax_active',
    'tax_inactive',
    'tax_winding_up_or_suspended',
    'tax_not_registered',
    'tax_not_known',
    'no_approved_cui',
  ],
  NgoFinderSource: ['ngo_register', 'finance_ministry', 'tax_office'],
  /** The groups of the user's own list, by place, and not on it. */
  NgoFinderRelation: ['group_1', 'group_2', 'group_3', 'group_4', 'group_5', 'none'],
  NgoFinderOutOfFocus: [
    'religious',
    'hunting_fishing',
    'inter_municipal',
    'mutual_aid',
    'breeders_growers',
    'owners_tenants',
  ],
} as const;
type Word<K extends keyof typeof NGO_FINDER_WORDS> = (typeof NGO_FINDER_WORDS)[K][number];

const column = (name: string) => ({ alias: 'a', column: name });

/**
 * Over `ngo.registry_activity a`, one row per organization of one register edition; the statement
 * adds `relation`.
 */
export const ngoFinderFilterSpec: CollectionFilterSpec = {
  collection: 'ngo_finder',
  sort: { default: 'sortNumber', allowed: ['sortNumber'] },
  fields: [
    {
      name: 'name',
      type: 'string',
      ops: ['contains'],
      column: column('normalized_name'),
      description: 'Case/accent-insensitive organization name fragment.',
    },
    { name: 'registryNumber', type: 'string', ops: ['eq'], column: column('registry_number') },
    {
      name: 'cui',
      type: 'string',
      ops: ['eq'],
      column: column('organization_cui'),
      description: 'Approved fiscal code, 2 to 10 digits, with or without RO.',
    },
    {
      name: 'countyCode',
      type: 'string',
      ops: ['eq'],
      column: column('county_code'),
      virtual: true,
      description: 'County code, e.g. CJ. See includeNeighbours and unclearCountyCount.',
    },
    {
      name: 'locality',
      type: 'string',
      ops: ['contains'],
      column: column('normalized_locality'),
      description: 'Case/accent-insensitive fragment of the locality as the register writes it.',
    },
    { name: 'category', type: 'string', ops: ['eq'], column: column('entity_kind') },
    { name: 'status', type: 'string', ops: ['eq', 'in'], column: column('source_registry_status') },
    {
      name: 'publicUtility',
      type: 'bool',
      ops: ['eq'],
      column: column('source_reports_public_utility'),
    },
    {
      name: 'income',
      type: 'money',
      ops: ['gte', 'lte'],
      column: column('band_income'),
      description:
        'Lei. The newest served year, where it is one of loadedYears and not flagged; else no match.',
    },
    {
      name: 'incomeTrend',
      type: 'enum',
      ops: ['eq'],
      enumValues: NGO_FINDER_WORDS.NgoFinderTrend,
      column: column('income_trend'),
    },
    {
      name: 'activity',
      type: 'enum',
      ops: ['eq', 'in'],
      enumValues: NGO_FINDER_WORDS.NgoFinderActivity,
      column: column('activity'),
    },
    {
      name: 'relation',
      type: 'enum',
      ops: ['eq', 'in'],
      enumValues: NGO_FINDER_WORDS.NgoFinderRelation,
      column: column('relation'),
      description: 'Only with ownList: its group by place, or none.',
    },
  ],
};

export interface NgoFinderIncome {
  readonly fiscalYear: number;
  readonly amount: string | null;
  /** Null: not assessed. */
  readonly suspected: boolean | null;
  readonly sourceUrl: string | null;
  readonly sourceRowNumber: number;
}
export interface NgoFinderSignal {
  readonly kind: Word<'NgoFinderSignalKind'>;
  readonly value: Word<'NgoFinderSignalValue'>;
  readonly fiscalYear: number | null;
  readonly asOf: string | null;
  readonly source: Word<'NgoFinderSource'>;
  readonly sourceUrl: string | null;
}
/** One organization. Null where its register entries disagree; the field is then in `conflicts`. */
export interface NgoFinderRow {
  readonly id: string;
  readonly sortNumber: number;
  readonly registryNumber: string;
  readonly registrationDate: string | null;
  readonly name: string | null;
  readonly nameWithheld: boolean;
  readonly category: string | null;
  readonly status: string | null;
  readonly publicUtility: boolean | null;
  readonly countyCode: string | null;
  readonly county: string | null;
  readonly locality: string | null;
  readonly cui: string | null;
  readonly entryCount: number;
  readonly conflicts: readonly Word<'NgoFinderConflict'>[];
  readonly statementState: Word<'NgoFinderStatementState'>;
  readonly income: readonly NgoFinderIncome[];
  readonly incomeTrend: Word<'NgoFinderTrend'> | null;
  readonly activity: Word<'NgoFinderActivity'>;
  readonly activityReason: Word<'NgoFinderReason'> | null;
  readonly signals: readonly NgoFinderSignal[];
  /** Null without the user's own list. A row without a fiscal code is never on it. */
  readonly relation: Word<'NgoFinderRelation'> | null;
  /** The group by which the row is out of the finder's focus; null: in focus. */
  readonly outOfFocus: Word<'NgoFinderOutOfFocus'> | null;
}
export interface NgoFinderCount {
  readonly value: string | null;
  readonly count: number;
}
export interface NgoFinderPage {
  readonly edges: readonly { readonly cursor: string; readonly node: NgoFinderRow }[];
  readonly hasNext: boolean;
  readonly totalCount: number;
  /** Null without a county filter. */
  readonly unclearCountyCount: number | null;
  /** Matching rows without an approved fiscal code. */
  readonly withoutCodeCount: number;
  /** Matching rows that are out of focus, shown or not; the other numbers are of the rows shown. */
  readonly outOfFocusCount: number;
  readonly counts: Readonly<
    Record<'county' | 'category' | 'status' | 'activity', readonly NgoFinderCount[]>
  > & {
    /** Null without the user's own list. */
    readonly relation: readonly NgoFinderCount[] | null;
  };
  readonly loadedYears: readonly number[];
  readonly snapshot: NgoRegistrySnapshot;
}
export interface NgoFinderQuestion {
  readonly filter: FilterInput;
  readonly includeNeighbours: boolean;
  /** The user's own list: fiscal codes in groups. Used for one answer, never kept or logged. */
  readonly ownList?: readonly (readonly string[])[];
  readonly hideOutOfFocus: boolean;
}
export interface NgoFinderRequest extends NgoFinderQuestion {
  readonly first: number;
  readonly after?: string;
}
/** Every matching row in the list's order; none when there are more than `limit`. */
export type NgoFinderList = Pick<
  NgoFinderPage,
  'totalCount' | 'outOfFocusCount' | 'loadedYears' | 'snapshot'
> & {
  readonly rows: readonly NgoFinderRow[];
};
export interface NgoFinderRepository {
  page(request: NgoFinderRequest): Promise<Result<NgoFinderPage, ApiError>>;
  all(question: NgoFinderQuestion, limit: number): Promise<Result<NgoFinderList, ApiError>>;
  /** The approved fiscal codes of the finder's organizations. */
  approvedCodes(): Promise<Result<ReadonlySet<string>, ApiError>>;
}

export const getNgoFinderPage = (
  repo: NgoFinderRepository,
  request: NgoFinderRequest
): Promise<Result<NgoFinderPage, ApiError>> => {
  if (request.first < 1 || request.first > 100)
    return Promise.resolve(err(invalidInput('first must be an integer from 1 to 100', 'first')));
  const question = finderQuestion(request);
  return question.isErr() ? Promise.resolve(err(question.error)) : repo.page(question.value);
};

const MAX_LIST_GROUPS = 5;
const MAX_LIST_CODES = 20_000;
const areCodes = (codes: readonly string[]): boolean =>
  codes.length <= MAX_LIST_CODES && codes.every((code) => /^[0-9]{2,10}$/u.test(code));

/** Which codes of the user's own list stand in the finder; compared here, not in a statement. */
export const checkNgoFinderList = async (
  repo: NgoFinderRepository,
  codes: readonly string[]
): Promise<Result<{ matched: number; notFound: readonly number[] }, ApiError>> => {
  if (!areCodes(codes)) return err(invalidInput('codes is not valid', 'codes'));
  return (await repo.approvedCodes()).map((approved) => {
    const notFound = codes.flatMap((code, place) => (approved.has(code) ? [] : [place]));
    return { matched: codes.length - notFound.length, notFound };
  });
};

/** The checked question, its filter as the data is written. */
export const finderQuestion = <Q extends NgoFinderQuestion>(question: Q): Result<Q, ApiError> => {
  const { filter, includeNeighbours, ownList } = question;
  const codes = ownList?.flat();
  if (ownList === undefined || codes === undefined) {
    if (filter['relation'] !== undefined)
      return err(invalidInput('relation needs ownList', 'relation'));
  } else if (
    ownList.length > MAX_LIST_GROUPS ||
    !areCodes(codes) ||
    new Set(codes).size !== codes.length
  )
    return err(invalidInput('ownList is not valid', 'ownList'));
  return finderRequestFilter(filter, includeNeighbours).map((checked) => ({
    ...question,
    filter: checked,
  }));
};

/** The request's filter as the data is written. A value that would filter nothing is refused. */
export const finderRequestFilter = (
  filter: FilterInput,
  includeNeighbours: boolean
): Result<FilterInput, ApiError> => {
  if (includeNeighbours && typeof filter['countyCode']?.['eq'] !== 'string')
    return err(invalidInput('includeNeighbours needs countyCode', 'includeNeighbours'));
  const changed: Record<string, FieldFilter> = {};
  for (const field of ['name', 'locality']) {
    const contains = filter[field]?.['contains'];
    if (typeof contains !== 'string') continue;
    const text = normalizeNgoText(contains);
    if (text === '') return err(invalidInput(`${field} must contain a letter or a digit`, field));
    changed[field] = { contains: text };
  }
  const cui = filter['cui']?.['eq'];
  if (typeof cui === 'string') {
    const digits = /^(?:RO)?\s*([0-9]{2,10})$/iu.exec(cui.trim())?.[1];
    if (digits === undefined) return err(invalidInput('cui must have 2 to 10 digits', 'cui'));
    changed['cui'] = { eq: digits };
  }
  return ok({ ...filter, ...changed });
};
