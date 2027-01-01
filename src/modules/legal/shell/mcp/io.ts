/**
 * Legal module — MCP tool I/O shapes (plan §8). The Zod input shapes + the
 * `McpToolOutput` kinds each tool returns. The handlers (in `tools.ts`) call the
 * SAME usecase the GraphQL resolvers do (tri-surface equivalence, §14.7); output
 * is the kernel `{ ok, kind, query?, link?, item|items?, summary? }` object.
 *
 * Tools (two families minimum — discovery + query, §6.3):
 *   resolve_legal_filters    (discovery) → kind 'filter_resolution'
 *   get_legal_act            (query)     → kind 'legal_act_card'
 *   search_legal_acts        (query)     → kind 'legal_search'
 *   get_legal_act_links      (query)     → kind 'legal_links'
 *   get_legal_act_timeline   (query)     → kind 'legal_timeline'
 *   get_legal_node           (query)     → kind 'legal_node' (locator and optional short public article)
 *   count_legal_acts         (query)     → kind 'legal_act_counts'
 *   get_legal_recent_changes (query)     → kind 'legal_recent_changes'
 *
 * Naming follows `<verb>_legal_<noun>` (§6.3). All inputs accept `actId` OR
 * `citation` where an act is addressed (resolved via `resolveActRef` → keys/aliases).
 */

import { z } from 'zod';

import { mcpFilterSchema } from '@/modules/shared/index.js';

import { legalActsSpec } from '../filters/legal-acts.spec.js';

const actsFilter = mcpFilterSchema(legalActsSpec).optional();

export const LEGAL_MCP_KINDS = {
  resolve: 'filter_resolution',
  actCard: 'legal_act_card',
  search: 'legal_search',
  links: 'legal_links',
  timeline: 'legal_timeline',
  node: 'legal_node',
  counts: 'legal_act_counts',
  changes: 'legal_recent_changes',
} as const;

export const resolveLegalFiltersInput = {
  dim: z
    .enum(['act', 'issuer', 'domain', 'category', 'act_type', 'status'])
    .describe(
      'Dimension to resolve: act (citation→actId), issuer/domain/category/act_type/status (name/label→value).'
    ),
  q: z.string().describe('The free-text query (citation, issuer name, or label).'),
  limit: z.number().int().min(1).max(50).optional().describe('Max hits (default 10).'),
};

export const getLegalActInput = {
  actId: z.string().optional().describe('Numeric act_id.'),
  citation: z
    .string()
    .optional()
    .describe("Free-text citation ('legea 227/2015' | 'codul fiscal')."),
};

export const searchLegalActsInput = {
  q: z.string().describe('The natural-language or provision query, at most 4,096 bytes.'),
  filter: actsFilter.describe(
    'Filter legal acts by field and operator, e.g. { year: { eq: 2025 }, actType: { in: ["lege"] } }.'
  ),
  channel: z
    .enum(['auto', 'sections', 'docs'])
    .optional()
    .describe('Retrieval channel (default auto — identifier router first).'),
  includeHistorical: z
    .boolean()
    .optional()
    .describe(
      'Include abrogated/repealed acts in a search by words (default false). A q that is only a citation, without a filter, finds them either way.'
    ),
  includeSuspicious: z
    .literal(false)
    .optional()
    .describe('Suspicious or stub extractions are excluded; the only accepted value is false.'),
  limit: z.number().int().min(1).max(50).optional().describe('Max results (default 20).'),
};

export const getLegalActLinksInput = {
  actId: z.string().optional().describe('Numeric act_id.'),
  citation: z.string().optional().describe('Free-text citation.'),
  direction: z
    .enum(['in', 'out'])
    .describe('in = who cites/amends this act; out = what this act cites.'),
  relation: z
    .array(z.string())
    .optional()
    .describe('Filter by relation(s): modifica/abroga/completeaza/...'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe(
      'Page size (default 50; effective cap 199 — the +1 probe stays inside the 200-row hub guard).'
    ),
  after: z
    .string()
    .optional()
    .describe(
      'Opaque keyset cursor from a previous call (meta.next); same direction/relations required.'
    ),
};

export const getLegalActTimelineInput = {
  actId: z.string().optional().describe('Numeric act_id.'),
  citation: z.string().optional().describe('Free-text citation.'),
};

export const getLegalNodeInput = {
  includeText: z
    .boolean()
    .nullish()
    .describe(
      'Read a short article or paragraph from an exact f-form, by path or unambiguous number. Off by default.'
    ),
  documentId: z.string().describe('Identifier of the document containing the node.'),
  path: z
    .string()
    .optional()
    .describe('Exact node path in this edition, as an alternative to articleNumber.'),
  articleNumber: z
    .union([z.string().trim().min(1).max(32), z.number().int().positive()])
    .optional()
    .describe(
      'Exact number such as 39 or "5^1". Up to five locations in one f-form. Numbers may repeat in annexes.'
    ),
  paragraphNumber: z
    .union([z.string().regex(/^[1-9][0-9]{0,2}$/u), z.number().int().min(1).max(999)])
    .optional()
    .describe(
      'Numbered paragraph (alineat) of the article. Its location may be available without verified text.'
    ),
};

export const getLegalNodeSchema = z.strictObject(getLegalNodeInput);

export const countLegalActsInput = {
  groupBy: z
    .enum(['domain', 'act_type', 'status', 'issuer', 'year'])
    .describe(
      'Grouping dimension. Bucket keys are RAW DB values and every key, act_type included (an open vocabulary of 256 live values), is a valid filter value.'
    ),
  filter: actsFilter.describe(
    'actType.in selects official legal instruments. category.in selects AI document labels. Both filters together give their intersection. Act year, e.g. {"year":{"eq":2020}}.'
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(300)
    .optional()
    .describe(
      'Top-N buckets to serve (default 20; max 100, year 300). A cut list is flagged via meta.bucketsTruncated + meta.otherCount.'
    ),
};

export const getLegalRecentChangesInput = {
  since: z
    .string()
    .optional()
    .describe('Inclusive lower bound on effective_date (YYYY-MM-DD). Excludes undated events.'),
  until: z
    .string()
    .optional()
    .describe(
      'Inclusive upper bound on effective_date (YYYY-MM-DD). The current date excludes future-dated (not-yet-in-force) events, which otherwise LEAD the feed.'
    ),
  kinds: z
    .array(z.string())
    .optional()
    .describe(
      'Filter by event kind(s): abrogare-totala/modificare/... Absent = all kinds; an explicit empty or blank-only list is rejected.'
    ),
  eventSource: z
    .enum(['portal', 'monitorul-oficial'])
    .optional()
    .describe('One recording pipeline; absent = both.'),
  undatedOnly: z
    .boolean()
    .optional()
    .describe(
      'Serve ONLY events with no effective_date (25.2% of the table; unreachable via any date window). Cannot be combined with since/until.'
    ),
  limit: z.number().int().min(1).max(100).optional().describe('Page size (default 20).'),
  after: z
    .string()
    .optional()
    .describe('Opaque keyset cursor from a previous call (meta.next); same filters required.'),
};
