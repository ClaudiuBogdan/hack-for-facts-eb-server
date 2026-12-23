import { err, ok, type Result } from 'neverthrow';

import {
  buildNextCursor,
  canonicalizeFilters,
  decodeCursor,
  filterHash,
  invalidInput,
  type CursorPage,
  type CursorPageRequest,
  type FilterInput,
} from '@/modules/shared/index.js';

import { blankSpeechText, speechExcerpt, type SpeechExcerpt } from './speech-excerpt.js';
import { normalizeSpeechQ } from './speech-input.js';
import {
  normalizeSittingFilter,
  normalizeSpeechFilter,
  SITTING_SEARCH_SIZE,
  speechSearchFilterSpec,
  SPEECH_SEARCH_SIZE,
  type SittingSearchInput,
  type SpeechSearchInput,
} from './speech-search-query.js';
import { stenogramSessionsFilterSpec } from './stenogram-filters.js';
import { searchUnavailable, type ParliamentStenogramError } from './types.js';

import type {
  ParliamentStenogramUsecaseDeps,
  SpeechSearchRow,
  SpeechSearchTarget,
} from './ports.js';

/** `q` length cap of the ranked search; the exact-text searches keep `SPEECH_Q_MAX`. */
export const SPEECH_SEARCH_Q_MAX = 300;

export interface SpeechSearchPage {
  readonly edges: readonly {
    cursor: string;
    node: {
      session: Session;
      segment: SpeechSearchRow['segment'] & { speechKey: string };
      excerpt: SpeechExcerpt | null;
    };
  }[];
  readonly pageInfo: { hasNextPage: boolean; endCursor: string | null };
  readonly asOf: string;
  readonly stale: boolean | null;
}

type Session = SpeechSearchRow['session'];
type SpeechMatch = Pick<SpeechSearchRow['segment'], 'position' | 'speakerName' | 'mandateKey'> & {
  speechKey: string;
  excerpt: SpeechExcerpt | null;
};

export interface SittingPage extends CursorPage<Session> {
  readonly edges: readonly { node: Session; cursor: string; bestSpeech: SpeechMatch | null }[];
  readonly total: number;
  readonly totalEstimated: boolean;
  readonly asOf: string | null;
  readonly stale: boolean | null;
}

type RankedPage = SpeechSearchPage & { total: number; totalEstimated: boolean };

/** Read every ranked key through the same filters and privacy rules before cutting a page. */
const rankedPage = async (
  { repo, speechSearch }: ParliamentStenogramUsecaseDeps,
  q: string | undefined,
  input: SittingSearchInput,
  { first, after }: CursorPageRequest,
  target: SpeechSearchTarget
): Promise<Result<RankedPage, ParliamentStenogramError>> => {
  if (q === undefined || q.length > SPEECH_SEARCH_Q_MAX) {
    return err(invalidInput(`q must have 1 to ${String(SPEECH_SEARCH_Q_MAX)} characters`, 'q'));
  }
  // The index holds no such number, so it could only answer with the other words.
  if (blankSpeechText(q) !== q) return err(invalidInput('q must not hold a 13-digit number', 'q'));
  const grouped = target === 'sittings';
  const size = grouped ? SITTING_SEARCH_SIZE : SPEECH_SEARCH_SIZE;
  const spec = grouped ? stenogramSessionsFilterSpec : speechSearchFilterSpec;
  const normalized = grouped ? normalizeSittingFilter(input) : normalizeSpeechFilter(input);
  if (normalized.isErr()) return err(normalized.error);
  const filter = normalized.value;
  const cursor = {
    sort: 'relevance',
    dir: 'desc' as const,
    fhash: filterHash(`${canonicalizeFilters(spec, filter)}:${q}`),
  };
  let start = 0;
  if (after !== undefined) {
    const decoded = decodeCursor(after, cursor);
    if (decoded.isErr()) return err(decoded.error);
    const position = Number(decoded.value.keys[0]);
    if (
      !Number.isInteger(position) ||
      position < 0 ||
      position >= size ||
      buildNextCursor({ ...cursor, lastKeys: [position] }) !== after
    ) {
      return err(invalidInput('Invalid speech cursor', 'cursor'));
    }
    start = position + 1;
  }
  if (speechSearch === undefined) return err(searchUnavailable('not configured'));
  const ranked = await speechSearch.rank(q, filter, target);
  if (ranked.isErr()) return err(ranked.error);
  const { hits, asOf, stale } = ranked.value;
  const rows = await repo.readSpeechSearchRows(
    hits.map((h) => h.speechKey),
    filter,
    target
  );
  if (rows.isErr()) return err(rows.error);
  const byKey = new Map(rows.value.map((row) => [row.segment.speechKey, row]));
  const visible = hits.flatMap(({ speechKey, sessionKey, textHash }) => {
    const row = byKey.get(speechKey);
    return row?.session.sessionKey === sessionKey && row.textHash === textHash
      ? [{ speechKey, segment: row.segment, session: row.session }]
      : [];
  });
  const page = visible.slice(start, start + Math.min(Math.max(first, 1), 100));
  const fragments =
    page.length === 0
      ? undefined
      : await speechSearch.fragments(
          q,
          page.map((row) => row.speechKey)
        );
  const edges = page.map(({ speechKey, segment, session }, i) => {
    const fragment = fragments?.get(speechKey);
    return {
      cursor: buildNextCursor({ ...cursor, lastKeys: [start + i] }),
      node: {
        session,
        segment: { ...segment, speechKey },
        excerpt: fragment === undefined ? null : speechExcerpt(segment.text, fragment),
      },
    };
  });
  const hasNextPage = start + edges.length < visible.length;
  return ok({
    edges,
    total: visible.length,
    totalEstimated: hits.length === size,
    pageInfo: { hasNextPage, endCursor: hasNextPage ? (edges.at(-1)?.cursor ?? null) : null },
    asOf,
    stale,
  });
};

export const searchParliamentSpeeches = async (
  deps: ParliamentStenogramUsecaseDeps,
  input: { q: string | undefined; filter: SpeechSearchInput; page: CursorPageRequest }
): Promise<Result<SpeechSearchPage, ParliamentStenogramError>> => {
  const result = await rankedPage(
    deps,
    normalizeSpeechQ(input.q),
    input.filter,
    input.page,
    'speeches'
  );
  return result.map(({ edges, pageInfo, asOf, stale }) => ({ edges, pageInfo, asOf, stale }));
};

export const searchParliamentSittings = async (
  deps: ParliamentStenogramUsecaseDeps,
  q: string,
  filter: FilterInput,
  page: CursorPageRequest
): Promise<Result<SittingPage, ParliamentStenogramError>> => {
  const result = await rankedPage(deps, q, filter as SittingSearchInput, page, 'sittings');
  return result.map(({ edges, pageInfo, asOf, stale, total, totalEstimated }) => ({
    asOf,
    stale,
    total,
    totalEstimated,
    next: pageInfo.endCursor,
    items: edges.map(({ node }) => node.session),
    edges: edges.map(({ cursor, node: { segment, session, excerpt } }) => ({
      node: session,
      cursor,
      bestSpeech: {
        speechKey: segment.speechKey,
        position: segment.position,
        speakerName: segment.speakerName,
        mandateKey: segment.mandateKey,
        excerpt,
      },
    })),
  }));
};
