import { err, ok, type Result } from 'neverthrow';

import { invalidInput, type ApiError, type CollectionFilterSpec } from '@/modules/shared/index.js';

import {
  SPEECH_SEARCH_MANDATE_KEY_MAX,
  SPEECHES_MANDATE_KEYS_MAX,
  utcEpochDay,
} from './speech-input.js';
import { STENOGRAM_AVAILABILITIES, STENOGRAM_SOURCE_SYSTEMS, VOTE_CHAMBERS_OK } from './types.js';

import type { SpeechSearchFilter } from './ports.js';

export const SITTING_SEARCH_SIZE = 100;
export const SPEECH_SEARCH_SIZE = 200;
export const MARK_START = '\uE000';
export const MARK_END = '\uE001';

export const speechSearchFilterSpec: CollectionFilterSpec = {
  collection: 'parliamentSpeechSearch',
  fields: [
    {
      name: 'chamber',
      type: 'enum',
      ops: ['eq', 'in'],
      array: true,
      enumValues: VOTE_CHAMBERS_OK,
      column: { alias: 'ss', column: 'chamber' },
      description: 'Assembly of the sitting: camera_deputatilor | senat | comun (a joint sitting).',
    },
    {
      name: 'sessionDate',
      type: 'date',
      ops: ['gte', 'lte', 'between'],
      column: { alias: 'ss', column: 'session_date' },
      description: 'Sitting-date range (valid YYYY-MM-DD only), bounds included.',
    },
    {
      name: 'year',
      type: 'int',
      ops: ['eq', 'in'],
      array: true,
      virtual: true,
      column: { alias: 'ss', column: 'session_date' },
      description: 'Calendar year(s) of the sitting.',
    },
    {
      name: 'mandateKey',
      type: 'string',
      ops: ['eq', 'in'],
      array: true,
      column: { alias: 'sg', column: 'mandate_key' },
      description:
        'Speeches by these mandates only, at most 20. Speakers without a roster identity never match.',
    },
  ],
  sort: { default: 'relevance', allowed: ['relevance'] },
};

interface Selection<T> {
  eq?: T;
  in?: readonly T[];
}
export interface SpeechSearchInput {
  chamber?: Selection<string>;
  sessionDate?: { gte?: string; lte?: string; between?: { from?: string; to?: string } };
  year?: Selection<number>;
  mandateKey?: Selection<string>;
}

// Use the same intersection for the engine, cursor and SQL, including an explicit empty list.
const selected = <T>(field?: Selection<T>): T[] | undefined => {
  const eq = field?.eq;
  const list = field?.in;
  if (eq != null) return list == null || list.includes(eq) ? [eq] : [];
  return list == null ? undefined : [...new Set(list)];
};

export const normalizeSpeechFilter = (
  input: SpeechSearchInput
): Result<SpeechSearchFilter, ApiError> => {
  const chambers = selected(input.chamber);
  const years = selected(input.year);
  const mandates = selected(input.mandateKey);
  if (chambers?.some((c) => !VOTE_CHAMBERS_OK.some((v) => v === c)) === true) {
    return err(invalidInput('Invalid chamber', 'chamber'));
  }
  if (years?.some((y) => !Number.isInteger(y) || y < 1990 || y > 2100) === true) {
    return err(invalidInput('year must be between 1990 and 2100', 'year'));
  }
  const keys = new Set(input.mandateKey?.in);
  if (input.mandateKey?.eq != null) keys.add(input.mandateKey.eq);
  if (
    keys.size > SPEECHES_MANDATE_KEYS_MAX ||
    [...keys].some((k) => k.trim() === '' || k.length > SPEECH_SEARCH_MANDATE_KEY_MAX)
  ) {
    return err(
      invalidInput(
        `Provide at most ${String(SPEECHES_MANDATE_KEYS_MAX)} nonempty mandate keys of at most ${String(SPEECH_SEARCH_MANDATE_KEY_MAX)} characters`,
        'mandateKey'
      )
    );
  }
  const date = input.sessionDate;
  const lower = [date?.gte, date?.between?.from].filter((v): v is string => v != null);
  const upper = [date?.lte, date?.between?.to].filter((v): v is string => v != null);
  if ([...lower, ...upper].some((v) => utcEpochDay(v) === null)) {
    return err(invalidInput('Expected a valid YYYY-MM-DD date', 'sessionDate'));
  }
  const gte = lower.sort().at(-1);
  const lte = upper.sort()[0];
  return ok({
    ...(chambers !== undefined && { chamber: { in: chambers } }),
    ...(years !== undefined && { year: { in: years } }),
    ...(mandates !== undefined && { mandateKey: { in: mandates } }),
    ...((gte !== undefined || lte !== undefined) && {
      sessionDate: { ...(gte !== undefined && { gte }), ...(lte !== undefined && { lte }) },
    }),
  });
};

export interface SittingSearchInput extends SpeechSearchInput {
  availability?: Selection<string>;
  sourceSystem?: Selection<string>;
  includeAlternateCaptures?: { eq?: boolean };
}

export const normalizeSittingFilter = (
  input: SittingSearchInput
): Result<SpeechSearchFilter, ApiError> => {
  const common = normalizeSpeechFilter(input);
  if (common.isErr()) return err(common.error);
  const availability = selected(input.availability);
  const source = selected(input.sourceSystem);
  if (availability?.some((a) => !STENOGRAM_AVAILABILITIES.some((v) => v === a)) === true) {
    return err(invalidInput('Invalid availability', 'availability'));
  }
  if (source?.some((s) => !STENOGRAM_SOURCE_SYSTEMS.some((v) => v === s)) === true) {
    return err(invalidInput('Invalid source system', 'sourceSystem'));
  }
  return ok({
    ...common.value,
    ...(availability !== undefined && { availability: { in: availability } }),
    ...(source !== undefined && { sourceSystem: { in: source } }),
    ...(input.includeAlternateCaptures?.eq === true && {
      includeAlternateCaptures: { eq: true as const },
    }),
  });
};

export const yearRange = (year: number) => ({
  gte: `${String(year)}-01-01`,
  lte: `${String(year)}-12-31`,
});

const speechFilters = ({
  chamber,
  sessionDate,
  year,
  mandateKey,
  availability,
  sourceSystem,
  includeAlternateCaptures,
}: SpeechSearchFilter) => {
  const preferred = { term: { preferred: true } };
  const filter: Record<string, unknown>[] = [];
  // One site's transcripts hold no second copy of a sitting, so asking for one site must not drop
  // the joint sittings that the other site's copy leads.
  const oneSite = sourceSystem?.in.length === 1;
  if (includeAlternateCaptures?.eq !== true && !oneSite) {
    filter.push(
      mandateKey === undefined
        ? preferred
        : {
            bool: {
              should: [preferred, { term: { speaker_only_here: true } }],
              minimum_should_match: 1,
            },
          }
    );
  }
  if (chamber !== undefined) filter.push({ terms: { chamber: chamber.in } });
  if (sessionDate !== undefined) filter.push({ range: { session_date: sessionDate } });
  if (year !== undefined) {
    const ranges = year.in.map((y) => ({ range: { session_date: yearRange(y) } }));
    if (ranges.length === 0) filter.push({ terms: { speech_key: [] } });
    else if (ranges.length === 1) filter.push(...ranges);
    else filter.push({ bool: { should: ranges, minimum_should_match: 1 } });
  }
  if (availability !== undefined) filter.push({ terms: { availability: availability.in } });
  if (sourceSystem !== undefined) filter.push({ terms: { source_system: sourceSystem.in } });
  if (mandateKey !== undefined) filter.push({ terms: { mandate_key: mandateKey.in } });
  return filter;
};

const must = (q: string) => [{ match: { text: { query: q, operator: 'or' } } }];

export const rankedSpeechesBody = (q: string, filter: SpeechSearchFilter) => ({
  from: 0,
  size: SPEECH_SEARCH_SIZE,
  track_total_hits: false,
  _source: ['session_key', 'text_hash'],
  query: { bool: { must: must(q), filter: speechFilters(filter) } },
  sort: [{ _score: 'desc' }, { session_date: 'desc' }, { speech_key: 'asc' }],
});

export const rankedSittingsBody = (q: string, filter: SpeechSearchFilter) => ({
  ...rankedSpeechesBody(q, filter),
  size: SITTING_SEARCH_SIZE,
  collapse: { field: 'session_key' },
  timeout: '2s',
});

export const speechFragmentsBody = (q: string, keys: readonly string[]) => ({
  size: keys.length,
  track_total_hits: false,
  _source: false,
  query: { bool: { must: must(q), filter: [{ terms: { speech_key: keys } }] } },
  highlight: {
    type: 'unified',
    pre_tags: [MARK_START],
    post_tags: [MARK_END],
    fields: { text: { fragment_size: 300, number_of_fragments: 1 } },
  },
});
