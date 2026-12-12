/**
 * Shared Kernel — Meilisearch client (foundation §4.6).
 *
 * Native-fetch single-index search over the palette `entities` index for
 * instant entity-name / identifier autocomplete. Failures — including a
 * missing/corrupt index — are `Upstream` errors so the global-search usecase
 * can degrade to pg.
 */

import { ok, err, type Result } from 'neverthrow';

import { upstreamError, type ApiError } from '../../core/errors.js';
import { searchRequestPolicy, type SearchPolicy } from '../../core/filters/search-policy.js';
import { PALETTE_GENERATION_CONTROL_ID } from '../../core/search-generation.js';

import type { EntitiesSearchResult, MeiliClient } from '../../core/ports.js';
import type { SearchHit } from '../../core/types.js';

export interface MeiliClientConfig {
  readonly host: string;
  readonly apiKey: string;
  readonly indexes?: readonly string[];
  readonly policy?: SearchPolicy;
}

/** Palette budget for the single-index `entities` search (tighter than the 5s default). */
const ENTITIES_SEARCH_TIMEOUT_MS = 1000;

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/**
 * Map one raw Meili hit to a `SearchHit`. Tolerates BOTH the palette `entities`
 * shape (docs carry `subtitle`, `doc_type`, and the entity projection fields)
 * and the retired per-source shape (docs carried `body`, no `doc_type`) —
 * the tolerance stays so a mispointed index degrades to partial hits rather
 * than throwing. Everything beyond the core contract is optional — missing
 * fields are simply omitted.
 */
const mapHit = (h: Record<string, unknown>, indexUid: string): SearchHit => {
  const id = h['id'] ?? h['doc_id'] ?? '';
  const docType = h['doc_type'];
  const title = h['title'] ?? h['name'] ?? '';
  const body = asString(h['body']);
  const subtitle = asString(h['subtitle']);
  const docId = asString(h['doc_id']);
  const docKey = asString(h['doc_key']);
  const countyName = asString(h['county_name']);
  const url = asString(h['url']);
  const rankBoost = h['rank_boost'];
  const ngoRegistryNumber = asString(h['ngo_registry_number']);
  const ngoRegistryStatus = asString(h['ngo_registry_status']);
  const ngoIdentityMethod = asString(h['ngo_identity_method']);
  const ngoSourceSnapshotId = asString(h['ngo_source_snapshot_id']);
  // Palette docs carry `identifiers` (CUI + ONRC number + citations); legacy
  // docs carried `cuis`. Accept both, and derive `cuis` as the all-numeric
  // subset so the CUI-spine deep-link never receives a J-number or a citation.
  const identifiersRaw = h['identifiers'] ?? h['cuis'];
  const identifiers = Array.isArray(identifiersRaw)
    ? identifiersRaw.filter((v): v is string => typeof v === 'string')
    : undefined;
  // An explicit empty array is authoritative: numeric registry IDs are never CUIs.
  const cuis = Array.isArray(h['cuis'])
    ? h['cuis'].filter((v): v is string => typeof v === 'string' && /^[1-9][0-9]{1,9}$/u.test(v))
    : identifiers?.filter((v) => /^[1-9][0-9]{1,9}$/u.test(v));
  const roles = Array.isArray(h['roles'])
    ? h['roles'].filter((r): r is string => typeof r === 'string')
    : undefined;
  const isActive = h['is_active'];

  return {
    id: typeof id === 'string' ? id : typeof id === 'number' ? String(id) : '',
    docType: typeof docType === 'string' ? docType : indexUid,
    title: typeof title === 'string' ? title : '',
    // entities docs have `subtitle`; legacy docs have `body` — prefer the former.
    snippet: subtitle ?? (body !== undefined ? body.slice(0, 200) : null),
    score: typeof h['_rankingScore'] === 'number' ? h['_rankingScore'] : null,
    source: 'meili',
    attrs: h,
    ...(docId !== undefined && { docId }),
    ...(docKey !== undefined && { docKey }),
    ...(subtitle !== undefined && { subtitle }),
    ...(countyName !== undefined && { countyName }),
    ...(url !== undefined && { url }),
    ...(typeof rankBoost === 'number' && { rankBoost }),
    ...(cuis !== undefined && { cuis }),
    ...(ngoRegistryNumber !== undefined && {
      ngoRegistryNumber,
    }),
    ...(ngoRegistryStatus !== undefined && {
      ngoRegistryStatus,
    }),
    ...(ngoIdentityMethod !== undefined && {
      ngoIdentityMethod,
    }),
    ...(ngoSourceSnapshotId !== undefined && {
      ngoSourceSnapshotId,
    }),
    ...(identifiers !== undefined && { identifiers }),
    ...(roles !== undefined && { roles }),
    // A null activity is unknown (an applicable company term may be unknown), never inactive.
    ...((typeof isActive === 'boolean' || isActive === null) && { isActive }),
    isUat: typeof h['is_uat'] === 'boolean' ? h['is_uat'] : null,
    entityTags: Array.isArray(h['entity_tags'])
      ? h['entity_tags'].filter((tag): tag is string => typeof tag === 'string')
      : [],
  };
};

const isPublicHit = (hit: unknown): hit is Record<string, unknown> =>
  typeof hit === 'object' &&
  hit !== null &&
  !Array.isArray(hit) &&
  'privacy_class' in hit &&
  hit.privacy_class === 'public';

const PUBLIC_CLAUSE = 'privacy_class = "public"';

// Meili ANDs top-level array entries. Rebuild the array from flat string
// clauses so an OR expression can never replace the independent public term.
const publicSearch = (
  config: MeiliClientConfig,
  index: string,
  body: Readonly<Record<string, unknown>>,
  timeoutMs: number
): Promise<Response> => {
  const supplied = body['filter'] ?? [];
  if (!Array.isArray(supplied)) throw new Error('Expected an array of search clauses');
  const filter = [PUBLIC_CLAUSE];
  for (const clause of supplied) {
    if (typeof clause !== 'string') throw new Error('Expected a flat search filter');
    if (clause !== PUBLIC_CLAUSE) filter.push(clause);
  }
  return fetch(`${config.host}/indexes/${encodeURIComponent(index)}/search`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({ ...body, filter }),
    signal: AbortSignal.timeout(timeoutMs),
  });
};

// The only authenticated request outside publicSearch. The marker has no
// caller-supplied query options. Retrieve every displayed key for strict validation.
const CONTROL_REQUEST = JSON.stringify({
  q: '',
  filter: 'doc_type = "palette_generation_control" AND privacy_class = "internal"',
  limit: 2,
  attributesToRetrieve: ['*'],
});

export const makeMeiliClient = (config: MeiliClientConfig): MeiliClient => {
  // `multiSearch`/`searchIndividually` (and the `timeoutMs` config) were
  // removed 2026-08-26 with the port entry — zero production callers after
  // the companies-repo re-point (D9). `searchEntities` keeps its own tight
  // 1s budget; the health check its 3s.
  return {
    async searchEntities(
      q: string,
      index: string,
      opts: {
        policy?: SearchPolicy;
        filter?: unknown;
        facets?: readonly string[];
        limit: number;
        offset?: number;
      }
    ): Promise<Result<EntitiesSearchResult, ApiError>> {
      try {
        const resp = await publicSearch(
          config,
          index,
          {
            q,
            ...searchRequestPolicy(q, opts.policy),
            limit: opts.limit,
            offset: opts.offset,
            filter: opts.filter,
            facets: opts.facets,
            showRankingScore: true,
          },
          ENTITIES_SEARCH_TIMEOUT_MS
        );

        // Surface a non-OK response (INCLUDING `index_not_found`) as an error so
        // the usecase degrades to Postgres — never an `ok` with empty hits (that
        // is the silent-no-fallback bug the legacy multiSearch had).
        if (!resp.ok) {
          return err(upstreamError(`meilisearch entities ${String(resp.status)}`, 'meilisearch'));
        }

        const data = (await resp.json()) as {
          hits: unknown;
          facetDistribution?: Record<string, Record<string, number>>;
          estimatedTotalHits?: number;
        };
        // A single bad hit invalidates the engine's counts and pagination too.
        if (!Array.isArray(data.hits) || !data.hits.every(isPublicHit)) {
          return err(upstreamError('meilisearch entities invalid response', 'meilisearch'));
        }
        return ok({
          hits: data.hits.map((hit) => mapHit(hit, index)),
          facetDistribution: data.facetDistribution ?? {},
          estimatedTotalHits: data.estimatedTotalHits ?? data.hits.length,
        });
      } catch {
        // Never attach parse errors or their causes: both can contain response data.
        return err(upstreamError('meilisearch entities request failed', 'meilisearch'));
      }
    },

    async readGenerationControl(index: string): Promise<Result<unknown, ApiError>> {
      try {
        const resp = await fetch(`${config.host}/indexes/${encodeURIComponent(index)}/search`, {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${config.apiKey}`,
          },
          body: CONTROL_REQUEST,
          signal: AbortSignal.timeout(ENTITIES_SEARCH_TIMEOUT_MS),
        });
        if (!resp.ok) {
          return err(
            upstreamError(`meilisearch generation control ${String(resp.status)}`, 'meilisearch')
          );
        }
        const body: unknown = await resp.json();
        const hits = typeof body === 'object' && body !== null && 'hits' in body ? body.hits : null;
        if (Array.isArray(hits)) {
          if (hits.length === 0) return ok(null);
          const hit: unknown = hits[0];
          if (
            hits.length === 1 &&
            typeof hit === 'object' &&
            hit !== null &&
            'id' in hit &&
            hit.id === PALETTE_GENERATION_CONTROL_ID &&
            'doc_key' in hit &&
            hit.doc_key === PALETTE_GENERATION_CONTROL_ID
          )
            return ok(hit);
        }
        return err(upstreamError('meilisearch generation control invalid response', 'meilisearch'));
      } catch {
        // A JSON parse error may include a fragment of the response.
        return err(upstreamError('meilisearch generation control request failed', 'meilisearch'));
      }
    },

    async healthCheck(): Promise<Result<void, ApiError>> {
      try {
        const resp = await fetch(`${config.host}/health`, { signal: AbortSignal.timeout(3000) });
        if (!resp.ok)
          return err(upstreamError(`meili health ${String(resp.status)}`, 'meilisearch'));
        for (const index of config.indexes ?? []) {
          const probe = await publicSearch(
            config,
            index,
            {
              q: 'municipiul',
              ...searchRequestPolicy('municipiul', config.policy),
              limit: 0,
            },
            3000
          );
          if (!probe.ok)
            return err(
              upstreamError(
                `meili policy compatibility ${config.policy ?? 'baseline'} ${String(probe.status)}`,
                'meilisearch'
              )
            );
        }
        return ok(undefined);
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'unknown error';
        return err(upstreamError(`meili health failed: ${msg}`, 'meilisearch', error));
      }
    },
  };
};
