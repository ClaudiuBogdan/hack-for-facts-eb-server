/**
 * The analysis API's contract grain answered from the money build (PROC-KB0Z, slices a and b;
 * root, 28 Nov): the same facts, floor, D6 and joint-win rule as procurementTotals, so a
 * figure here equals the totals answer for the same keys by construction.
 *
 * - recordCount is the record population: every contract-award fact of the scope's record
 *   kinds, any status (one fact per record: `awarded` for ordinary contracts and call-offs,
 *   `framework_ceiling` for framework agreements). It equals the contract-award views' lists
 *   and the totals' own `population` count.
 * - withValueCount and every lei figure are the facts procurementTotals counts: status
 *   awarded, additive, with a lei amount, dated inside a window, and for a supplier scope
 *   without joint wins (`exclusionOf`, the totals rule itself). Joint-win money of a supplier
 *   scope is `valueWithheldAssociationSum`.
 *
 * Pure: the shell reads the aggregate rows (the totals' grouped read, optionally per month).
 */

import { err, ok, type Result } from 'neverthrow';

import { invalidInput, withoutLeadingZeros, type ApiError } from '@/modules/shared/index.js';

import { scopeWindow, type AnalysisScope } from './analysis-scope.js';
import { caMoneyExclusion } from './ca-money-scope.js';
import { BASIS_ALLOW_FLOOR, COUNT_TIME_DEGRADE_FLOOR, type MeasureId } from './constants.js';
import {
  baniToLei,
  exclusionOf,
  type AggregateFilters,
  type ContractKind,
  type FactAggregate,
  type FactStatus,
  type TotalsFilters,
  type ValueKind,
} from './money-totals.js';

import type { GrainQualityVerdict } from './gate-v2.js';
import type {
  AnalysisRecordRow,
  AnalysisRecordsSort,
  AnalysisSeriesRow,
  AnalysisStatsRead,
} from './ports.js';

/** The statuses a contract-grain figure counts (the totals default). */
const COUNTED_STATUSES = ['awarded'] as const;
/** The same statuses, for the shell's value order (it must order by exactly the counted lei). */
export const CA_MONEY_COUNTED_STATUSES: readonly FactStatus[] = COUNTED_STATUSES;

/** Attached to every contract-grain envelope this source answers. */
export const CA_MONEY_VALUE_NOTE =
  'contract awards: recordCount is every contract-award record of the scope (one per contract across notice versions), any status — in a window, the dated ones (as the contract-award lists count them; undated records are undatedInScope), with no window every record (as procurementTotals counts its population); withValueCount and lei figures are the records procurementTotals counts (status awarded, a summable lei amount, published lei without VAT conversion, VAT inclusion unknown here); a framework agreement’s money is its ceiling';

/** Attached to supplier-scoped contract-grain envelopes. */
export const CA_MONEY_JOINT_NOTE =
  'a firm’s own figures leave jointly won contracts out of withValueCount and lei figures (their money is valueWithheldAssociationSum) until the split rule is decided; recordCount includes them';

/** One contract-award record kind as the money build holds it. */
export interface RecordShape {
  readonly contractKind: ContractKind;
  readonly valueKind: ValueKind;
}

const ORDINARY: RecordShape = { contractKind: 'ordinary', valueKind: 'awarded' };
const CALL_OFF: RecordShape = { contractKind: 'call_off', valueKind: 'awarded' };
const FRAMEWORK: RecordShape = {
  contractKind: 'framework_agreement',
  valueKind: 'framework_ceiling',
};

/**
 * The record shapes a scope selects. frameworkRole unset is the purchases-only default
 * (ordinary contracts and call-offs, never a ceiling); `all` adds framework agreements.
 * recordKind narrows to award records or framework agreements; the two intersect.
 */
export const recordShapesOf = (scope: AnalysisScope): readonly RecordShape[] => {
  const byRole: readonly RecordShape[] =
    scope.frameworkRole === undefined
      ? [ORDINARY, CALL_OFF]
      : scope.frameworkRole === 'standalone'
        ? [ORDINARY]
        : scope.frameworkRole === 'call_off'
          ? [CALL_OFF]
          : scope.frameworkRole === 'framework_ceiling'
            ? [FRAMEWORK]
            : [ORDINARY, CALL_OFF, FRAMEWORK];
  if (scope.recordKind === undefined) return byRole;
  const kinds: readonly RecordShape[] =
    scope.recordKind === 'framework_agreement' ? [FRAMEWORK] : [ORDINARY, CALL_OFF];
  return byRole.filter((shape) => kinds.includes(shape));
};

/** The last day of a `YYYY-MM` month. */
const monthEnd = (month: string): string => {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(last).padStart(2, '0')}`;
};

/** The CPV prefix of the scope's one CPV level (canonical codes trimmed to their level). */
const cpvPrefixOf = (scope: AnalysisScope): string | null => {
  if (scope.cpvCode !== undefined) return scope.cpvCode.slice(0, 8);
  if (scope.cpvCategory !== undefined) return scope.cpvCategory.slice(0, 5);
  if (scope.cpvClass !== undefined) return scope.cpvClass.slice(0, 4);
  if (scope.cpvGroup !== undefined) return scope.cpvGroup.slice(0, 3);
  if (scope.cpvDivision !== undefined) return scope.cpvDivision.slice(0, 2);
  return null;
};

/** A compiled scope: the totals' filters, the value kinds read, and whether it is windowed. */
export interface CaMoneyQuery {
  readonly filters: AggregateFilters;
  readonly valueKinds: readonly ValueKind[];
  /** The fact shapes (contract kind × value kind) the scope counts. */
  readonly shapes: readonly RecordShape[];
  readonly bounded: boolean;
  /** The portal's procedure type label (money build 2's `procedure_type`); null when unscoped. */
  readonly procedureType: string | null;
}

export const compileCaMoneyScope = (scope: AnalysisScope): Result<CaMoneyQuery, ApiError> => {
  const excluded = caMoneyExclusion(scope);
  if (excluded !== undefined) return err(invalidInput(excluded, 'scope'));
  const shapes = recordShapesOf(scope);
  const window = scopeWindow(scope);
  const contractKinds = [...new Set(shapes.map((shape) => shape.contractKind))];
  return ok({
    filters: {
      procurementKinds: ['contract_award'],
      contractKinds,
      from: window?.from === undefined ? null : `${window.from}-01`,
      to: window?.to === undefined ? null : monthEnd(window.to),
      buyerCode: scope.authorityCui ?? null,
      // One form for D6, the names view and the build's supplier map (PROC-DG0B review).
      supplierCode: scope.supplierCui === undefined ? null : withoutLeadingZeros(scope.supplierCui),
      cpvPrefix: cpvPrefixOf(scope),
      countyCode: scope.buyerCounty ?? null,
      siruta: null,
      vatBases: null,
      q: null,
    },
    valueKinds: [...new Set(shapes.map((shape) => shape.valueKind))],
    shapes,
    bounded: window !== undefined,
    procedureType: scope.procedureType ?? null,
  });
};

/** A fact row as the shell reads it, with its contract kind and (series) month. */
export interface CaMoneyRow extends FactAggregate {
  readonly contractKind: ContractKind | null;
  /** `YYYY-MM` of award_day; null when undated. */
  readonly month: string | null;
}

const isShape = (row: CaMoneyRow, query: CaMoneyQuery): boolean =>
  query.shapes.some(
    (shape) => shape.contractKind === row.contractKind && shape.valueKind === row.valueKind
  );

/** The totals rule for this scope: null when the fact counts. */
const countsAsTotals = (row: CaMoneyRow, query: CaMoneyQuery): boolean => {
  const filters: TotalsFilters = { ...query.filters, statuses: COUNTED_STATUSES };
  return exclusionOf(row, { filters }) === null;
};

interface Tally {
  rows: bigint;
  withValue: bigint;
  sumBani: bigint;
  summed: boolean;
  jointBani: bigint;
  jointSummed: boolean;
}

const emptyTally = (): Tally => ({
  rows: 0n,
  withValue: 0n,
  sumBani: 0n,
  summed: false,
  jointBani: 0n,
  jointSummed: false,
});

const add = (tally: Tally, row: CaMoneyRow, query: CaMoneyQuery): void => {
  tally.rows += row.count;
  if (countsAsTotals(row, query)) {
    tally.withValue += row.count;
    tally.sumBani += row.sumBani;
    tally.summed = true;
    return;
  }
  // A supplier scope's joint wins that would otherwise count: the unattributed money.
  if (query.filters.supplierCode !== null && row.jointWin) {
    const solo = exclusionOf(row, {
      filters: { ...query.filters, supplierCode: null, statuses: COUNTED_STATUSES },
    });
    if (solo === null) {
      tally.jointBani += row.sumBani;
      tally.jointSummed = true;
    }
  }
};

const lei = (summed: boolean, bani: bigint): string | null => (summed ? baniToLei(bani) : null);

/**
 * The stats of a scope from its per-month rows. A windowed scope counts dated facts in the
 * window (undated ones are `undatedCount`); an unwindowed scope counts every fact.
 */
export const caMoneyStats = (
  rows: readonly CaMoneyRow[],
  query: CaMoneyQuery
): AnalysisStatsRead => {
  // The same facts and exclusion rule as the ordinary scope. Parts exist only
  // when a selection includes both limits and awards. No extra reads.
  const parts =
    query.shapes.length > 1 && query.shapes.some((s) => s.valueKind === 'framework_ceiling')
      ? query.shapes.map((shape) => ({ ...shape, tally: emptyTally() }))
      : undefined;
  const scope = emptyTally();
  const undated = emptyTally();
  // The undated bucket's money is what would count were it dated (the window cannot apply).
  const undatedQuery: CaMoneyQuery = {
    ...query,
    filters: { ...query.filters, from: null, to: null },
  };
  let min: string | null = null;
  let max: string | null = null;
  for (const row of rows) {
    if (!isShape(row, query)) continue;
    if (!row.dated) add(undated, row, undatedQuery);
    if (query.bounded && !row.dated) continue;
    add(scope, row, query);
    const part = parts?.find(
      (p) => p.contractKind === row.contractKind && p.valueKind === row.valueKind
    );
    if (part !== undefined) add(part.tally, row, query);
    const month = row.month ?? null;
    if (row.dated && month !== null && row.count > 0n) {
      if (min === null || month < min) min = month;
      if (max === null || month > max) max = month;
    }
  }
  const supplierScoped = query.filters.supplierCode !== null;
  return {
    ...(parts === undefined
      ? {}
      : {
          contractAmounts: parts.map(({ contractKind, valueKind, tally }) => ({
            contractKind,
            valueKind,
            recordCount: tally.rows.toString(),
            withValueCount: tally.withValue.toString(),
            sumLei: lei(tally.summed, tally.sumBani),
            unattributedJointLei: lei(tally.jointSummed, tally.jointBani),
          })),
        }),
    rows: scope.rows.toString(),
    withValue: scope.withValue.toString(),
    withEstimated: '0',
    valueAwardedSum: lei(scope.summed, scope.sumBani),
    valueEstimatedSum: null,
    valueCeilingSum: null,
    valueModAdjustedSum: null,
    valueAwardedMatchedSum: null,
    minMonth: min,
    maxMonth: max,
    undatedCount: undated.rows.toString(),
    undatedValueRon: lei(undated.summed, undated.sumBani),
    valueWithheldAssociationSum: supplierScoped
      ? scope.jointSummed
        ? baniToLei(scope.jointBani)
        : null
      : null,
  };
};

// ── Records (PROC-KB0Z: the rows one stats block counts) ───────────────────────

/**
 * One fact of a records page as the money build holds it: the population, its order and every
 * figure come from the build, under the stats' own WHERE and shapes; only the row's details (title,
 * buyer, winner) are read from production's contract-award views, by key.
 */
export interface CaMoneyRecordFact {
  /** `<source_name>:<match_id>`, as the build keys it (the contract-award record id). */
  readonly recordId: string;
  readonly contractKind: ContractKind | null;
  readonly valueKind: ValueKind;
  readonly status: FactStatus;
  readonly additive: boolean;
  /** YYYY-MM-DD; null when undated (only an unwindowed scope lists one). */
  readonly awardDay: string | null;
  readonly amountBani: bigint | null;
  readonly jointWin: boolean;
  readonly cpvCode: string | null;
}

/** A page of facts and the exact size of its population (the stats `rows`). */
export interface CaMoneyRecordPage {
  readonly total: number;
  readonly facts: readonly CaMoneyRecordFact[];
}

export interface CaMoneyRecordPageRequest {
  readonly sort: AnalysisRecordsSort;
  readonly offset: number;
  readonly limit: number;
}

/**
 * A record's details from production's contract-award views, gated as those surfaces gate them
 * (the names view and D6 for winners, the person flag for buyers, the free-text rule for titles).
 * A joint award, or a winner the gate withholds, names no supplier.
 */
export interface CaMoneyRecordDetail {
  readonly title: string | null;
  readonly authorityCui: string | null;
  readonly authorityName: string | null;
  readonly supplierCui: string | null;
  readonly supplierName: string | null;
  readonly supplierDisplayKind: 'company' | 'person_masked' | 'code_only' | null;
}

/** The views' details of build record ids; an id the release no longer holds is absent. */
export interface CaMoneyRecordDetailsPort {
  detailsOf(
    recordIds: readonly string[]
  ): Promise<Result<ReadonlyMap<string, CaMoneyRecordDetail>, ApiError>>;
}

/**
 * The lei a fact adds to its scope's valueAwardedSum (the stats' own rule, `exclusionOf` under the
 * counted statuses): null when the figures leave it out (another status, not additive, no amount,
 * or a joint win in a supplier scope). Summed over a scope's records it is the scope's sum.
 */
export const caMoneyCountedLei = (fact: CaMoneyRecordFact, query: CaMoneyQuery): string | null => {
  if (fact.amountBani === null) return null;
  const dated = fact.awardDay !== null;
  const counted =
    exclusionOf(
      {
        status: fact.status,
        additive: fact.additive,
        hasAmount: true,
        dated,
        inRange: dated,
        jointWin: fact.jointWin,
      },
      { filters: { ...query.filters, statuses: COUNTED_STATUSES } }
    ) === null;
  return counted ? baniToLei(fact.amountBani) : null;
};

/** The record kind a contract kind is listed as (the scope's recordKind values). */
const recordKindOf = (kind: ContractKind | null): string | null =>
  kind === null ? null : kind === 'framework_agreement' ? 'framework_agreement' : 'contract_award';

/**
 * A records row: date, value, status, kind and CPV from the build (so the page sums to its
 * figures); title, buyer and winner from the views' details (no supplier for a fact the build marks
 * a joint win). A fact whose details the release no longer holds is still listed (never dropped: the total is the figures' count), with no title,
 * buyer or supplier, and `detailsAvailable` false.
 */
export const caMoneyRecordRow = (
  fact: CaMoneyRecordFact,
  query: CaMoneyQuery,
  detail: CaMoneyRecordDetail | undefined
): AnalysisRecordRow => {
  // A fact the build counts as a joint win names no supplier, whatever winners a later release
  // lists for its id (Sol round 1): its money is never shown beside one firm.
  const supplier = fact.jointWin ? undefined : detail;
  return {
    id: fact.recordId,
    date: fact.awardDay,
    title: detail?.title ?? null,
    authorityCui: detail?.authorityCui ?? null,
    authorityName: detail?.authorityName ?? null,
    supplierCui: supplier?.supplierCui ?? null,
    supplierName: supplier?.supplierName ?? null,
    supplierDisplayKind: supplier?.supplierDisplayKind ?? null,
    valueRon: caMoneyCountedLei(fact, query),
    status: fact.status,
    recordKind: recordKindOf(fact.contractKind),
    contractKind: fact.contractKind,
    valueKind: fact.valueKind,
    cpvCode: fact.cpvCode,
    detailsAvailable: detail !== undefined,
  };
};

/** The series measures this source serves (the anchor ones, as the DA grain does). */
const SERIES_MEASURES: ReadonlySet<MeasureId> = new Set([
  'recordCount',
  'withValueCount',
  'valueAwardedSum',
]);

export const caMoneySeriesMeasureServed = (measure: MeasureId): boolean =>
  SERIES_MEASURES.has(measure);

/** Monthly series rows from per-month rows; `month: null` is the undated bucket. */
export const caMoneySeries = (
  rows: readonly CaMoneyRow[],
  query: CaMoneyQuery,
  measure: MeasureId
): readonly AnalysisSeriesRow[] => {
  const byMonth = new Map<string | null, Tally>();
  for (const row of rows) {
    if (!isShape(row, query)) continue;
    const month = row.month;
    const tally = byMonth.get(month) ?? emptyTally();
    add(tally, row, query);
    byMonth.set(month, tally);
  }
  const months = [...byMonth.keys()].sort((a, b) =>
    a === null ? 1 : b === null ? -1 : a < b ? -1 : a > b ? 1 : 0
  );
  return months.map((month) => {
    const tally = byMonth.get(month) ?? emptyTally();
    const awarded = lei(tally.summed, tally.sumBani);
    const value =
      month === null
        ? measure === 'valueAwardedSum'
          ? null
          : '0'
        : measure === 'recordCount'
          ? tally.rows.toString()
          : measure === 'withValueCount'
            ? tally.withValue.toString()
            : (awarded ?? '0.00');
    return {
      month,
      value,
      recordCount: tally.rows.toString(),
      withValue: tally.withValue.toString(),
      valueAwardedSum: awarded,
    };
  });
};

/** The money build's contract-award coverage, under the build's floor (counts as digit strings). */
export interface CaMoneyCoverage {
  /** Contract-award records (awarded and framework_ceiling facts), any status. */
  readonly total: string;
  readonly dated: string;
  /** Status awarded and additive. */
  readonly counted: string;
  /** Counted with a lei amount. */
  readonly valued: string;
  readonly withCpv: string;
  /** With the buyer's county. */
  readonly withGeo: string;
  /** Σ bani of the valued facts, and of those dated / placed. */
  readonly moneyBani: string;
  readonly moneyDatedBani: string;
  readonly moneyGeoBani: string;
}

/** The reads the money-build contract grain needs (the totals reader implements them). */
export interface CaMoneyPort {
  activeBuild(): Promise<Result<string | null, ApiError>>;
  caFloor(build: string): Promise<Result<string | null, ApiError>>;
  supplierRef(build: string, supplierCode: string): Promise<Result<string | null, ApiError>>;
  /** The totals' grouped read (the scope's filters), also grouped by contract kind and month. */
  contractRows(
    build: string,
    query: CaMoneyQuery,
    supplierRef: string | null,
    caFloor: string
  ): Promise<Result<readonly CaMoneyRow[], ApiError>>;
  /** One row per bucket key of a served dimension, tallied by the totals rule (`CaMoneyKeyRow`). */
  contractBreakdown(
    build: string,
    query: CaMoneyQuery,
    supplierRef: string | null,
    caFloor: string,
    dimension: string
  ): Promise<Result<readonly CaMoneyKeyRow[], ApiError>>;
  contractCoverage(build: string, caFloor: string): Promise<Result<CaMoneyCoverage, ApiError>>;
  /**
   * One page of the scope's facts (the stats' WHERE and shapes, dated only when windowed), ordered
   * by `sort` and then the record id, and the exact count of the population.
   */
  contractRecords(
    build: string,
    query: CaMoneyQuery,
    supplierRef: string | null,
    caFloor: string,
    page: CaMoneyRecordPageRequest
  ): Promise<Result<CaMoneyRecordPage, ApiError>>;
}

const ratio = (part: string, whole: string): number => {
  const w = BigInt(whole);
  if (w === 0n) return 0;
  // Four decimal places, exact integer math (ratios are never money).
  return Number((BigInt(part) * 10000n) / w) / 10000;
};

/**
 * The contract grain's quality verdict from the build's coverage. Money is the data platform's
 * counting rule (the same facts totals sum), so spend is served; time and geo follow the floors
 * the other grains use.
 */
export const caMoneyVerdict = (coverage: CaMoneyCoverage): GrainQualityVerdict => {
  const date = ratio(coverage.dated, coverage.total);
  const geo = ratio(coverage.withGeo, coverage.total);
  const cls = (value: number): 'allow' | 'degraded' | 'abstain' =>
    value >= BASIS_ALLOW_FLOOR
      ? 'allow'
      : value >= COUNT_TIME_DEGRADE_FLOOR
        ? 'degraded'
        : 'abstain';
  return {
    coverage: {
      date,
      value: ratio(coverage.valued, coverage.counted),
      geo,
      cpv: ratio(coverage.withCpv, coverage.total),
    },
    coverage_money: {
      date: ratio(coverage.moneyDatedBani, coverage.moneyBani),
      geo: ratio(coverage.moneyGeoBani, coverage.moneyBani),
    },
    classes: { spend: 'allow', time: cls(date), geo: cls(geo) },
  };
};

/**
 * The contract grain's build id: the money build followed by its floor day (YYYYMMDD), so a
 * floor that moves under one money build (a column grant, a republished floor) is a new build
 * for every cache and pin.
 */
export const caMoneyBuildId = (build: string, floor: string): string =>
  `${build}${floor.replace(/-/gu, '')}`;

/** A build id the analysis pin accepts (at most 19 digits): money builds up to 11 digits. */
export const caMoneyBuildIdFits = (build: string): boolean => /^[1-9][0-9]{0,10}$/u.test(build);

// ── breakdowns (slice b) ─────────────────────────────────────────────────────

/**
 * How a supplier fact is keyed: by its one public supplier (`public`, with the code), under the
 * withheld ref (`withheld`: D6, or a company the build gives no id), as a joint win
 * (`joint`: two or more firms, not attributed), or with no supplier (`none`). Other dimensions
 * are `value` (a key) or `none` (no key).
 */
export type CaMoneyKeyClass = 'value' | 'public' | 'withheld' | 'joint' | 'none';

/**
 * One bucket key's tally, by the totals rule (`exclusionOf` with status awarded), over the
 * scope's facts: the shell computes these in one statement per key.
 */
export interface CaMoneyKeyRow {
  readonly key: string | null;
  readonly keyClass: CaMoneyKeyClass;
  /** Facts counted by recordCount (in a window: the dated ones). */
  readonly rows: bigint;
  /** Of those, the facts totals count (withValueCount). */
  readonly withValue: bigint;
  /** Σ bani of the counted facts. */
  readonly sumBani: bigint;
  /** Undated facts, and the bani of those that would count were they dated. */
  readonly undated: bigint;
  readonly undatedWithValue: bigint;
  readonly undatedBani: bigint;
  /** A supplier scope's joint wins that would otherwise count: their bani. */
  readonly jointBani: bigint;
  readonly jointWithValue: bigint;
  /** `YYYY-MM` of the earliest and latest dated fact; null when none. */
  readonly minMonth: string | null;
  readonly maxMonth: string | null;
}

/** The bucket key of every fact under the withheld ref or a code not public now. */
export const CA_WITHHELD_SUPPLIER_KEY = 'withheld';
/** The bucket key of every joint win (two or more firms, not attributed to any). */
export const CA_JOINT_SUPPLIER_KEY = 'joint';

/** Attached to a supplier-keyed contract breakdown. */
export const CA_MONEY_SUPPLIER_BUCKETS_NOTE =
  'supplier buckets: a firm’s bucket holds the contracts it won alone; key withheld holds every supplier not named (withheld under D6, or not given a public id in the money build), key joint every contract won jointly by two or more firms (not attributed to any of them); both are always returned as their own buckets after the ranked firms, outside topN';

/** Folded tallies: one per served key; null is the unknown bucket. */
interface Folded {
  rows: bigint;
  withValue: bigint;
  sumBani: bigint;
}

/**
 * The breakdown of a scope from its key rows. Supplier keys are folded first: a public code
 * that `isPublic` (today's D6 set) no longer lists, or that is not an organization identifier,
 * joins the withheld bucket before ranking, so no ranking ever rests on a code it may not show.
 * Buckets are ranked by the counted money (or by records when the scope has none, or when asked),
 * ties by key; the rest is `other`, the keyless facts `unknown`. Totals are the sums of the same
 * rows, so buckets and totals reconcile by construction.
 */
export const caMoneyBreakdown = (
  rows: readonly CaMoneyKeyRow[],
  query: CaMoneyQuery,
  topN: number,
  rankBy: 'value' | 'count',
  isPublic: ((code: string) => boolean) | null,
  /** Whether a public code's naming lets it be shown (absent: every public code may be). */
  isShown?: (code: string) => boolean
): {
  readonly buckets: readonly {
    readonly kind: 'top' | 'other' | 'unknown';
    readonly key: string | null;
    readonly recordCount: string;
    readonly withValue: string;
    readonly valueAwardedSum: string | null;
  }[];
  readonly totals: AnalysisStatsRead;
  readonly rankedBy: 'value' | 'count';
} => {
  const keyOf = (row: CaMoneyKeyRow): string | null => {
    switch (row.keyClass) {
      case 'value':
        return row.key;
      case 'public':
        return row.key !== null &&
          row.key.length <= 10 &&
          /^[0-9]+$/u.test(row.key) &&
          (isPublic === null || isPublic(row.key)) &&
          (isShown === undefined || isShown(row.key))
          ? row.key
          : CA_WITHHELD_SUPPLIER_KEY;
      case 'withheld':
        return CA_WITHHELD_SUPPLIER_KEY;
      case 'joint':
        return CA_JOINT_SUPPLIER_KEY;
      case 'none':
        return null;
    }
  };
  const folded = new Map<string | null, Folded>();
  let rowsT = 0n;
  let withValueT = 0n;
  let sumT = 0n;
  let undatedT = 0n;
  let undatedWv = 0n;
  let undatedBani = 0n;
  let jointBani = 0n;
  let jointWv = 0n;
  let min: string | null = null;
  let max: string | null = null;
  for (const row of rows) {
    const key = keyOf(row);
    const f = folded.get(key) ?? { rows: 0n, withValue: 0n, sumBani: 0n };
    f.rows += row.rows;
    f.withValue += row.withValue;
    f.sumBani += row.sumBani;
    folded.set(key, f);
    rowsT += row.rows;
    withValueT += row.withValue;
    sumT += row.sumBani;
    undatedT += row.undated;
    undatedWv += row.undatedWithValue;
    undatedBani += row.undatedBani;
    jointBani += row.jointBani;
    jointWv += row.jointWithValue;
    if (row.minMonth !== null && (min === null || row.minMonth < min)) min = row.minMonth;
    if (row.maxMonth !== null && (max === null || row.maxMonth > max)) max = row.maxMonth;
  }
  // Only keys with a record in scope rank (a key with only undated facts outside a window holds
  // no record of it); by value only when some ranked key holds counted money.
  const keyed = [...folded.entries()].filter(
    (entry): entry is [string, Folded] => entry[0] !== null && entry[1].rows > 0n
  );
  const keyedValued = keyed.some(([, f]) => f.withValue > 0n);
  const rankedBy: 'value' | 'count' = rankBy === 'value' && keyedValued ? 'value' : 'count';
  // The reserved supplier groups (withheld, joint) are always their own top buckets, outside the
  // topN quota (client, 28 Nov): a page never folds them into other or cuts them.
  const reservedKey = (key: string): boolean =>
    key === CA_WITHHELD_SUPPLIER_KEY || key === CA_JOINT_SUPPLIER_KEY;
  const reserved = keyed
    .filter(([key]) => reservedKey(key))
    .sort(([ka], [kb]) => (ka < kb ? -1 : ka > kb ? 1 : 0));
  const firms = keyed.filter(([key]) => !reservedKey(key));
  firms.sort(([ka, a], [kb, b]) => {
    const va = rankedBy === 'value' ? a.sumBani : a.rows;
    const vb = rankedBy === 'value' ? b.sumBani : b.rows;
    if (va !== vb) return va > vb ? -1 : 1;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const top = [...firms.slice(0, topN), ...reserved];
  const rest = firms.slice(topN);
  const other = rest.reduce<Folded>(
    (acc, [, f]) => ({
      rows: acc.rows + f.rows,
      withValue: acc.withValue + f.withValue,
      sumBani: acc.sumBani + f.sumBani,
    }),
    { rows: 0n, withValue: 0n, sumBani: 0n }
  );
  const unknown = folded.get(null) ?? { rows: 0n, withValue: 0n, sumBani: 0n };
  const bucket = (kind: 'top' | 'other' | 'unknown', key: string | null, f: Folded) => ({
    kind,
    key,
    recordCount: f.rows.toString(),
    withValue: f.withValue.toString(),
    valueAwardedSum: baniToLei(f.sumBani),
  });
  const supplierScoped = query.filters.supplierCode !== null;
  return {
    buckets: [
      ...top.map(([key, f]) => bucket('top', key, f)),
      bucket('other', null, other),
      bucket('unknown', null, unknown),
    ],
    totals: {
      rows: rowsT.toString(),
      withValue: withValueT.toString(),
      withEstimated: '0',
      valueAwardedSum: withValueT > 0n ? baniToLei(sumT) : null,
      valueEstimatedSum: null,
      valueCeilingSum: null,
      valueModAdjustedSum: null,
      valueAwardedMatchedSum: null,
      minMonth: min,
      maxMonth: max,
      undatedCount: undatedT.toString(),
      undatedValueRon: undatedWv > 0n ? baniToLei(undatedBani) : null,
      valueWithheldAssociationSum: supplierScoped && jointWv > 0n ? baniToLei(jointBani) : null,
    },
    rankedBy,
  };
};
