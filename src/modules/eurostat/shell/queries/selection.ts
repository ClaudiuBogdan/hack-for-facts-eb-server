/**
 * Which stored version of a dataset is read, and which of its series the filters select: the check
 * of the filters, and the SQL condition.
 */
import { sql, type RawBuilder } from 'kysely';

import { EurostatError, type ProductRow, type Release, type Trx } from './release.js';

import type { Input } from '../../core/types.js';

export type Filters = Readonly<Record<string, string>>;

/**
 * One loaded version. Without `product.snapshot` it is the release's own, in `product` and
 * `series`; with it, a cached one, in `cached_product` and `cached_series`.
 */
export interface Target {
  readonly release: Release;
  readonly code: string;
  readonly product: ProductRow;
}

/** A condition on the series row `s`. */
export type Selection = RawBuilder<unknown>;

/**
 * The version to read, checked against the one the caller asked for. A snapshot is the digest of
 * its file, so another digest is another version and is refused, never served in its place.
 */
export const targetOf = (
  release: Release,
  code: string,
  product: ProductRow,
  input: Pick<Input, 'snapshot' | 'after'>
): Target => {
  if (input.snapshot !== undefined && input.snapshot !== product.digest)
    throw new EurostatError(404, 'That snapshot of the dataset is not on this server.');
  // The current snapshot can change between two pages; one list must come from one of them.
  if (product.snapshot !== undefined && input.snapshot === undefined && (input.after ?? 0) > 0)
    throw new EurostatError(400, 'A later page needs the snapshot returned with the first one.');
  return { release, code, product };
};

/** The part of an answer that names a cached version, for the caller to send back. */
export const snapshotOf = ({ product }: Target): { readonly snapshot?: string } =>
  product.snapshot === undefined ? {} : { snapshot: product.snapshot };

/** The table of the version's product row, as `p`. */
export const productTable = ({ product }: Target) =>
  product.snapshot === undefined ? sql`eurostat.product p` : sql`eurostat.cached_product p`;

/** The table of the version's series, as `s`. */
export const seriesTable = ({ product }: Target) =>
  product.snapshot === undefined ? sql`eurostat.series s` : sql`eurostat.cached_series s`;

/** The condition that `p` is the version's product row. */
export const isProduct = ({ release, code, product }: Target) =>
  product.snapshot === undefined
    ? sql`p.publication_id = ${release.id} and p.code = ${code}`
    : sql`p.publication_id = ${release.id} and p.code = ${code} and p.snapshot = ${product.snapshot}`;

export const NO_SERIES =
  'Every filter is valid, but the source has no series with this combination.';

/** Up to this many possible series are looked up one by one in the unique index. */
const MAX_POINTS = 1_000;

/** A carried version has its product row in this release and its series in an earlier one. */
const ofDataset = ({ release, code, product }: Target): Selection =>
  product.snapshot === undefined
    ? sql`s.publication_id = ${release.id} and s.code = ${code}`
    : sql`s.publication_id = ${product.series_publication_id ?? release.id} and s.code = ${code} and s.snapshot = ${product.snapshot}`;

/** The series with exactly these dimensions. Each point must have a member for every axis. */
export const atPoints = (target: Target, points: readonly Filters[]): Selection =>
  sql`${ofDataset(target)}
      and s.dimensions = any(${points.map((point) => JSON.stringify(point))}::jsonb[])`;

interface AxisRow {
  readonly axis: string;
  /** False when the axis is pinned to a member it does not have. */
  readonly known: boolean;
  /** The members of an axis without a pin. Null when pinned, or when there are too many. */
  readonly codes: readonly string[] | null;
}

/** Every combination the open axes allow, or null when there are more than `MAX_POINTS`. */
const pointsOf = (axes: readonly AxisRow[], pins: Filters): readonly Filters[] | null => {
  let points: readonly Filters[] = [pins];
  for (const { axis, codes } of axes) {
    if (Object.hasOwn(pins, axis)) continue;
    if (codes === null || points.length * codes.length > MAX_POINTS) return null;
    points = points.flatMap((point) => codes.map((code) => ({ ...point, [axis]: code })));
  }
  return points;
};

/**
 * Refuses an axis or a member the dataset does not have; an empty answer would read as no data.
 *
 * With few open axes the possible series are few, and each is one probe of the unique index. The
 * general `@>` condition can make PostgreSQL walk the whole dataset in page order to find them.
 */
export const selectSeries = async (trx: Trx, target: Target, pins: Filters): Promise<Selection> => {
  const { axes } = target.product;
  const pinned = Object.keys(pins);
  if (pinned.length === 0) return ofDataset(target);
  if (pinned.some((axis) => !axes.includes(axis)))
    throw new EurostatError(400, `filters can only use these axes: ${axes.join(', ')}.`);
  const json = JSON.stringify(pins);
  const { rows } = await sql<AxisRow>`
    select a.axis,
           (f.member is null or coalesce(m.codes @> to_jsonb(f.member), false)) as known,
           case when f.member is null and jsonb_array_length(m.codes) <= ${MAX_POINTS}::int
             then m.codes end as codes
    from ${productTable(target)}
    cross join lateral unnest(p.axes) with ordinality as a(axis, position)
    cross join lateral (select p.members -> a.axis as codes offset 0) as m
    left join jsonb_each_text(${json}::jsonb) as f(axis, member) on f.axis = a.axis
    where ${isProduct(target)}
    order by a.position`.execute(trx);
  const unknown = rows.filter((row) => !row.known).map((row) => row.axis);
  if (unknown.length > 0)
    throw new EurostatError(
      400,
      `The dataset does not have the given member of: ${unknown.join(', ')}. List the members of the axis first.`
    );
  const points = pointsOf(rows, pins);
  return points === null
    ? sql`${ofDataset(target)} and s.dimensions @> ${json}::jsonb`
    : atPoints(target, points);
};

/**
 * Names one sealed answer: the release, the loaded version and everything that shaped the answer.
 * A `Target` exists only for loaded values, so a dataset that is not ready has no key to keep.
 */
export const memoKey = (
  kind: string,
  target: Target,
  pins: Filters,
  rest: readonly (string | number | undefined)[]
): string =>
  JSON.stringify([
    kind,
    target.release.id,
    target.code,
    target.product.digest,
    target.product.snapshot ?? null,
    Object.entries(pins).sort(([left], [right]) => (left < right ? -1 : 1)),
    ...rest.map((part) => part ?? null),
  ]);
