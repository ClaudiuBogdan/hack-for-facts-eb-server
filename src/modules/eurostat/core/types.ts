/**
 * Eurostat reads: requests and answers. Every answer names the one published release it was read
 * from. A `full` release has a catalogue, values and explorer series; a `catalogue` release has
 * only the catalogue. These states stay apart:
 *
 * - nothing published: an error (503);
 * - a catalogue but no explorer series: an error (404) with the code `CATALOGUE_ONLY`;
 * - a code outside the catalogue: an error (404);
 * - a catalogued dataset whose values are not in the release: `available: false`, no items;
 * - an axis, member or period the dataset does not have, or a range without any of its periods: an
 *   error (400);
 * - valid members with no series together: `available: true`, no items, and a `note`;
 * - a series whose source cell is `:`: an observation with `status: 'missing'` and its flag.
 */
export type Operation = 'search' | 'describe' | 'members' | 'series' | 'compare' | 'explorer';

/** The explorer was asked of a catalogue without values. The catalogue reads still answer. */
export type CatalogueOnlyCode = 'CATALOGUE_ONLY';

export interface Input {
  readonly q?: string | undefined;
  readonly searchVersion?: string | undefined;
  readonly code?: string | undefined;
  /** A published release id. Absent: the latest catalogue; for the explorer, the latest full one. */
  readonly publication?: string | undefined;
  /**
   * The `snapshot` of an earlier answer about the same dataset and publication: exactly that
   * version, never a newer one. Every read of one dataset takes it; search and the explorer do not.
   */
  readonly snapshot?: string | undefined;
  readonly axis?: string | undefined;
  readonly peer?: string | undefined;
  readonly filters?: Readonly<Record<string, string>> | undefined;
  readonly limit?: number | undefined;
  /** The previous page's `next`: an ordinal for series, an offset for the other lists. */
  readonly after?: number | undefined;
  /** One source period, spelled as the source does: `2024`, `2024-Q1`, `2024-01`, `LTAA`. */
  readonly period?: string | undefined;
  /**
   * Series only, and not with `period`: the periods that lie wholly between the first day of
   * `fromPeriod` and the last day of `toPeriod`, of every frequency. Either side can be left open.
   */
  readonly fromPeriod?: string | undefined;
  readonly toPeriod?: string | undefined;
}

export interface DatasetMetadata {
  /** Transparenta.eu's unofficial translation. The source fields stay in English. */
  readonly unofficialRo?: {
    readonly title: string;
    readonly paths: readonly string[];
    readonly description: string | null;
    readonly digest: string;
  } | null;
  readonly paths: readonly string[];
  /** Null means not known, never no. */
  readonly hasRomania: boolean | null;
  readonly hasUnion: boolean | null;
  readonly start: string | null;
  readonly end: string | null;
}

export interface DatasetHit {
  readonly code: string;
  readonly title: string;
  /** The official Eurostat page. */
  readonly sourceUrl: string;
  readonly updated: string;
  /** Whether this release has the values. Another release may differ. */
  readonly available: boolean;
  readonly metadata: DatasetMetadata;
}

export interface SearchResponse {
  readonly searchVersion: string;
  /** The release every item, and its `available`, was read from. */
  readonly publication: string;
  /**
   * The latest full release, whichever release was searched: a pin to send, not a source of these
   * items. Null when none is published.
   */
  readonly fullPublication: string | null;
  /**
   * Every public dataset of `publication`. Only on the first page of a search without text; null
   * elsewhere means not counted, never zero.
   */
  readonly total: number | null;
  readonly items: readonly DatasetHit[];
  readonly next: number | null;
}

export type CacheStatus = 'pending' | 'held' | 'failed' | 'fresh' | 'stale' | 'pinned';

/** The inbox confirmed new or active work, declined this attempt, or gave no reliable answer. */
export type Admission = 'accepted' | 'declined' | 'unknown';

/** The release has the catalogue entry but not the values. It does not mean Eurostat has none. */
export interface NotLoadedResponse {
  /** Present only when this cold read requested work. */
  readonly admission?: Admission;
  readonly cacheStatus?: CacheStatus;
  readonly publication: string;
  readonly code: string;
  readonly available: false;
  readonly reason: 'not_loaded';
  readonly message: string;
  readonly title: string;
  readonly sourceUrl: string;
  readonly updated: string;
  readonly metadata: DatasetMetadata;
}

/** Where the served values come from. */
export interface Provenance {
  /** The bulk file that was loaded. */
  readonly fileUrl: string;
  /** SHA-256 of that file. */
  readonly digest: string;
  readonly capturedAt: string;
  readonly publishedAt: string;
}

export interface LoadedDataset {
  readonly cacheStatus?: CacheStatus;
  readonly checkedAt?: string | null;
  readonly publication: string;
  /**
   * Only when the values come from a version cached apart from the release. The publication does not
   * fix that version, and a newer one can replace it: send it back to keep reading the same one.
   */
  readonly snapshot?: string;
  readonly code: string;
  readonly available: true;
  readonly title: string;
  readonly sourceUrl: string;
  readonly updated: string;
  readonly provenance: Provenance;
}

/**
 * `frequency` is an SDMX letter, read from how a period is spelled, or `LTAA` for the source's
 * long-term annual average, which has no dates.
 */
export interface PeriodSpan {
  readonly frequency: string;
  readonly count: number;
  readonly first: string;
  readonly last: string;
}

export interface DescribeLoaded extends LoadedDataset {
  readonly family: string;
  readonly metadata: DatasetMetadata;
  /** In source order. `sample` holds the first members only. */
  readonly axes: readonly {
    readonly axis: string;
    readonly count: number;
    readonly sample: readonly string[];
  }[];
  readonly periods: readonly PeriodSpan[];
  /** Cell counts are strings: they are 64-bit. `missing` includes `flaggedMissing`. */
  readonly counts: {
    readonly series: number;
    readonly numeric: string;
    readonly flagged: string;
    readonly missing: string;
    readonly flaggedMissing: string;
  };
}

/** When the release's catalogue file listing this dataset was captured. Null means not recorded. */
export interface CatalogueCapture {
  readonly catalogueCapturedAt?: string | null;
}

export interface MembersLoaded extends LoadedDataset {
  readonly axis: string;
  readonly total: number;
  readonly items: readonly { readonly code: string }[];
  readonly next: number | null;
  /**
   * Only when filters were sent. `total` and `items` then count only members of series that match
   * them or, for `time`, periods where such a series has a value or a flag.
   */
  readonly filters?: Readonly<Record<string, string>>;
  /** Only when filters were sent: why the list is empty, or null. */
  readonly note?: string | null;
}

export interface Measurement {
  /** The decimal exactly as the source wrote it. Null when the source has no value, never zero. */
  readonly value: string | null;
  /** Source flags; empty when there are none. A missing value can have one. */
  readonly flag: string;
  readonly status: 'numeric' | 'missing';
}

export interface Observation extends Measurement {
  readonly period: string;
}

export interface SeriesItem {
  readonly ordinal: number;
  readonly dimensions: Readonly<Record<string, string>>;
  readonly observations: readonly Observation[];
}

/** What a range of periods covers in this dataset. */
export interface SeriesRange {
  readonly fromPeriod: string | null;
  readonly toPeriod: string | null;
  /** The dataset's periods inside the range. A frequency that is not here has none. */
  readonly periods: readonly PeriodSpan[];
  /** Periods without dates, such as `LTAA`. No range has them: ask for each with `period`. */
  readonly undated: readonly string[];
}

export interface SeriesLoaded extends LoadedDataset {
  readonly filters: Readonly<Record<string, string>>;
  /** Only when `fromPeriod` or `toPeriod` was sent. */
  readonly range?: SeriesRange;
  readonly items: readonly SeriesItem[];
  /** The `after` of the next page. Set whenever anything was left out. */
  readonly next: number | null;
  readonly note: string | null;
}

export interface ComparePoint {
  readonly period: string;
  readonly base: Measurement;
  readonly peer: Measurement;
  /** Base minus peer, exact. Null unless both have a value. */
  readonly difference: string | null;
}

export interface CompareLoaded extends LoadedDataset {
  /** The base series: one member for every axis. */
  readonly filters: Readonly<Record<string, string>>;
  readonly base: string;
  readonly peer: string;
  /** The geographies that have no such series; then there are no observations. */
  readonly absent: readonly string[];
  readonly observations: readonly ComparePoint[];
  /** The latest returned period with dates where both have a value. */
  readonly latestCommon: string | null;
  readonly cautions: readonly string[];
  readonly note: string | null;
}

/** The client's prepared chart series (`src/features/eurostat/model.ts`). */
export interface ExplorerSeries {
  readonly id: string;
  readonly code: string;
  readonly updated: string;
  readonly retrieved: string;
  readonly url: string;
  readonly observations: readonly {
    readonly geo: string;
    readonly year: number;
    readonly value: number | null;
    readonly flag: string;
  }[];
}

export interface ExplorerResponse {
  readonly publication: string;
  readonly series: readonly ExplorerSeries[];
}

export interface Responses {
  readonly search: SearchResponse;
  readonly describe: (DescribeLoaded | NotLoadedResponse) & CatalogueCapture;
  readonly members: MembersLoaded | NotLoadedResponse;
  readonly series: SeriesLoaded | NotLoadedResponse;
  readonly compare: CompareLoaded | NotLoadedResponse;
  readonly explorer: ExplorerResponse;
}
