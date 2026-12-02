/**
 * Procurement — the candidates of the client's child sitemaps (kernel `/api/v1/sitemap`):
 * `procurement-institutions`, the buyers present in the active money build (owner decision of
 * 1 Dec 2026): a buyer with an additive direct acquisition or a contract-award record not dated
 * before the build's floor. The build and its floor are resolved once, as the totals resolve
 * them (`servedCaFloor`), and the list is read from that build only. No active build fails the
 * list (closed); an abandoned build starts no further read.
 *
 * Owner, 2 Dec: both legs count records only through the month the buyer page counts. Its
 * cutoff is derived as the page derives it (`core/page-cutoff`), from the same national monthly
 * series the page reads, through the analysis's own series use case. The cutoff, the last month
 * counted and the buyers left out for records after it are given with the keys, for the build's
 * log line. A cutoff that cannot be read (a series that fails, abstains, answers no block or a
 * malformed point) leaves the list unbounded, as before, with the reason on the build line: the
 * cutoff is a quality rule, and it never takes the index down (root, 2 Dec).
 *
 * The kernel screens and guards these keys: the directory rule, with the public-entities list
 * standing in for a missing row, and the natural-person forms, so a person buyer stays out.
 */

import { err, ok, type Result } from 'neverthrow';

import {
  serviceUnavailable,
  type ApiError,
  type SitemapListSource,
} from '@/modules/shared/index.js';

import { readPresentBuyerCodes } from './clickhouse-money-repo.js';
import { parseAnalysisScope, type AnalysisScope } from '../../core/analysis-scope.js';
import { servedCaFloor } from '../../core/money-totals.js';
import {
  dayAfterMonth,
  monthCounts,
  pageCountedThrough,
  pageCutoffMonth,
  seapCutoffMonth,
} from '../../core/page-cutoff.js';

import type { ClickhouseReader } from './clickhouse-reader.js';
import type { AnalysisSeriesPoint } from '../../core/analysis-usecases.js';
import type { CaMoneyPort } from '../../core/ca-money-analysis.js';

/**
 * The analysis's series read (`analysisSeries`), asked here for national record counts by month,
 * as the page's cutoff read asks.
 */
export type NationalMonths = (input: {
  readonly scope: AnalysisScope;
  readonly bucket: 'month';
  readonly measure: 'recordCount';
}) => Promise<
  Result<
    readonly {
      readonly points: readonly AnalysisSeriesPoint[];
      readonly meta: { readonly answerability: 'served' | 'degraded' | 'abstained' };
    }[],
    ApiError
  >
>;

/** The page's two populations, as its cutoff read asks for them. */
const POPULATIONS = [
  { grain: 'direct_acquisition' },
  { grain: 'contract', recordKind: 'contract_award' },
] as const;

/** Why the page's cutoff could not be read (the build line's `cutoffUnavailable`). */
type CutoffUnavailable =
  'series-failed' | 'series-abstained' | 'series-unanswered' | 'series-malformed';

type CutoffRead =
  | { readonly kind: 'read'; readonly cutoff: string | null; readonly through: string }
  | { readonly kind: 'unavailable'; readonly reason: CutoffUnavailable }
  | { readonly kind: 'abandoned' };

/**
 * The page's cutoff and the last month it counts, from the two national series as the page reads
 * them; `unavailable` when either cannot be read, abstains, answers no block or a malformed
 * point. A cutoff the page itself cannot tell from series that answered is read, not unavailable:
 * the page then counts through December of the last complete year, and so does the list.
 */
const readPageCutoff = async (
  nationalMonths: NationalMonths,
  latest: number,
  isAbandoned: () => boolean
): Promise<CutoffRead> => {
  const span = { from: `${String(latest)}-01`, to: `${String(latest + 1)}-12` };
  const cutoffs: (string | null)[] = [];
  for (const population of POPULATIONS) {
    const scope = parseAnalysisScope({ ...population, ...span });
    if (scope.isErr()) return { kind: 'unavailable', reason: 'series-failed' };
    let series: Awaited<ReturnType<NationalMonths>>;
    try {
      series = await nationalMonths({
        scope: scope.value,
        bucket: 'month',
        measure: 'recordCount',
      });
    } catch {
      series = err(serviceUnavailable('the national monthly series could not be read'));
    }
    if (isAbandoned()) return { kind: 'abandoned' };
    if (series.isErr()) return { kind: 'unavailable', reason: 'series-failed' };
    const block = series.value[0];
    if (block === undefined) return { kind: 'unavailable', reason: 'series-unanswered' };
    if (block.meta.answerability === 'abstained') {
      return { kind: 'unavailable', reason: 'series-abstained' };
    }
    const counts = monthCounts(block.points);
    if (counts.isErr()) return { kind: 'unavailable', reason: 'series-malformed' };
    cutoffs.push(seapCutoffMonth(counts.value, latest));
  }
  const cutoff = pageCutoffMonth(cutoffs[0] ?? null, cutoffs[1] ?? null);
  return { kind: 'read', cutoff, through: pageCountedThrough(cutoff, latest) };
};

export const makeProcurementSitemapSources = (
  money: Pick<CaMoneyPort, 'activeBuild' | 'caFloor'>,
  reader: ClickhouseReader,
  nationalMonths: NationalMonths,
  now: () => number = Date.now
): readonly SitemapListSource[] => [
  {
    type: 'procurement-institutions',
    async listKeys(signal) {
      const abandoned = () => err(serviceUnavailable('the sitemap build was abandoned'));
      // Read anew after each wait: the build can be abandoned while a read is pending.
      const isAbandoned = (): boolean => signal.aborted;
      const build = await money.activeBuild();
      if (build.isErr()) return err(build.error);
      if (build.value === null) return err(serviceUnavailable('no money build is published'));
      if (isAbandoned()) return abandoned();
      const floor = await money.caFloor(build.value);
      if (floor.isErr()) return err(floor.error);
      if (isAbandoned()) return abandoned();
      // The page's last complete year and its cutoff. The cutoff is a quality rule, not a
      // guard: when it cannot be read the list is counted without it (as before 2 Dec) and the
      // build line says why; every privacy guard stays closed in the kernel.
      const latest = new Date(now()).getUTCFullYear() - 1;
      const read = await readPageCutoff(nationalMonths, latest, isAbandoned);
      if (read.kind === 'abandoned') return abandoned();
      const present = await readPresentBuyerCodes(
        reader,
        build.value,
        servedCaFloor(floor.value),
        read.kind === 'read' ? dayAfterMonth(read.through) : null
      );
      if (present.isErr()) return err(present.error);
      return ok({
        keys: present.value.keys,
        facts:
          read.kind === 'read'
            ? {
                pageCutoff: read.cutoff ?? 'none',
                countedThrough: read.through,
                droppedAfterCutoff: present.value.afterCutoff,
              }
            : {
                pageCutoff: 'none',
                countedThrough: null,
                droppedAfterCutoff: present.value.afterCutoff,
                cutoffUnavailable: read.reason,
              },
      });
    },
  },
];
