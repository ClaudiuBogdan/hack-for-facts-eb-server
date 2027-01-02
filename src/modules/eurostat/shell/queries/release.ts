/** What every read starts from: one published release, and one dataset in it. */
import { sql, type Transaction } from 'kysely';

import { ISO, readCached, type RefreshHint } from './cache.js';

import type {
  CatalogueOnlyCode,
  DatasetMetadata,
  Input,
  LoadedDataset,
  NotLoadedResponse,
} from '../../core/types.js';
import type { ProdDatabase } from '@/modules/shared/index.js';

export type Trx = Transaction<ProdDatabase>;

/** A refusal with its HTTP status. The message is written for the caller. */
export class EurostatError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Set when a caller must tell this refusal from others of the same status. */
    readonly code: CatalogueOnlyCode | null = null
  ) {
    super(message);
    this.name = 'EurostatError';
  }
}

export interface Release {
  readonly requestRefresh?: (hint: RefreshHint) => void;
  readonly id: string;
  /** Only a `full` release has values and explorer series. */
  readonly kind: string;
  readonly publishedAt: string;
  readonly canReadRomanian: boolean;
}

/** The form of a release id and of a snapshot id. */
const SHA256 = /^[0-9a-f]{64}$/u;
const publishedAt = sql`to_char(p.published_at at time zone 'UTC', ${ISO}) as "publishedAt"`;

// A staged rollout can have the original catalogue without the new table or grant.
const canReadRomanian = sql`coalesce(has_table_privilege(to_regclass('eurostat.dataset_ro'), 'SELECT'), false) as "canReadRomanian"`;

export const translationJoin = (release: Release) =>
  release.canReadRomanian
    ? sql`left join eurostat.dataset_ro ro on ro.publication_id=d.publication_id
           and ro.code=d.code and ro.privacy_class='public'`
    : sql``;

/** A full release moves both pointers; a catalogue release moves only `current_catalogue`. */
const POINTERS = {
  catalogue: sql`eurostat.current_catalogue`,
  full: sql`eurostat.current_release`,
} as const;
export type Pointer = keyof typeof POINTERS;

const currentRelease = async (trx: Trx, pointer: Pointer): Promise<Release | undefined> => {
  const { rows } = await sql<Release>`
    select p.id, p.kind, ${publishedAt}, ${canReadRomanian}
    from ${POINTERS[pointer]} c
    join eurostat.publication p on p.id = c.publication_id
    where c.singleton and p.published_at is not null`.execute(trx);
  return rows[0];
};

/** The id of the latest full release, for a caller to pin. Null when none is published. */
export const fullPublicationOf = async (trx: Trx): Promise<string | null> => {
  const release = await currentRelease(trx, 'full');
  return release?.kind === 'full' ? release.id : null;
};

/**
 * The pinned release, or the one the pointer names. Neither ever becomes another release: a pin
 * that is not published and a pointer that is not set are refused.
 */
export const resolveRelease = async (
  trx: Trx,
  pinned: string | undefined,
  pointer: Pointer
): Promise<Release> => {
  if (pinned === undefined) {
    const current = await currentRelease(trx, pointer);
    if (current !== undefined) return current;
    if (pointer === 'full' && (await currentRelease(trx, 'catalogue')) !== undefined)
      throw new EurostatError(
        404,
        'Only the Eurostat catalogue is published on this server; no release with values is.',
        'CATALOGUE_ONLY'
      );
    throw new EurostatError(
      503,
      pointer === 'full'
        ? 'No Eurostat release is published on this server.'
        : 'No Eurostat catalogue is published on this server.'
    );
  }
  if (!SHA256.test(pinned))
    throw new EurostatError(400, 'publication must be a release id from an earlier answer.');
  const { rows } = await sql<Release>`
    select p.id, p.kind, ${publishedAt}, ${canReadRomanian}
    from eurostat.publication p
    where p.id = ${pinned} and p.published_at is not null`.execute(trx);
  if (rows[0] === undefined)
    throw new EurostatError(404, 'That Eurostat release is not published on this server.');
  return rows[0];
};

/** The served part of `dataset.metadata`; the rest is loader evidence. */
export const servedMetadata = (release: Release, detail = false) => sql`jsonb_build_object(
  'unofficialRo', ${
    release.canReadRomanian
      ? sql`case when ro.code is not null then
    jsonb_build_object('title', ro.title, 'paths', ro.paths, 'digest', ro.digest,
      'description', ${detail ? sql`ro.description` : sql`null::text`}) end`
      : sql`null::jsonb`
  },
  'paths', d.metadata -> 'paths',
  'hasRomania', d.metadata -> 'hasRomania',
  'hasUnion', d.metadata -> 'hasUnion',
  'start', d.metadata -> 'start',
  'end', d.metadata -> 'end')`;

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const booleanOrNull = (value: unknown): boolean | null =>
  typeof value === 'boolean' ? value : null;

const translationOf = (value: unknown): NonNullable<DatasetMetadata['unofficialRo']> | null => {
  if (typeof value !== 'object' || value === null) return null;
  const { title, paths, description, digest } = value as Readonly<Record<string, unknown>>;
  if (
    typeof title !== 'string' ||
    typeof digest !== 'string' ||
    !Array.isArray(paths) ||
    !paths.every((path): path is string => typeof path === 'string')
  )
    return null;
  return { title, paths, description: textOrNull(description), digest };
};

export const toMetadata = (raw: Readonly<Record<string, unknown>>): DatasetMetadata => {
  const paths = raw['paths'];
  return {
    unofficialRo: translationOf(raw['unofficialRo']),
    paths: Array.isArray(paths)
      ? paths.filter((path): path is string => typeof path === 'string')
      : [],
    hasRomania: booleanOrNull(raw['hasRomania']),
    hasUnion: booleanOrNull(raw['hasUnion']),
    start: textOrNull(raw['start']),
    end: textOrNull(raw['end']),
  };
};

interface DatasetRow {
  readonly code: string;
  readonly title: string;
  readonly family: string;
  readonly source_url: string;
  readonly updated: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface ProductRow {
  readonly axes: readonly string[];
  readonly periods: readonly string[];
  readonly file_url: string;
  readonly digest: string;
  readonly captured_at: string;
  readonly series_count: number;
  readonly numeric_count: string;
  readonly flagged_count: string;
  readonly missing_count: string;
  readonly flagged_missing_count: string;
  /**
   * Set only for a cached product: its members and series are then in `cached_product` and
   * `cached_series` under this snapshot, not in `product` and `series`.
   */
  readonly snapshot?: string;
  /**
   * Only for a cached product carried into a newer catalogue: the publication whose
   * `cached_series` rows it shares. Null: its own. Answers and pins never name it.
   */
  readonly series_publication_id?: string | null;
  readonly source_updated?: string;
  readonly verified_at?: string;
}

const productColumns = sql`p.axes, p.periods, p.source_url as file_url, p.digest,
           to_char(p.captured_at at time zone 'UTC', ${ISO}) as captured_at,
           p.series_count, p.numeric_count::text, p.flagged_count::text,
           p.missing_count::text, p.flagged_missing_count::text`;

/** `snapshot` pins one cached version of the dataset. */
export type DatasetInput = Input & { readonly snapshot?: string | undefined };

/** `refresh` is for the loader. Send it only after the read transaction ends. */
export type Loaded = { readonly refresh?: RefreshHint | undefined } & (
  | { readonly answer: NotLoadedResponse }
  | {
      readonly answer: null;
      readonly dataset: LoadedDataset;
      readonly family: string;
      readonly metadata: DatasetMetadata;
      readonly product: ProductRow;
    }
);

/**
 * The dataset with its curated product, else its cached one, or the ready answer when the server
 * has neither. A pinned snapshot that is not there is refused, never replaced.
 */
export const loadDataset = async (
  trx: Trx,
  release: Release,
  input: DatasetInput
): Promise<Loaded> => {
  if (input.code === undefined || input.code === '')
    throw new EurostatError(400, 'A dataset code is required.');
  const { snapshot } = input;
  if (snapshot !== undefined && !SHA256.test(snapshot))
    throw new EurostatError(400, 'snapshot must be a snapshot id from an earlier answer.');
  const code = input.code.toUpperCase();
  const datasets = await sql<DatasetRow>`
    select d.code, d.title, d.family, d.source_url, d.updated, ${servedMetadata(release, true)} as metadata
    from eurostat.dataset d ${translationJoin(release)}
    where d.publication_id = ${release.id} and d.code = ${code} and d.privacy_class = 'public'`.execute(
    trx
  );
  const row = datasets.rows[0];
  if (row === undefined)
    throw new EurostatError(404, 'That code is not in the Eurostat catalogue of this release.');

  const products = await sql<ProductRow>`
    select ${productColumns}
    from eurostat.product p
    where p.publication_id = ${release.id} and p.code = ${code} and p.privacy_class = 'public'`.execute(
    trx
  );
  // A catalogue release has no values, whatever rows it may carry.
  const curated = release.kind === 'full' ? products.rows[0] : undefined;
  // A curated product has no snapshots, so a pin on one finds nothing and is refused.
  const cached =
    curated === undefined || snapshot !== undefined
      ? await readCached<ProductRow>(trx, {
          publication: release.id,
          code,
          snapshot,
          columns: productColumns,
        })
      : undefined;
  if (snapshot !== undefined && cached?.product === undefined)
    throw new EurostatError(404, 'That snapshot of the dataset is not available on this server.');
  const product = cached?.product ?? curated;
  const refresh = cached?.refresh;
  if (refresh !== undefined) release.requestRefresh?.(refresh);
  const metadata = toMetadata(row.metadata);
  const common = {
    publication: release.id,
    code: row.code,
    title: row.title,
    sourceUrl: row.source_url,
    updated: product?.source_updated ?? row.updated,
    ...(cached?.status !== undefined ? { cacheStatus: cached.status } : {}),
  };
  if (product === undefined)
    return {
      refresh,
      answer: {
        ...common,
        available: false,
        reason: 'not_loaded',
        // Nothing is requested before the transaction ends, so this claims no request.
        message:
          cached?.status === 'pending'
            ? 'The values are not loaded yet. Retry this dataset shortly.'
            : cached?.status === 'failed'
              ? 'The last retrieval failed. Try again later.'
              : 'This release lists the dataset but does not hold its values. Read them at sourceUrl.',
        metadata,
      },
    };
  return {
    refresh,
    answer: null,
    dataset: {
      ...common,
      available: true,
      ...(product.snapshot !== undefined
        ? { snapshot: product.snapshot, checkedAt: cached?.checkedAt ?? null }
        : {}),
      provenance: {
        fileUrl: product.file_url,
        digest: product.digest,
        capturedAt: product.captured_at,
        publishedAt: product.verified_at ?? release.publishedAt,
      },
    },
    family: row.family,
    metadata,
    product,
  };
};

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_AFTER = 2_147_483_647;

export const pageOf = (input: Input): { readonly limit: number; readonly after: number } => {
  const { limit = DEFAULT_LIMIT, after = 0 } = input;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT)
    throw new EurostatError(400, `limit must be from 1 to ${String(MAX_LIMIT)}.`);
  if (!Number.isInteger(after) || after < 0 || after > MAX_AFTER)
    throw new EurostatError(400, 'after must be the next value of the previous page.');
  if (after > 0 && input.publication === undefined)
    throw new EurostatError(400, 'A later page needs the publication of the first one.');
  return { limit, after };
};
