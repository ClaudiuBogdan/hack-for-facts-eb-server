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

import { createHash } from 'node:crypto';

import { err, ok, type Result } from 'neverthrow';

import {
  busyRetryLater,
  databaseError,
  disclosureKeyOf,
  invalidInput,
  isWithheldOrganizationIdentifier,
  makeConcurrencyGate,
  serviceUnavailable,
  timeoutError,
  type ApiError,
  type Logger,
  type SupplierDisclosurePort,
} from '@/modules/shared/index.js';

import {
  CA_JOINT_SUPPLIER_KEY,
  CA_MONEY_VALUE_NOTE,
  CA_WITHHELD_SUPPLIER_KEY,
  caMoneyBreakdown,
  caMoneyBuildId,
  caMoneyBuildIdFits,
  caMoneyRecordRow,
  caMoneySeries,
  caMoneySeriesMeasureServed,
  caMoneyStats,
  caMoneyVerdict,
  compileCaMoneyScope,
  type CaMoneyKeyRow,
  type CaMoneyPort,
  type CaMoneyQuery,
  type CaMoneyRecordDetail,
  type CaMoneyRecordDetailsPort,
  type CaMoneyRecordPage,
  type CaMoneyRow,
} from '../../core/ca-money-analysis.js';
import { CA_MONEY_DIMENSIONS } from '../../core/ca-money-scope.js';
import { servedCaFloor } from '../../core/money-totals.js';
import { dataRepublished } from '../../core/republished.js';
import { clearsSupplierCode } from '../../core/supplier-naming.js';

import type { AnalysisScope } from '../../core/analysis-scope.js';
import type { GenerationCapabilities } from '../../core/constants.js';
import type { GrainQualityVerdict } from '../../core/gate-v2.js';
import type {
  ActiveGeneration,
  AnalysisBreakdownRead,
  AnalysisRepo,
  CaSupplierNamesPort,
} from '../../core/ports.js';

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
  /** A page of the records the stats count (PROC-KB0Z): ids, order and figures from the build. */
  recordsFor: AnalysisRepo['recordsFor'];
  /** A supplier scope this source reads nothing for (not public now, or no ref in the build). */
  supplierWithheld(scope: AnalysisScope, gen: ActiveGeneration): Promise<Result<boolean, ApiError>>;
}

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

/**
 * PROC-82X4: national supplier rankings clear every candidate code through the names view at ~0.45
 * ms a code (9,654 codes, 4.4 s, prod 29 Nov), so a ranking's skeleton (which codes rank, their
 * figures, the withheld / joint / other fold) is kept per process, keyed by everything it rests
 * on: the scope, topN and rankBy, the money build and floor (`buildId`), the D6 publication
 * (`disclosureKey`, which every D6 change and every naming refill moves: da_release.data_as_of),
 * and the DA publication the names gate reads (`namesBuildId`). Names and naming kinds are never
 * kept: a registry refresh can change them with no stamp, so every request reads the clearance and
 * name of each code it SHOWS fresh (fenced by code), and recomputes without the skeleton when one
 * no longer clears. Residual (root, 29 Nov): a clearance change with no stamp (none possible today:
 * the view's code_shown is constant true and naming rows move the stamp) would leave a tail code's
 * money in `other` rather than `withheld` until the next stamp; aggregate only, no code shown. If a
 * later view version derives code_shown from the registry, the fold needs the same fresh recheck.
 * Bound: at most SKELETONS_MAX entries (least recently used dropped first), each under a fixed-size
 * key digest with at most TOPN_MAX + 4 buckets (firms, joint, withheld, other, unknown), under 2 MB
 * a pod, each for at most SKELETON_TTL_MS; one computation in flight per key, and at most
 * FULL_READS_MAX full supplier rankings at once per pod (at most FULL_READS_QUEUED wait, each up to
 * FULL_READ_WAIT_MS, then are refused as busy and retryable; an admitted read past
 * FULL_READ_DEADLINE_MS frees its slot and answers a retryable timeout). A ranking that shows no firm is never kept: its warm
 * read would read no clearance, so nothing would notice the names view becoming unreadable.
 */
const SKELETONS_MAX = 64;
const SKELETON_TTL_MS = 30 * 60 * 1000;
const FULL_READS_MAX = 2;
const FULL_READS_QUEUED = 8;
const FULL_READ_WAIT_MS = 5000;
/** A full national ranking over every year takes 7.5-9.4 s on prod (29 Nov): well inside this. */
const FULL_READ_DEADLINE_MS = 30_000;

/**
 * A bounded admission for full supplier rankings (each clears every candidate code): the kernel's
 * FIFO gate (at most `max` running, at most FULL_READS_QUEUED waiting, each for at most `waitMs`,
 * the deadline re-checked at handoff), and an end-to-end deadline per admitted read so a stalled
 * connection cannot hold a slot (or its single-flight joiners) for ever: past it the slot is freed
 * and the request (and its joiners) answer a retryable timeout. The read itself may still finish in
 * the background; its statements keep their own 10 s timeout.
 */
const makeAdmission = (max: number, waitMs: number, deadlineMs: number) => {
  const gate = makeConcurrencyGate({
    maxConcurrent: max,
    maxQueued: FULL_READS_QUEUED,
    queueWaitMs: waitMs,
  });
  return async <T>(work: () => Promise<Result<T, ApiError>>): Promise<Result<T, ApiError>> => {
    const ticket = await gate.acquire();
    if (ticket.isErr())
      return err(busyRetryLater('Supplier rankings are busy; repeat the request.', 5));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const overdue = new Promise<Result<T, ApiError>>((resolve) => {
        timer = setTimeout(() => {
          resolve(err(timeoutError('Contract supplier ranking timed out.')));
        }, deadlineMs);
        timer.unref();
      });
      return await Promise.race([
        work().catch((error: unknown) =>
          err(databaseError('Contract supplier ranking failed', error))
        ),
        overdue,
      ]);
    } finally {
      clearTimeout(timer);
      ticket.value.release();
    }
  };
};

type CaRanked = ReturnType<typeof caMoneyBreakdown>;

interface Skeleton {
  readonly ranked: CaRanked;
  readonly at: number;
}

/** The codes a ranking shows by code (its firm buckets), never a reserved group. */
const shownCodesOf = (ranked: CaRanked): string[] =>
  ranked.buckets.flatMap((b) =>
    b.kind === 'top' &&
    b.key !== null &&
    b.key !== CA_WITHHELD_SUPPLIER_KEY &&
    b.key !== CA_JOINT_SUPPLIER_KEY
      ? [b.key]
      : []
  );

/** A supplier breakdown that cannot read the names gate: abstains, never shows a code unchecked. */
const NAMES_UNAVAILABLE = 'this supplier breakdown could not be read; try again later';

export const makeCaMoneyAnalysisSource = (
  port: CaMoneyPort,
  disclosure?: SupplierDisclosurePort,
  logger?: Logger,
  /** The names view's clearance (code_shown), read under `gen.namesBuildId`. */
  names?: CaSupplierNamesPort,
  /**
   * `records`: the contract-award views' details of build record ids (absent: every records row is
   * listed without details). Test seams: the clock the skeleton TTL reads, and the full-read
   * admission's limits.
   */
  options: {
    readonly records?: CaMoneyRecordDetailsPort;
    readonly now?: () => number;
    readonly fullReadsMax?: number;
    readonly fullReadWaitMs?: number;
    readonly fullReadDeadlineMs?: number;
  } = {}
): CaMoneyAnalysisSource => {
  const now = options.now ?? Date.now;
  const issued = new Map<string, Issued>();
  const skeletons = new Map<string, Skeleton>();
  const admit = makeAdmission(
    options.fullReadsMax ?? FULL_READS_MAX,
    options.fullReadWaitMs ?? FULL_READ_WAIT_MS,
    options.fullReadDeadlineMs ?? FULL_READ_DEADLINE_MS
  );
  /** One full computation in flight per key: its answer, and the skeleton it kept (if any). */
  const computing = new Map<
    string,
    Promise<
      Result<{ readonly read: AnalysisBreakdownRead; readonly skeleton: CaRanked | null }, ApiError>
    >
  >();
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
    let unread = false;
    if (d6 !== undefined) {
      const codes = await d6.publicSupplierCodes();
      // Unread: the answers that concern no supplier are served under this key, never cacheable.
      unread = codes.isErr();
      disclosureKey = codes.isOk() ? disclosureKeyOf(codes.value) : 'unavailable';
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
      ...(unread && { disclosureUnread: true as const }),
      caAwardDayFrom: floor,
      notes: [CA_MONEY_VALUE_NOTE],
    });
  };

  /**
   * One read of a compiled scope under D6 (the totals' rule): a supplier scope reads facts only for
   * a code public now (in the set the envelope's key names) with a public ref in this build;
   * otherwise nothing is read and the answer is `withheld`. Every supplier-scoped answer, read or
   * not, is re-checked against a fresh publication. `read` gets the ref and today's public set.
   * An answer that neither filters by a supplier nor lists one (`listsSuppliers`) reads no list: its
   * key was decided with the generation (PROC-GK3G).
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
    empty: T,
    listsSuppliers = false
  ): Promise<Result<{ readonly value: T; readonly withheld: boolean }, ApiError>> => {
    const source = issued.get(gen.buildId);
    if (source === undefined) return err(dataRepublished('money_build_moved'));
    let isPublic: ((code: string) => boolean) | null = null;
    if (d6 !== undefined && (listsSuppliers || query.filters.supplierCode !== null)) {
      const codes = await d6.publicSupplierCodes();
      if (codes.isErr()) return err(codes.error);
      // Every answer about a supplier is decided under the key its envelope names.
      if (disclosureKeyOf(codes.value) !== (gen.disclosureKey ?? 'off'))
        return err(dataRepublished('supplier_list_moved'));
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
              : await names.clearedCodesOf(gen.namesBuildId, [code]);
          if (cleared.isErr()) return err(cleared.error);
          if (cleared.value?.has(code) !== true) {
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
      if (disclosureKeyOf(fresh.value) !== gen.disclosureKey)
        return err(dataRepublished('supplier_list_moved'));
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
    ranking
  ) => {
    // The core refuses a ranking by counted purchases on contracts.
    const rankBy = ranking === 'value' ? 'value' : 'count';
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
    if (!supplierKeyed || names === undefined || gen.namesBuildId === undefined) {
      const read = await keyRowsOf(gen, query.value, dimension);
      if (read.isErr()) return err(read.error);
      const { rows, isPublic } = read.value;
      return ok(caMoneyBreakdown(rows, query.value, topN, rankBy, isPublic));
    }
    const namesPort = names;
    const namesBuildId = gen.namesBuildId;
    const key = skeletonKeyOf(gen, query.value, topN, rankBy);
    if (key === null)
      return admit(() => rankSuppliers(gen, query.value, topN, rankBy, namesPort, namesBuildId));
    // A kept skeleton, or one another request is computing: shown only after this request's own
    // fresh clearance of the codes it shows.
    const kept = skeletons.get(key);
    const live = kept !== undefined && now() - kept.at < SKELETON_TTL_MS ? kept : undefined;
    if (kept !== undefined && live === undefined) skeletons.delete(key);
    if (live !== undefined) {
      // Least recently used is dropped first: a hit moves its entry to the back.
      skeletons.delete(key);
      skeletons.set(key, live);
    }
    let shared: CaRanked | undefined = live?.ranked;
    if (shared === undefined) {
      const flight = computing.get(key);
      if (flight === undefined) {
        // This request computes it: it cleared every candidate itself, under this request.
        const mine = admit(() =>
          computeSkeleton(key, gen, query.value, topN, rankBy, namesPort, namesBuildId)
        );
        computing.set(key, mine);
        const done = await mine.finally(() => {
          if (computing.get(key) === mine) computing.delete(key);
        });
        return done.map(({ read }) => read);
      }
      const joined = await flight;
      if (joined.isErr()) return err(joined.error);
      // Nothing kept (an abstention, or no firm shown): this request reads in full itself.
      if (joined.value.skeleton === null)
        return admit(() => rankSuppliers(gen, query.value, topN, rankBy, namesPort, namesBuildId));
      shared = joined.value.skeleton;
    }
    return confirmSkeleton(key, shared, gen, query.value, topN, rankBy, namesPort, namesBuildId);
  };

  /** One read of a scope's key rows under D6, with today's public set. */
  const keyRowsOf = async (
    gen: ActiveGeneration,
    query: CaMoneyQuery,
    dimension: Parameters<CaMoneyAnalysisSource['breakdownFor']>[3]
  ): Promise<
    Result<
      {
        readonly rows: readonly CaMoneyKeyRow[];
        readonly isPublic: ((code: string) => boolean) | null;
      },
      ApiError
    >
  > => {
    const read = await guarded<{
      readonly rows: readonly CaMoneyKeyRow[];
      readonly isPublic: ((code: string) => boolean) | null;
    }>(
      gen,
      query,
      async (build, floor, ref, isPublic) =>
        (await port.contractBreakdown(build, query, ref, floor, dimension)).map((rows) => ({
          rows,
          isPublic,
        })),
      { rows: [], isPublic: null },
      dimension === 'supplier'
    );
    return read.map(({ value }) => value);
  };

  /** The fresh D6 check every supplier ranking ends with: the publication it was keyed by. */
  const freshD6 = async (gen: ActiveGeneration): Promise<Result<null, ApiError>> => {
    if (d6 === undefined) return ok(null);
    const fresh = await d6.publicSupplierCodes({ fresh: true });
    if (fresh.isErr()) return err(fresh.error);
    return disclosureKeyOf(fresh.value) === gen.disclosureKey
      ? ok(null)
      : err(dataRepublished('supplier_list_moved'));
  };

  /**
   * A supplier ranking computed in full: every code that could rank is checked against the names
   * gate BEFORE ranking, so a code that may not be shown folds into the withheld bucket and neither
   * the cut nor `other` can reveal it, whatever topN.
   */
  const rankSuppliers = async (
    gen: ActiveGeneration,
    query: CaMoneyQuery,
    topN: number,
    rankBy: 'value' | 'count',
    namesPort: CaSupplierNamesPort,
    namesBuildId: string
  ): Promise<Result<AnalysisBreakdownRead & Pick<CaRanked, 'rankedBy'>, ApiError>> => {
    const read = await keyRowsOf(gen, query, 'supplier');
    if (read.isErr()) return err(read.error);
    const { rows, isPublic } = read.value;
    const candidates = rows.flatMap((row) =>
      row.keyClass === 'public' &&
      row.key !== null &&
      !isWithheldOrganizationIdentifier(row.key) &&
      (isPublic === null || isPublic(row.key))
        ? [row.key]
        : []
    );
    // PROC-82X4 (procurement-prod, 29 Nov): this fold reads the clearance of every candidate; it
    // rests on stamped state only while the view's code_shown is not registry-driven (see above).
    const naming = await namesPort.clearedNamesOf(namesBuildId, candidates);
    if (naming.isErr()) return err(naming.error);
    // The names view not readable: no code can be cleared, so none is shown.
    if (naming.value === null) return ok({ ...EMPTY_BREAKDOWN, abstainCaveat: NAMES_UNAVAILABLE });
    const cleared = naming.value;
    // PROC-DG0B: a code with no view row is not cleared either; it folds into withheld.
    const shown = (code: string): boolean => clearsSupplierCode(cleared.get(code));
    const ranked = caMoneyBreakdown(rows, query, topN, rankBy, isPublic, shown);
    // The ranking rests on today's D6: re-checked against a fresh publication after it.
    const fresh = await freshD6(gen);
    if (fresh.isErr()) return err(fresh.error);
    return ok({ ...ranked, names: cleared });
  };

  /** Computes a skeleton in full and keeps it (only a served ranking, after its fresh D6 check). */
  const computeSkeleton = async (
    key: string,
    gen: ActiveGeneration,
    query: CaMoneyQuery,
    topN: number,
    rankBy: 'value' | 'count',
    namesPort: CaSupplierNamesPort,
    namesBuildId: string
  ): Promise<
    Result<{ readonly read: AnalysisBreakdownRead; readonly skeleton: CaRanked | null }, ApiError>
  > => {
    const full = await rankSuppliers(gen, query, topN, rankBy, namesPort, namesBuildId);
    if (full.isErr()) return err(full.error);
    // An abstention (names view unreadable) is never kept: the next request reads again. Nor is a
    // ranking that shows no firm (its warm read would read no clearance at all).
    if (full.value.abstainCaveat !== undefined || shownCodesOf(full.value).length === 0)
      return ok({ read: full.value, skeleton: null });
    // Kept without names: names are read fresh by every request that shows the skeleton.
    const skeleton: CaRanked = {
      buckets: full.value.buckets,
      totals: full.value.totals,
      rankedBy: full.value.rankedBy,
    };
    skeletons.delete(key);
    skeletons.set(key, { ranked: skeleton, at: now() });
    while (skeletons.size > SKELETONS_MAX) {
      const oldest = skeletons.keys().next().value;
      if (oldest === undefined) break;
      skeletons.delete(oldest);
    }
    return ok({ read: full.value, skeleton });
  };

  /**
   * A kept (or shared) skeleton served to this request: the shown codes' clearance and names read
   * fresh now, fenced by code; any code that no longer clears drops the skeleton and the ranking
   * is recomputed in full for this request, uncached.
   */
  const confirmSkeleton = async (
    key: string,
    skeleton: CaRanked,
    gen: ActiveGeneration,
    query: CaMoneyQuery,
    topN: number,
    rankBy: 'value' | 'count',
    namesPort: CaSupplierNamesPort,
    namesBuildId: string
  ): Promise<Result<AnalysisBreakdownRead, ApiError>> => {
    // The skeleton was decided under the D6 set this request's key names.
    const source = issued.get(gen.buildId);
    if (source === undefined) return err(dataRepublished('money_build_moved'));
    if (d6 !== undefined) {
      const codes = await d6.publicSupplierCodes();
      if (codes.isErr()) return err(codes.error);
      if (disclosureKeyOf(codes.value) !== gen.disclosureKey)
        return err(dataRepublished('supplier_list_moved'));
    }
    const shownCodes = shownCodesOf(skeleton);
    const naming = await namesPort.clearedNamesOf(namesBuildId, shownCodes);
    if (naming.isErr()) return err(naming.error);
    if (naming.value === null) return ok({ ...EMPTY_BREAKDOWN, abstainCaveat: NAMES_UNAVAILABLE });
    const fresh = naming.value;
    if (shownCodes.some((code) => !clearsSupplierCode(fresh.get(code)))) {
      // Only this skeleton is dropped: a newer one another request kept meanwhile stays.
      if (skeletons.get(key)?.ranked === skeleton) skeletons.delete(key);
      return admit(() => rankSuppliers(gen, query, topN, rankBy, namesPort, namesBuildId));
    }
    const after = await freshD6(gen);
    if (after.isErr()) return err(after.error);
    return ok({ ...skeleton, names: fresh });
  };

  /**
   * The skeleton key, or null when a ranking may not be kept: D6 off or unreadable (no stamp to key
   * by), or a supplier-scoped ranking (its scope is re-cleared per request by `guarded`).
   */
  const skeletonKeyOf = (
    gen: ActiveGeneration,
    query: CaMoneyQuery,
    topN: number,
    rankBy: 'value' | 'count'
  ): string | null => {
    const stamp = gen.disclosureKey;
    if (d6 === undefined || stamp === undefined || stamp === 'off' || stamp === 'unavailable')
      return null;
    if (query.filters.supplierCode !== null || gen.namesBuildId === undefined) return null;
    // A fixed-size digest: the scope may carry long text (a procedure label), never kept as is.
    return createHash('sha256')
      .update(JSON.stringify([gen.buildId, stamp, gen.namesBuildId, topN, rankBy, query]))
      .digest('hex');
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

  /**
   * The details of a page's ids. Views that are off, not deployed, not readable or empty give none:
   * every row is then listed from the build alone (`detailsAvailable` false), never a refusal. A
   * failed read (a timeout, a moved names view) is the answer's error, retryable as it says.
   */
  const detailsOf = async (
    ids: readonly string[]
  ): Promise<Result<ReadonlyMap<string, CaMoneyRecordDetail>, ApiError>> => {
    const source = options.records;
    if (source === undefined || ids.length === 0) return ok(new Map());
    const read = await source.detailsOf(ids);
    if (
      read.isErr() &&
      read.error.type === 'ServiceUnavailable' &&
      read.error.reason !== undefined &&
      DETAILS_ABSENT.has(read.error.reason)
    ) {
      logger?.warn(
        { reason: read.error.reason },
        'contract records listed without details: the contract-award views are not served'
      );
      return ok(new Map());
    }
    return read;
  };

  const recordsFor: CaMoneyAnalysisSource['recordsFor'] = async (_route, scope, gen, page) => {
    const query = compileCaMoneyScope(scope);
    if (query.isErr()) return err(query.error);
    // The details are read inside the guarded read, so a supplier scope's fresh D6 check runs after
    // them, last (Sol round 1): a code D6 drops during the request refuses the page.
    const read = await guarded<{
      readonly page: CaMoneyRecordPage;
      readonly details: ReadonlyMap<string, CaMoneyRecordDetail>;
    }>(
      gen,
      query.value,
      async (build, floor, ref) => {
        const facts = await port.contractRecords(build, query.value, ref, floor, page);
        if (facts.isErr()) return err(facts.error);
        const details = await detailsOf(facts.value.facts.map((fact) => fact.recordId));
        if (details.isErr()) return err(details.error);
        return ok({ page: facts.value, details: details.value });
      },
      { page: { total: 0, facts: [] }, details: new Map() },
      true // each record carries its winner
    );
    if (read.isErr()) return err(read.error);
    // The gate found this supplier scope readable; withheld now means D6 or the names view moved
    // during the request: refused as retryable, never a page of zero (Sol round 2).
    if (read.value.withheld) return err(dataRepublished('supplier_scope_moved'));
    const { page: found, details } = read.value.value;
    return ok({
      total: String(found.total),
      rows: found.facts.map((fact) =>
        caMoneyRecordRow(fact, query.value, details.get(fact.recordId))
      ),
    });
  };

  return { generation, statsFor, seriesFor, breakdownFor, recordsFor, supplierWithheld };
};

/** The contract-award views' refusals that mean "no details here", not a failed read. */
const DETAILS_ABSENT: ReadonlySet<string> = new Set([
  'not_enabled',
  'not_deployed',
  'not_readable',
  'no_data',
]);
