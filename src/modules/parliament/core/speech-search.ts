import { err, ok, type Result } from 'neverthrow';

import {
  buildNextCursor,
  canonicalizeFilters,
  decodeCursor,
  filterHash,
  invalidInput,
  type CursorPageRequest,
} from '@/modules/shared/index.js';

import { blankSpeechText, speechExcerpt, type SpeechExcerpt } from './speech-excerpt.js';
import {
  normalizeSpeechFilter,
  speechSearchFilterSpec,
  SPEECH_SEARCH_SIZE,
  type SpeechSearchInput,
} from './speech-search-query.js';
import { searchUnavailable, type ParliamentStenogramError } from './types.js';
import { normalizeSpeechQ, type ParliamentStenogramUsecaseDeps } from './usecases.js';

import type { SpeechSearchRow } from './ports.js';

/** `q` length cap of the ranked search; the exact-text searches keep `SPEECH_Q_MAX`. */
export const SPEECH_SEARCH_Q_MAX = 300;

export interface SpeechSearchPage {
  readonly edges: readonly {
    cursor: string;
    node: Pick<SpeechSearchRow, 'segment' | 'session'> & { excerpt: SpeechExcerpt | null };
  }[];
  readonly pageInfo: { hasNextPage: boolean; endCursor: string | null };
  readonly asOf: string;
  readonly stale: boolean | null;
}

/**
 * Ranked speech search. The index only orders keys: every row is read again from the tables, through
 * their privacy rules and the same filters, before the page is cut, so every page but the last is
 * full. The list ends early when one of the 200 may not be shown.
 */
export const searchParliamentSpeeches = async (
  { repo, speechSearch }: ParliamentStenogramUsecaseDeps,
  input: { q: string | undefined; filter: SpeechSearchInput; page: CursorPageRequest }
): Promise<Result<SpeechSearchPage, ParliamentStenogramError>> => {
  const q = normalizeSpeechQ(input.q);
  if (q === undefined || q.length > SPEECH_SEARCH_Q_MAX) {
    return err(invalidInput(`q must have 1 to ${String(SPEECH_SEARCH_Q_MAX)} characters`, 'q'));
  }
  // The index holds no such number, so it could only answer with the other words.
  if (blankSpeechText(q) !== q) return err(invalidInput('q must not hold a 13-digit number', 'q'));
  const normalized = normalizeSpeechFilter(input.filter);
  if (normalized.isErr()) return err(normalized.error);
  const filter = normalized.value;
  const cursor = {
    sort: 'relevance',
    dir: 'desc' as const,
    fhash: filterHash(`${canonicalizeFilters(speechSearchFilterSpec, filter)}:${q}`),
  };
  const { after, first } = input.page;
  let start = 0;
  if (after !== undefined) {
    const decoded = decodeCursor(after, cursor);
    if (decoded.isErr()) return err(decoded.error);
    const position = Number(decoded.value.keys[0]);
    if (
      !Number.isInteger(position) ||
      position < 0 ||
      position >= SPEECH_SEARCH_SIZE ||
      buildNextCursor({ ...cursor, lastKeys: [position] }) !== after
    ) {
      return err(invalidInput('Invalid speech cursor', 'cursor'));
    }
    start = position + 1;
  }
  if (speechSearch === undefined) return err(searchUnavailable('not configured'));
  const ranked = await speechSearch.rank(q, filter);
  if (ranked.isErr()) return err(ranked.error);
  const { hits, asOf, stale } = ranked.value;
  const rows = await repo.readSpeechSearchRows(
    hits.map((h) => h.speechKey),
    filter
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
        segment,
        excerpt: fragment === undefined ? null : speechExcerpt(segment.text, fragment),
      },
    };
  });
  const hasNextPage = start + edges.length < visible.length;
  return ok({
    edges,
    pageInfo: { hasNextPage, endCursor: hasNextPage ? (edges.at(-1)?.cursor ?? null) : null },
    asOf,
    stale,
  });
};
