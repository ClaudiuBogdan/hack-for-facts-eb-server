/** What every read starts from: one published release, and one dataset in it. */
import { sql, type Transaction } from 'kysely';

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
  readonly id: string;
  /** Only a `full` release has values and explorer series. */
  readonly kind: string;
  readonly publishedAt: string;
}

const RELEASE_ID = /^[0-9a-f]{64}$/u;
const ISO = sql.lit('YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
const publishedAt = sql`to_char(p.published_at at time zone 'UTC', ${ISO}) as "publishedAt"`;

/** A full release moves both pointers; a catalogue release moves only `current_catalogue`. */
const POINTERS = {
  catalogue: sql`eurostat.current_catalogue`,
  full: sql`eurostat.current_release`,
} as const;
export type Pointer = keyof typeof POINTERS;

const currentRelease = async (trx: Trx, pointer: Pointer): Promise<Release | undefined> => {
  const { rows } = await sql<Release>`
    select p.id, p.kind, ${publishedAt}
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
  if (!RELEASE_ID.test(pinned))
    throw new EurostatError(400, 'publication must be a release id from an earlier answer.');
  const { rows } = await sql<Release>`
    select p.id, p.kind, ${publishedAt}
    from eurostat.publication p
    where p.id = ${pinned} and p.published_at is not null`.execute(trx);
  if (rows[0] === undefined)
    throw new EurostatError(404, 'That Eurostat release is not published on this server.');
  return rows[0];
};

/** The served part of `dataset.metadata`; the rest is loader evidence. */
export const servedMetadata = sql`jsonb_build_object(
  'paths', d.metadata -> 'paths',
  'hasRomania', d.metadata -> 'hasRomania',
  'hasUnion', d.metadata -> 'hasUnion',
  'start', d.metadata -> 'start',
  'end', d.metadata -> 'end')`;

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const booleanOrNull = (value: unknown): boolean | null =>
  typeof value === 'boolean' ? value : null;

export const toMetadata = (raw: Readonly<Record<string, unknown>>): DatasetMetadata => {
  const paths = raw['paths'];
  return {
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
}

export type Loaded =
  | { readonly answer: NotLoadedResponse }
  | {
      readonly answer: null;
      readonly dataset: LoadedDataset;
      readonly family: string;
      readonly metadata: DatasetMetadata;
      readonly product: ProductRow;
    };

/** The dataset with its product, or the ready answer when its values are not in the release. */
export const loadDataset = async (trx: Trx, release: Release, input: Input): Promise<Loaded> => {
  if (input.code === undefined || input.code === '')
    throw new EurostatError(400, 'A dataset code is required.');
  const code = input.code.toUpperCase();
  const datasets = await sql<DatasetRow>`
    select d.code, d.title, d.family, d.source_url, d.updated, ${servedMetadata} as metadata
    from eurostat.dataset d
    where d.publication_id = ${release.id} and d.code = ${code} and d.privacy_class = 'public'`.execute(
    trx
  );
  const row = datasets.rows[0];
  if (row === undefined)
    throw new EurostatError(404, 'That code is not in the Eurostat catalogue of this release.');

  const products = await sql<ProductRow>`
    select p.axes, p.periods, p.source_url as file_url, p.digest,
           to_char(p.captured_at at time zone 'UTC', ${ISO}) as captured_at,
           p.series_count, p.numeric_count::text, p.flagged_count::text,
           p.missing_count::text, p.flagged_missing_count::text
    from eurostat.product p
    where p.publication_id = ${release.id} and p.code = ${code} and p.privacy_class = 'public'`.execute(
    trx
  );
  // A catalogue release has no values, whatever rows it may carry.
  const product = release.kind === 'full' ? products.rows[0] : undefined;
  const metadata = toMetadata(row.metadata);
  const common = {
    publication: release.id,
    code: row.code,
    title: row.title,
    sourceUrl: row.source_url,
    updated: row.updated,
  };
  if (product === undefined)
    return {
      answer: {
        ...common,
        available: false,
        reason: 'not_loaded',
        message:
          'This release lists the dataset but does not hold its values. Read them at sourceUrl.',
        metadata,
      },
    };
  return {
    answer: null,
    dataset: {
      ...common,
      available: true,
      provenance: {
        fileUrl: product.file_url,
        digest: product.digest,
        capturedAt: product.captured_at,
        publishedAt: release.publishedAt,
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
