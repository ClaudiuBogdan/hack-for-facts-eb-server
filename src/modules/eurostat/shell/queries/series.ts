/** Series pages, and the comparison of two geographies. */
import { sql } from 'kysely';

import {
  EurostatError,
  loadDataset,
  pageOf,
  type ProductRow,
  type Release,
  type Trx,
} from './release.js';
import { cautionsFor, comparePoints, incomparable } from '../../core/comparison.js';
import { periodSpans, toObservations } from '../../core/observations.js';

import type { Input, Observation, Responses, SeriesItem } from '../../core/types.js';

/** Bounds what a page reads from the database; `MAX_BYTES` bounds what it returns. */
const MAX_CELLS = 10_000;
/** Below the 256 KiB of an MCP answer, with room for the fields around the list. */
const MAX_BYTES = 240 * 1024;
const TOO_WIDE = 'One series is too long for an answer. Pass one period.';

type Filters = Readonly<Record<string, string>>;

interface Target {
  readonly release: Release;
  readonly code: string;
  readonly product: ProductRow;
}

interface SeriesRow {
  readonly ordinal: number;
  readonly dimensions: Filters;
  readonly width: number;
  readonly cells: readonly (string | null)[];
}

/** The leading items that fit the byte budget. */
const fitting = <T>(items: readonly T[]): readonly T[] => {
  let bytes = 0;
  const end = items.findIndex((item) => {
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    return bytes > MAX_BYTES;
  });
  return end === -1 ? items : items.slice(0, end);
};

/** Refuses an axis or a member the dataset does not have; an empty answer would read as no data. */
const checkPins = async (trx: Trx, target: Target, pins: Filters): Promise<void> => {
  const { axes } = target.product;
  const pinned = Object.keys(pins);
  if (pinned.length === 0) return;
  if (pinned.some((axis) => !axes.includes(axis)))
    throw new EurostatError(400, `filters can only use these axes: ${axes.join(', ')}.`);
  const { rows } = await sql<{ axis: string }>`
    select f.axis
    from eurostat.product p
    cross join lateral jsonb_each_text(${JSON.stringify(pins)}::jsonb) as f(axis, member)
    where p.publication_id = ${target.release.id} and p.code = ${target.code}
      and not coalesce((p.members -> f.axis) @> to_jsonb(f.member), false)
    order by f.axis`.execute(trx);
  if (rows.length > 0)
    throw new EurostatError(
      400,
      `The dataset does not have the given member of: ${rows.map((row) => row.axis).join(', ')}. List the members of the axis first.`
    );
};

interface Window {
  readonly periods: readonly string[];
  /** The 1-based position of the one asked period, or null for all of them. */
  readonly position: number | null;
}

const windowOf = (product: ProductRow, period: string | undefined): Window => {
  if (period === undefined) return { periods: product.periods, position: null };
  const index = product.periods.indexOf(period);
  if (index === -1) {
    const spans = periodSpans(product.periods).map(({ first, last }) => `${first} to ${last}`);
    throw new EurostatError(
      400,
      `The dataset does not have that period. It has ${spans.join(', ')}.`
    );
  }
  return { periods: [period], position: index + 1 };
};

const readSeries = async (
  trx: Trx,
  target: Target,
  pins: Filters,
  window: Window,
  page: { readonly after: number; readonly rows: number }
): Promise<readonly SeriesRow[]> => {
  const json = JSON.stringify(pins);
  const pinned = Object.keys(pins).length;
  // All axes pinned is one series: the unique index finds it.
  const matches =
    pinned === 0
      ? sql`true`
      : pinned === target.product.axes.length
        ? sql`s.dimensions = ${json}::jsonb`
        : sql`s.dimensions @> ${json}::jsonb`;
  const cells =
    window.position === null ? sql`s.cells` : sql`array[s.cells[${window.position}::int]]`;
  const { rows } = await sql<SeriesRow>`
    select s.ordinal, s.dimensions, cardinality(s.cells) as width, ${cells} as cells
    from eurostat.series s
    where s.publication_id = ${target.release.id} and s.code = ${target.code}
      and s.ordinal > ${page.after} and ${matches}
    order by s.ordinal
    limit ${page.rows}`.execute(trx);
  return rows;
};

const observationsOf = (target: Target, window: Window, row: SeriesRow): readonly Observation[] => {
  if (row.width !== target.product.periods.length)
    throw new EurostatError(500, 'A stored series does not have one cell per period.');
  const read = toObservations(window.periods, row.cells, row.dimensions['freq']);
  if (read.isErr()) throw new EurostatError(500, read.error);
  return read.value;
};

export const series = async (
  trx: Trx,
  release: Release,
  input: Input
): Promise<Responses['series']> => {
  const { limit, after } = pageOf(input);
  const loaded = await loadDataset(trx, release, input);
  if (loaded.answer !== null) return loaded.answer;
  const { dataset, product } = loaded;
  const target: Target = { release, code: dataset.code, product };
  const filters = input.filters ?? {};
  const window = windowOf(product, input.period);
  await checkPins(trx, target, filters);

  const size = Math.min(limit, Math.max(1, Math.floor(MAX_CELLS / window.periods.length)));
  const rows = await readSeries(trx, target, filters, window, { after, rows: size + 1 });
  const items = fitting(
    rows.slice(0, size).map((row): SeriesItem => ({
      ordinal: row.ordinal,
      dimensions: row.dimensions,
      observations: observationsOf(target, window, row),
    }))
  );
  if (items.length === 0 && rows.length > 0) throw new EurostatError(413, TOO_WIDE);
  return {
    ...dataset,
    filters,
    items,
    next: items.length < rows.length ? (items.at(-1)?.ordinal ?? null) : null,
    note:
      rows.length === 0 && after === 0
        ? 'Every filter is valid, but the source has no series with this combination.'
        : null,
  };
};

export const compare = async (
  trx: Trx,
  release: Release,
  input: Input
): Promise<Responses['compare']> => {
  const loaded = await loadDataset(trx, release, input);
  if (loaded.answer !== null) return loaded.answer;
  const { dataset, product } = loaded;
  const target: Target = { release, code: dataset.code, product };
  const filters = input.filters ?? {};
  const { peer } = input;

  if (!product.axes.includes('geo'))
    throw new EurostatError(422, 'The dataset has no geo axis, so geographies cannot be compared.');
  const open = product.axes.filter((axis) => filters[axis] === undefined);
  const base = filters['geo'];
  if (open.length > 0 || base === undefined)
    throw new EurostatError(400, `filters must pin every axis. Not pinned: ${open.join(', ')}.`);
  if (peer === undefined || peer === base)
    throw new EurostatError(400, 'peer must be a geo member other than the one in filters.');
  const refusal = incomparable(filters);
  if (refusal !== null) throw new EurostatError(422, refusal);
  const window = windowOf(product, input.period);
  await checkPins(trx, target, filters);
  await checkPins(trx, target, { geo: peer });

  const one = { after: 0, rows: 1 };
  const [baseRow] = await readSeries(trx, target, filters, window, one);
  const [peerRow] = await readSeries(trx, target, { ...filters, geo: peer }, window, one);
  const absent = [
    ...(baseRow === undefined ? [base] : []),
    ...(peerRow === undefined ? [peer] : []),
  ];
  const observations =
    baseRow === undefined || peerRow === undefined
      ? []
      : comparePoints(
          observationsOf(target, window, baseRow),
          observationsOf(target, window, peerRow)
        );
  if (fitting(observations).length < observations.length) throw new EurostatError(413, TOO_WIDE);
  return {
    ...dataset,
    filters,
    base,
    peer,
    absent,
    observations,
    latestCommon: observations.filter((point) => point.difference !== null).at(-1)?.period ?? null,
    cautions: cautionsFor(filters, peer, observations),
    note:
      absent.length > 0
        ? `The source has no such series for ${absent.join(' and ')}, so nothing was compared.`
        : null,
  };
};
