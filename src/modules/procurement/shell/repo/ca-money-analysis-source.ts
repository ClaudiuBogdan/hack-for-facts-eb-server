/**
 * The analysis API's contract grain from the ClickHouse money build (PROC-KB0Z slice a,
 * flag PROCUREMENT_CA_ANALYSIS_ENABLED): stats and series over the facts procurementTotals
 * sums, with the same WHERE (`moneyWhere`), floor and D6 rule (`core/ca-money-analysis.ts`).
 *
 * - The generation is the active money build; its build id carries the floor day as well
 *   (`caMoneyBuildId`), so pins and caches move when either does.
 * - D6 is the totals' rule: a supplier scope reads facts only for a code that is public now
 *   (site-wide set, when enforced) and in this build's supplier map; otherwise it matches
 *   nothing. A read for a public supplier is re-checked against a fresh publication after it.
 * - The quality verdict is measured once per build and floor from the build's own coverage.
 * - Breakdowns by the served dimensions (`CA_MONEY_DIMENSIONS`, slice b) rank one row per key,
 *   tallied by the same rule; supplier keys are folded under today's D6 before ranking.
 * - Concentration, records, distinct counts and the other dimensions are not served yet: the
 *   usecases abstain on them for this source (`contractMoneyV3`) before any read.
 */

import { err, ok, type Result } from 'neverthrow';

import {
  disclosureKeyOf,
  invalidInput,
  isWithheldOrganizationIdentifier,
  serviceUnavailable,
  type ApiError,
  type Logger,
  type SupplierDisclosurePort,
} from '@/modules/shared/index.js';

import {
  CA_MONEY_VALUE_NOTE,
  caMoneyBreakdown,
  caMoneyBuildId,
  caMoneyBuildIdFits,
  caMoneySeries,
  caMoneySeriesMeasureServed,
  caMoneyStats,
  caMoneyVerdict,
  compileCaMoneyScope,
  type CaMoneyKeyRow,
  type CaMoneyPort,
  type CaMoneyQuery,
  type CaMoneyRow,
} from '../../core/ca-money-analysis.js';
import { CA_MONEY_DIMENSIONS } from '../../core/ca-money-scope.js';
import { servedCaFloor } from '../../core/money-totals.js';
import { clearsSupplierCode } from '../../core/supplier-naming.js';

import type { AnalysisScope } from '../../core/analysis-scope.js';
import type { GenerationCapabilities } from '../../core/constants.js';
import type { GrainQualityVerdict } from '../../core/gate-v2.js';
import type { ActiveGeneration, AnalysisRepo, CaSupplierNamesPort } from '../../core/ports.js';

export const CA_MONEY_CAPABILITIES: GenerationCapabilities = {
  frameworkRole: true,
  supplierGeography: false,
  contractMoneyV3: true,
};

export interface CaMoneyAnalysisSource {
  /** The contract grain's generation; null when no money build is active. */
  generation(): Promise<Result<ActiveGeneration | null, ApiError>>;
  statsFor: AnalysisRepo['statsFor'];
  seriesFor: AnalysisRepo['seriesFor'];
  breakdownFor: AnalysisRepo['breakdownFor'];
  /** A supplier scope this source reads nothing for (not public now, or no ref in the build). */
  supplierWithheld(scope: AnalysisScope, gen: ActiveGeneration): Promise<Result<boolean, ApiError>>;
}

const REPUBLISHED = (): ApiError =>
  serviceUnavailable(
    'the supplier privacy list or the money build moved during this request; repeat the request'
  );

/** What a build id this source issued stands for. */
interface Issued {
  readonly build: string;
  readonly floor: string;
}

const EMPTY_STATS = caMoneyStats([], {
  filters: {
    procurementKinds: ['contract_award'],
    contractKinds: [],
    from: null,
    to: null,
    buyerCode: null,
    supplierCode: null,
    cpvPrefix: null,
    countyCode: null,
    siruta: null,
    vatBases: null,
    q: null,
  },
  valueKinds: [],
  shapes: [],
  bounded: false,
  procedureType: null,
});
const EMPTY_BREAKDOWN = { buckets: [], totals: EMPTY_STATS, rankedBy: 'count' as const };

/** How long a request waits for a build's first coverage measurement. */
const COVERAGE_WAIT_MS = 3000;

/** Issued build ids kept (a request resolves one; a few cover concurrent cutovers). */
const ISSUED_MAX = 32;

/** A supplier breakdown that cannot read the names gate: abstains, never shows a code unchecked. */
const NAMES_UNAVAILABLE =
  'this supplier breakdown is withheld: the supplier names gate could not be read, so no supplier code is shown';

export const makeCaMoneyAnalysisSource = (
  port: CaMoneyPort,
  disclosure?: SupplierDisclosurePort,
  logger?: Logger,
  /** The names view's clearance (code_shown), read under `gen.namesBuildId`. */
  names?: CaSupplierNamesPort
): CaMoneyAnalysisSource => {
  const issued = new Map<string, Issued>();
  const verdicts = new Map<string, Promise<Result<GrainQualityVerdict, ApiError>>>();
  const d6 = disclosure?.enforced === true ? disclosure : undefined;

  const verdictOf = (
    build: string,
    floor: string
  ): Promise<Result<GrainQualityVerdict, ApiError>> => {
    const key = `${build}:${floor}`;
    const known = verdicts.get(key);
    if (known !== undefined) return known;
    const promise = port.contractCoverage(build, floor).then((coverage) => {
      if (coverage.isErr()) {
        verdicts.delete(key);
        logger?.warn(
          { build, error: coverage.error.message },
          'contract-award quality read failed'
        );
        return err(coverage.error);
      }
      return ok(caMoneyVerdict(coverage.value));
    });
    verdicts.set(key, promise);
    return promise;
  };

  const generation: CaMoneyAnalysisSource['generation'] = async () => {
    const build = await port.activeBuild();
    if (build.isErr()) return err(build.error);
    if (build.value === null) return ok(null);
    const recorded = await port.caFloor(build.value);
    const floor = servedCaFloor(recorded.isOk() ? recorded.value : null);
    let disclosureKey = 'off';
    if (d6 !== undefined) {
      const codes = await d6.publicSupplierCodes();
      if (codes.isErr()) return err(codes.error);
      disclosureKey = disclosureKeyOf(codes.value);
    }
    // A build id the pin cannot hold is not served (money builds are small sequential ids).
    if (!caMoneyBuildIdFits(build.value)) {
      return err(
        serviceUnavailable('the active money build id cannot be served as an analysis build')
      );
    }
    // Coverage is measured once per build and floor; a slow first measurement never holds up the
    // request (nor its other grains): the contract grain abstains this once instead.
    const quality = await Promise.race([
      verdictOf(build.value, floor),
      new Promise<null>((resolve) => {
        setTimeout(() => {
          resolve(null);
        }, COVERAGE_WAIT_MS).unref();
      }),
    ]);
    // Coverage that could not be read (a missing grant, a dropped table, a slow first read)
    // abstains the grain before any read.
    if (quality === null || quality.isErr()) {
      return err(serviceUnavailable('the money build coverage could not be read'));
    }
    const buildId = caMoneyBuildId(build.value, floor);
    issued.delete(buildId);
    issued.set(buildId, { build: build.value, floor });
    while (issued.size > ISSUED_MAX) {
      const oldest = issued.keys().next().value;
      if (oldest === undefined) break;
      issued.delete(oldest);
    }
    return ok({
      buildId,
      publishedAt: null,
      matrixHash: null,
      quality: { contract: quality.value },
      capabilities: CA_MONEY_CAPABILITIES,
      disclosureKey,
      notes: [CA_MONEY_VALUE_NOTE],
    });
  };

  /**
   * One read of a compiled scope under D6 (the totals' rule): a supplier scope reads facts only for
   * a code public now (in the set the envelope's key names) with a public ref in this build;
   * otherwise nothing is read and the answer is `withheld`. Every supplier-scoped answer, read or
   * not, is re-checked against a fresh publication. `read` gets the ref and today's public set.
   */
  const guarded = async <T>(
    gen: ActiveGeneration,
    query: CaMoneyQuery,
    read: (
      build: string,
      floor: string,
      ref: string | null,
      isPublic: ((code: string) => boolean) | null
    ) => Promise<Result<T, ApiError>>,
    empty: T
  ): Promise<Result<{ readonly value: T; readonly withheld: boolean }, ApiError>> => {
    const source = issued.get(gen.buildId);
    if (source === undefined) return err(REPUBLISHED());
    let isPublic: ((code: string) => boolean) | null = null;
    if (d6 !== undefined) {
      const codes = await d6.publicSupplierCodes();
      if (codes.isErr()) return err(codes.error);
      // Every answer of a request is decided under the key its envelope names.
      if (disclosureKeyOf(codes.value) !== (gen.disclosureKey ?? 'off')) return err(REPUBLISHED());
      isPublic = (code) => codes.value.has(code);
    }
    const code = query.filters.supplierCode;
    let ref: string | null = null;
    let withheld = false;
    if (code !== null) {
      if (isPublic !== null && !isPublic(code)) {
        withheld = true;
      } else {
        const found = await port.supplierRef(source.build, code);
        if (found.isErr()) return err(found.error);
        ref = found.value;
        // Not public in this build (a company the build gives no id): nothing is read.
        withheld = ref === null;
        // A code the names view does not clear (code_shown) is not read by code either, as it is
        // never ranked by code: without the view's clearance the scope is withheld (fail closed).
        if (!withheld) {
          const cleared =
            names === undefined || gen.namesBuildId === undefined
              ? ok(null)
              : await names.clearedNamesOf(gen.namesBuildId, [code]);
          if (cleared.isErr()) return err(cleared.error);
          // PROC-DG0B: one predicate everywhere; no view row clears nothing.
          if (!clearsSupplierCode(cleared.value?.get(code))) {
            withheld = true;
            ref = null;
          }
        }
      }
    }
    // A scope whose record kinds intersect to none (a framework agreement under the purchases
    // default) selects nothing: never an empty IN list.
    const value =
      withheld || query.shapes.length === 0
        ? ok(empty)
        : await read(source.build, source.floor, ref, isPublic);
    if (value.isErr()) return err(value.error);
    if (d6 !== undefined && code !== null) {
      const fresh = await d6.publicSupplierCodes({ fresh: true });
      if (fresh.isErr()) return err(fresh.error);
      if (disclosureKeyOf(fresh.value) !== gen.disclosureKey) return err(REPUBLISHED());
    }
    return ok({ value: value.value, withheld });
  };

  const rowsOf = (
    gen: ActiveGeneration,
    query: CaMoneyQuery
  ): Promise<
    Result<{ readonly value: readonly CaMoneyRow[]; readonly withheld: boolean }, ApiError>
  > =>
    guarded<readonly CaMoneyRow[]>(
      gen,
      query,
      (build, floor, ref) => port.contractRows(build, query, ref, floor),
      []
    );

  const statsFor: CaMoneyAnalysisSource['statsFor'] = async (_route, scope, gen) => {
    const query = compileCaMoneyScope(scope);
    if (query.isErr()) return err(query.error);
    const rows = await rowsOf(gen, query.value);
    return rows.map(({ value }) => caMoneyStats(value, query.value));
  };

  const seriesFor: CaMoneyAnalysisSource['seriesFor'] = async (_route, scope, gen, measure) => {
    if (!caMoneySeriesMeasureServed(measure)) {
      return err(
        invalidInput(`series measure '${measure}' is not served for contract awards yet`, 'measure')
      );
    }
    const query = compileCaMoneyScope(scope);
    if (query.isErr()) return err(query.error);
    const rows = await rowsOf(gen, query.value);
    return rows.map(({ value }) => caMoneySeries(value, query.value, measure));
  };

  const breakdownFor: CaMoneyAnalysisSource['breakdownFor'] = async (
    _route,
    scope,
    gen,
    dimension,
    topN,
    rankBy
  ) => {
    if (!CA_MONEY_DIMENSIONS.has(dimension)) {
      return err(
        invalidInput(
          `a breakdown by ${dimension} is not served for contract awards yet`,
          'dimension'
        )
      );
    }
    const query = compileCaMoneyScope(scope);
    if (query.isErr()) return err(query.error);
    const supplierKeyed = dimension === 'supplier';
    // A supplier ranking shows codes: without the names gate it shows none (fail closed).
    if (supplierKeyed && (names === undefined || gen.namesBuildId === undefined)) {
      return ok({ ...EMPTY_BREAKDOWN, abstainCaveat: NAMES_UNAVAILABLE });
    }
    const read = await guarded<{
      readonly rows: readonly CaMoneyKeyRow[];
      readonly isPublic: ((code: string) => boolean) | null;
    }>(
      gen,
      query.value,
      async (build, floor, ref, isPublic) =>
        (await port.contractBreakdown(build, query.value, ref, floor, dimension)).map((rows) => ({
          rows,
          isPublic,
        })),
      { rows: [], isPublic: null }
    );
    if (read.isErr()) return err(read.error);
    const { rows, isPublic } = read.value.value;
    if (!supplierKeyed || names === undefined || gen.namesBuildId === undefined) {
      return ok(caMoneyBreakdown(rows, query.value, topN, rankBy, isPublic));
    }
    // Every code that could rank is checked against the names gate BEFORE ranking: a code that
    // may not be shown is folded into the withheld bucket, so neither the cut nor `other` can
    // reveal it, whatever topN.
    const candidates = rows.flatMap((row) =>
      row.keyClass === 'public' &&
      row.key !== null &&
      !isWithheldOrganizationIdentifier(row.key) &&
      (isPublic === null || isPublic(row.key))
        ? [row.key]
        : []
    );
    const naming = await names.clearedNamesOf(gen.namesBuildId, candidates);
    if (naming.isErr()) return err(naming.error);
    // The names view not readable: no code can be cleared, so none is shown.
    if (naming.value === null) return ok({ ...EMPTY_BREAKDOWN, abstainCaveat: NAMES_UNAVAILABLE });
    const cleared = naming.value;
    // PROC-DG0B: a code with no view row is not cleared either; it folds into withheld.
    const shown = (code: string): boolean => clearsSupplierCode(cleared.get(code));
    const ranked = caMoneyBreakdown(rows, query.value, topN, rankBy, isPublic, shown);
    // The ranking rests on today's D6: re-checked against a fresh publication after it.
    if (d6 !== undefined) {
      const fresh = await d6.publicSupplierCodes({ fresh: true });
      if (fresh.isErr()) return err(fresh.error);
      if (disclosureKeyOf(fresh.value) !== gen.disclosureKey) return err(REPUBLISHED());
    }
    return ok({ ...ranked, names: cleared });
  };

  /**
   * Whether a supplier scope reads nothing here (the code is not public now, or has no public ref
   * in the build): its answers abstain rather than serve zeros.
   */
  const supplierWithheld: CaMoneyAnalysisSource['supplierWithheld'] = async (scope, gen) => {
    if (scope.supplierCui === undefined) return ok(false);
    const query = compileCaMoneyScope(scope);
    if (query.isErr()) return err(query.error);
    const read = await guarded<null>(gen, query.value, () => Promise.resolve(ok(null)), null);
    return read.map(({ withheld }) => withheld);
  };

  return { generation, statsFor, seriesFor, breakdownFor, supplierWithheld };
};
