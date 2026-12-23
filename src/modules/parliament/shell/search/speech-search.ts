import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { err, ok } from 'neverthrow';

import { groupedSearch } from './grouped-search.js';
import { utcEpochDay } from '../../core/speech-input.js';
import {
  rankedSittingsBody,
  rankedSpeechesBody,
  SITTING_SEARCH_SIZE,
  speechFragmentsBody,
  SPEECH_SEARCH_SIZE,
} from '../../core/speech-search-query.js';
import { searchUnavailable } from '../../core/types.js';

import type { ParliamentSpeechSearchPort, RankedSpeech } from '../../core/ports.js';
import type { OpenSearchClient } from '@/modules/shared/index.js';

const DEADLINE_MS = 3000;
const MappingSchema = Type.Object({
  mappings: Type.Object({
    _meta: Type.Object({
      index_contract: Type.Literal('parliament-speeches/1'),
      built_at: Type.String(),
      synced_at: Type.String(),
    }),
  }),
});

const validTime = (time: string): boolean =>
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(
    time
  ) &&
  utcEpochDay(time.slice(0, 10)) !== null &&
  Number.isFinite(Date.parse(time));

const readSyncedAt = (body: unknown, index: string): string | null => {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const entries = Object.entries(body);
  if (entries.length !== 1 || entries[0]?.[0] !== index) return null;
  const mapping: unknown = entries[0][1];
  if (!Value.Check(MappingSchema, mapping)) return null;
  const meta = mapping.mappings._meta;
  return validTime(meta.built_at) && validTime(meta.synced_at) ? meta.synced_at : null;
};

const AnswerSchema = Type.Object({
  error: Type.Optional(Type.Never()),
  timed_out: Type.Literal(false),
  terminated_early: Type.Optional(Type.Literal(false)),
  _shards: Type.Object({
    total: Type.Integer({ minimum: 1 }),
    successful: Type.Integer({ minimum: 1 }),
    skipped: Type.Optional(Type.Integer({ minimum: 0 })),
    failed: Type.Literal(0),
    failures: Type.Optional(Type.Array(Type.Unknown(), { maxItems: 0 })),
  }),
  hits: Type.Object({ hits: Type.Array(Type.Unknown(), { maxItems: SPEECH_SEARCH_SIZE }) }),
});

const KeySchema = Type.String({ minLength: 1 });
const RankHitSchema = Type.Object({
  _id: KeySchema,
  _index: Type.Optional(Type.String()),
  _source: Type.Object({
    session_key: KeySchema,
    text_hash: Type.String({ pattern: '^[a-f0-9]{64}$' }),
  }),
});
const FragmentHitSchema = Type.Object({
  _id: KeySchema,
  _index: Type.Optional(Type.String()),
  highlight: Type.Optional(
    Type.Object({
      text: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 1 }),
    })
  ),
});

export interface SpeechSearchConfig {
  readonly client: Pick<OpenSearchClient, 'requestJson'>;
  readonly index: string;
  readonly staleHours?: number | undefined;
}

export const makeSpeechSearch = ({
  client,
  index,
  staleHours,
}: SpeechSearchConfig): ParliamentSpeechSearchPort => {
  let cached: { asOf: string | null; expires: number } | undefined;
  let inFlight: Promise<string | null> | undefined;

  const send = async (method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> => {
    try {
      const result = await client.requestJson(method, `/${index}/${path}`, body, DEADLINE_MS);
      return result.isOk() && result.value.status === 200 ? result.value.body : null;
    } catch {
      return null;
    }
  };

  const readMetadata = async (): Promise<string | null> => {
    const answer = await send('GET', '_mapping');
    // Only an answer is remembered; a failed read says nothing about the index.
    if (answer === null) return null;
    const asOf = readSyncedAt(answer, index);
    cached = { asOf, expires: Date.now() + (asOf === null ? 30_000 : 300_000) };
    return asOf;
  };

  /** Concurrent searches share one read, so a slower one cannot replace a newer answer. */
  const metadata = async (): Promise<string | null> => {
    if (cached !== undefined && cached.expires > Date.now()) return cached.asOf;
    inFlight ??= readMetadata().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };

  const search = async (body: unknown) => {
    const answer = await send('POST', '_search?allow_partial_search_results=false', body);
    if (!Value.Check(AnswerSchema, answer) || answer._shards.total !== answer._shards.successful)
      return null;
    return answer.hits.hits;
  };

  return {
    async rank(q, filter, target = 'speeches') {
      const asOf = await metadata();
      if (asOf === null) return err(searchUnavailable('index refused'));
      const grouped = target === 'sittings';
      const result = grouped
        ? await groupedSearch(() => search(rankedSittingsBody(q, filter)))
        : ok(await search(rankedSpeechesBody(q, filter)));
      if (result.isErr()) return err(result.error);
      const raw = result.value;
      if (raw === null || (grouped && raw.length > SITTING_SEARCH_SIZE))
        return err(searchUnavailable('engine failed'));
      const hits: RankedSpeech[] = [];
      const seen = new Set<string>();
      const sessions = new Set<string>();
      for (const hit of raw) {
        if (
          !Value.Check(RankHitSchema, hit) ||
          (hit._index !== undefined && hit._index !== index) ||
          seen.has(hit._id) ||
          (grouped && sessions.has(hit._source.session_key))
        ) {
          return err(searchUnavailable('engine failed'));
        }
        seen.add(hit._id);
        if (grouped) sessions.add(hit._source.session_key);
        hits.push({
          speechKey: hit._id,
          sessionKey: hit._source.session_key,
          textHash: hit._source.text_hash,
        });
      }
      const stale =
        staleHours === undefined ? null : Date.now() - Date.parse(asOf) > staleHours * 3_600_000;
      return ok({ hits, asOf, stale });
    },

    async fragments(q, keys) {
      const result = new Map<string, string>();
      const raw = await search(speechFragmentsBody(q, keys));
      if (raw === null) return result;
      const pending = new Set(keys);
      for (const hit of raw) {
        if (
          !Value.Check(FragmentHitSchema, hit) ||
          (hit._index !== undefined && hit._index !== index) ||
          !pending.delete(hit._id)
        ) {
          return new Map<string, string>();
        }
        const fragment = hit.highlight?.text[0];
        if (fragment !== undefined) result.set(hit._id, fragment);
      }
      return result;
    },
  };
};
