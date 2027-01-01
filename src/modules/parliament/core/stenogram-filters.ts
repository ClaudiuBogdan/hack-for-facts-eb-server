import {
  canonicalizeFilters,
  filterHash,
  type CollectionFilterSpec,
  type FilterInput,
} from '@/modules/shared/index.js';

import { STENOGRAM_AVAILABILITIES, STENOGRAM_SOURCE_SYSTEMS, VOTE_CHAMBERS_OK } from './types.js';

// ── canonical stenogram sessions (cursor; UNBOUNDED IS SAFE HERE) ─────────────
//
// Unlike `parliamentSpeeches`, this list needs NO boundedness guard: the driving
// index `parliament_stenogram_sessions_date_idx (session_date desc)` exists, and the
// table is one row per captured sitting (thousands), not 1.4M turns. Stated here so
// the asymmetry with the speeches guard is deliberate and visible.
//
// VIRTUAL fields (repo-intercepted; the kernel composer SKIPS them):
//   - `year`       → a session_date range (there is no year column, and wrapping the
//                    indexed column in extract() would forfeit the index)
//   - `mandateKey` → an EXISTS over stenogram_segments (cross-table; a speaker is a
//                    property of the READING, not of the session row)
// Alias `ss` = parliament.stenogram_sessions (matches the repo FROM clause).
export const stenogramSessionsFilterSpec: CollectionFilterSpec = {
  collection: 'parliamentStenogramSessions',
  fields: [
    {
      name: 'chamber',
      type: 'enum',
      ops: ['eq', 'in'],
      column: { alias: 'ss', column: 'chamber' },
      enumValues: [...VOTE_CHAMBERS_OK],
      array: true,
      description: 'Assembly of the sitting: camera_deputatilor | senat | comun (a joint sitting).',
    },
    {
      name: 'sessionDate',
      type: 'date',
      ops: ['gte', 'lte', 'between'],
      column: { alias: 'ss', column: 'session_date' },
      description:
        'Sitting-date range (valid YYYY-MM-DD only). Rides parliament_stenogram_sessions_date_idx. A capture whose source carries no trustworthy date has a NULL date and matches NO date filter (it is never dated by inference).',
    },
    {
      name: 'year',
      type: 'int',
      ops: ['eq', 'in'],
      column: { alias: 'ss', column: 'session_date' },
      array: true,
      virtual: true,
      description:
        'Calendar year(s) of the sitting. Repo-intercepted into a session_date range per year so the date index still drives the scan (extract(year …) would not). Dateless captures never match.',
    },
    {
      name: 'availability',
      type: 'enum',
      ops: ['eq', 'in'],
      column: { alias: 'ss', column: 'availability' },
      enumValues: [...STENOGRAM_AVAILABILITIES],
      array: true,
      description:
        'How much reading the capture yields: COMPLETE (has speech blocks) | PARTIAL (readable, no printed speaker heading) | SOURCE_ONLY (blank/navigation-only capture — held with its official URL, no reading served).',
    },
    {
      name: 'sourceSystem',
      type: 'enum',
      ops: ['eq', 'in'],
      column: { alias: 'ss', column: 'source_system' },
      enumValues: [...STENOGRAM_SOURCE_SYSTEMS],
      array: true,
      description: 'Official system the capture came from: cdep_stenogram | senat_stenogram.',
    },
    {
      name: 'mandateKey',
      type: 'string',
      ops: ['eq', 'in'],
      column: { alias: 'ss', column: 'session_key' },
      array: true,
      virtual: true,
      description:
        'Sittings in which the given speaker mandate key(s) hold at least one PUBLIC contribution. With q, only speeches by these mandates (up to 20) compete for best match. Without q the filter uses an EXISTS over stenogram_segments (segment_kind=SPEECH). Blocks whose speaker could not be roster-resolved carry a null mandate_key and never match.',
    },
    {
      name: 'includeAlternateCaptures',
      type: 'bool',
      ops: ['eq'],
      column: { alias: 'ss', column: 'is_preferred_capture' },
      virtual: true,
      description:
        'eq:true lists EVERY capture of a sitting held more than once. By default such a sitting (a joint one both houses publish, or a Senate transcript that got a second key) lists once, as its preferred capture (isPreferredCapture) when that one is public and meets the filter; under a mandateKey filter a non-preferred capture still lists when it holds a listed speaker its preferred capture does not. Repo-intercepted.',
    },
  ],
  sort: { default: 'sessionDate', allowed: ['sessionDate'] },
};

/** Keep the original cursor seed for unsearched sittings. */
export const stenogramSessionsFhash = (filter: FilterInput): string =>
  filterHash(
    `parliamentStenogramSessions:${canonicalizeFilters(stenogramSessionsFilterSpec, filter)}:`
  );
