/**
 * Parliament module — MCP tool I/O shapes (plan 04 §8). Zod input shapes + the
 * `McpToolOutput` kinds each tool returns. Handlers (in `tools.ts`) call the SAME
 * usecase the GraphQL resolvers do (tri-surface equivalence, §14.7); output is the
 * kernel `{ ok, kind, query?, link?, item|items?, summary? }` object. Naming
 * `<verb>_parliament_<noun>` (§6.3). NEVER emits excluded columns (§2.6).
 *
 * Ten tools (discovery + query families, §6.3):
 *   resolve_parliament_filters   (discovery) → kind 'resolution'
 *   get_parliament_law_lineage   (marquee)   → kind 'lineage'
 *   get_parliament_vote                     → kind 'vote'
 *   get_parliament_member_activity           → kind 'member_activity'
 *   rank_parliament_vote_cohesion            → kind 'cohesion'
 *   compare_parliament_groups               → kind 'group_directions'
 *   search_parliament_speeches               → kind 'speeches'
 *   search_parliament_stenogram_sessions     → kind 'stenogram_sessions'  (canonical SEARCH)
 *   get_parliament_stenogram_session         → kind 'stenogram_transcript' (canonical READ)
 *   get_parliament_speech_context            → kind 'speech_context'       (canonical READ)
 */

import { z } from 'zod';

export const PARLIAMENT_MCP_KINDS = {
  resolve: 'resolution',
  lineage: 'lineage',
  vote: 'vote',
  memberActivity: 'member_activity',
  cohesion: 'cohesion',
  comparison: 'group_directions',
  speeches: 'speeches',
  stenogramSessions: 'stenogram_sessions',
  stenogramTranscript: 'stenogram_transcript',
  speechContext: 'speech_context',
} as const;

export const resolveParliamentFiltersInput = {
  dim: z
    .enum(['group', 'person', 'constituency', 'recipient', 'control_type', 'outcome', 'chamber'])
    .describe(
      'Dimension to resolve: group/person/constituency/recipient (name→value), control_type/outcome/chamber (label→enum).'
    ),
  q: z
    .string()
    .describe('The free-text query (group name, person name, county, ministry, or label).'),
  legislature: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Election year for group lookup only (e.g. 2024).'),
  limit: z.number().int().min(1).max(50).optional().describe('Max hits (default 10).'),
};

/**
 * The kernel `LegalActByIdLoader` loads by `act_id` ONLY (no citation resolver in
 * the kernel — Codex SHOULD-FIX). So lineage takes an `actId`; an agent resolves a
 * free-text citation → act_id FIRST via the legal module's `resolve_legal_filters`
 * (dim=act) tool (the cross-module Entity Resolution Gate), then calls this. We do
 * NOT accept a citation here, because parliament cannot resolve one without
 * importing legal (forbidden, §2).
 */
export const getParliamentLawLineageInput = {
  actId: z.string().describe('Numeric act ID as text, from legal act lookup.'),
  roles: z
    .array(z.string())
    .optional()
    .describe(
      'Defaults to final_adoption and final_rejection. ["all"] includes every linked role, including procedural votes.'
    ),
  includeBallots: z
    .boolean()
    .optional()
    .describe(
      'Adds counts of recorded positions and those linked to a mandate. No individual ballots.'
    ),
};

export const parliamentVoteInput = z.strictObject({
  voteKey: z
    .string()
    .trim()
    .max(128)
    .regex(/^(?:cdep|senat):[A-Za-z0-9][A-Za-z0-9._-]*$/u)
    .describe('Exact cdep: or senat: vote key from law lineage or voting activity.'),
});

export const getParliamentMemberActivityInput = {
  mandateKey: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('One term (e.g. 2:2020:12), instead of personId.'),
  personId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Person lookup value across linked mandates, newest term first.'),
  kinds: z
    .array(z.enum(['votes', 'control', 'speeches', 'initiatives']))
    .optional()
    .describe('Defaults to all four. Control includes questions and interpellations.'),
  limit: z.number().int().min(1).max(100).optional().describe('Max items per kind (default 20).'),
};

/**
 * Same boundedness contract as the GraphQL `parliamentSpeeches` root (tri-surface
 * equivalence): the tool calls the SAME `listParliamentSpeeches` usecase, so an
 * unbounded call returns an in-band `{ok:false, error}` — never a silent default.
 * `sort: best_match` calls the ranked usecase instead: `q` is required, no bound is.
 */
export const searchParliamentSpeechesInput = {
  sort: z
    .enum(['recent', 'best_match'])
    .optional()
    .describe(
      'recent (default) requires a mandateKey or both dates (up to 366 days inclusive). best_match ranks up to 200 hits across history or within filters.'
    ),
  q: z
    .string()
    .optional()
    .describe(
      'best_match requires text (up to 300 characters). Any stemmed word can match, accents optional. recent uses an accent-sensitive substring (up to 200 characters) in titles and summaries, plus transcripts for a mandate or a window of up to 92 days inclusive.'
    ),
  mandateKey: z.string().optional().describe('Speaker mandate ID, e.g. 2:2020:12.'),
  chamber: z
    .enum(['camera_deputatilor', 'senat', 'comun'])
    .optional()
    .describe('comun means a joint sitting.'),
  from: z.string().optional().describe('First date, inclusive (YYYY-MM-DD).'),
  to: z.string().optional().describe('Last date, inclusive (YYYY-MM-DD).'),
  limit: z.number().int().min(1).max(100).optional().describe('Max speeches (default 20).'),
  after: z.string().optional().describe('meta.nextCursor for the same sort, text and filters.'),
};

/**
 * Canonical stenogram sittings. Unlike `search_parliament_speeches` this needs no boundedness
 * argument — `stenogram_sessions` is one row per captured sitting with an indexed date. A `q` calls
 * the ranked usecase and fails with SEARCH_UNAVAILABLE when it cannot be answered in full.
 */
export const searchParliamentStenogramSessionsInput = {
  q: z
    .string()
    .optional()
    .describe(
      'Search what was said, over the whole history, at most 300 characters: matched by word stem, any word counts, with or without diacritics. Best match first; the list ends at 100 sittings, and total counts only this list.'
    ),
  chamber: z
    .enum(['camera_deputatilor', 'senat', 'comun'])
    .optional()
    .describe('Assembly of the sitting (comun = a joint sitting).'),
  from: z.string().optional().describe('Earliest sitting date (YYYY-MM-DD).'),
  to: z.string().optional().describe('Latest sitting date (YYYY-MM-DD), inclusive.'),
  year: z.number().int().optional().describe('Calendar year of the sitting.'),
  availability: z
    .enum(['COMPLETE', 'PARTIAL', 'SOURCE_ONLY'])
    .optional()
    .describe(
      'COMPLETE = has speech blocks; PARTIAL = readable but no printed speaker heading; SOURCE_ONLY = capture yields no reading at all (held with its official URL).'
    ),
  mandateKey: z
    .string()
    .optional()
    .describe(
      "Only sittings where this speaker mandate key holds at least one public contribution (a mandate key, not a person name). With q, only this speaker's speeches are searched."
    ),
  includeAlternateCaptures: z
    .boolean()
    .optional()
    .describe(
      'true lists EVERY capture of a sitting held more than once. By default such a sitting (a joint one both houses published, or a Senate transcript that got a second key) lists once, as its preferred capture when that one meets the filter (see isPreferredCapture / alternateCaptureKeys on each item); with a mandateKey, a second capture still lists when only it holds that speaker.'
    ),
  limit: z.number().int().min(1).max(100).optional().describe('Max sittings (default 20).'),
  after: z
    .string()
    .optional()
    .describe(
      'Opaque pagination cursor from a previous call (meta.nextCursor). Valid only with the SAME arguments — a changed filter or q invalidates it.'
    ),
};

/** Canonical stenogram READ: one sitting plus a bounded slice of its ordered reading. */
export const getParliamentStenogramSessionInput = {
  sessionKey: z
    .string()
    .describe(
      "The sitting's session key (e.g. 'cdep:9043'), as carried by sitting search results and by a speech's sessionKey."
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('0-based block offset in the OFFICIAL printed order (default 0).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe(
      'Reading blocks to return (default 100, max 500). meta.totalSegments gives the total for paging.'
    ),
};

/**
 * Canonical context of one contribution. Accepts a canonical `canon:` key OR a
 * LEGACY `cdep:` / `senat:` key — the legacy key is resolved through
 * `parliament.speech_redirects`, which is how an old deep link reaches the canonical
 * reading.
 */
export const getParliamentSpeechContextInput = {
  speechKey: z
    .string()
    .describe(
      "A speech key: canonical ('canon:cdep:9043#00042') or legacy ('cdep:cdep_stenogram:9043:9:718'). A legacy key is redirected to its canonical block, or to the sitting alone when no single block could be proven."
    ),
};

export const groupComparisonInput = z.strictObject({
  groups: z
    .array(z.string().trim().min(1).max(100))
    .length(2)
    .describe('Two exact group names as recorded on votes, available in the cohesion result.'),
  chamber: z.enum(['camera_deputatilor', 'senat', 'comun']),
  from: z.iso.date().describe('Inclusive start date.'),
  to: z.iso.date().describe('Inclusive end date.'),
});

export const rankParliamentVoteCohesionInput = {
  billKey: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Direct bill-key matches across chambers and dates.'),
  chamber: z
    .enum(['camera_deputatilor', 'senat', 'comun'])
    .optional()
    .describe('Chamber for an inclusive date range with from and to.'),
  from: z.string().trim().min(1).optional().describe('Window start date (YYYY-MM-DD).'),
  to: z.string().trim().min(1).optional().describe('Window end date (YYYY-MM-DD).'),
  group: z.string().trim().min(1).optional().describe('Exact parliamentary group name.'),
};
