/**
 * Legal module — `LegalVocabRepo` (plan §7.3). Resolves the discovery dimensions
 * `issuer` / `domain` / `category` / `act_type` / `status` to filter values for
 * R8 + the MCP discovery tool. Issuer resolution is diacritics-folded (handles the
 * cedilla/comma duplicates, NOTES §1.2). Enum dimensions resolve from the closed
 * controlled vocabs with live counts.
 */

import { sql, type Kysely, type RawBuilder, type SqlBool } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  type ApiError,
  type ProdDatabase,
  type ResolveHit,
  databaseError,
} from '@/modules/shared/index.js';

import { legacyDocumentRenderPublic, type BridgeRead, type LegalBridgeGate } from './v2/gate.js';

import type { LegalVocabRepo } from '../../core/usecases.js';

type Db = Kysely<ProdDatabase>;
const cap = (n: number): number => Math.min(Math.max(Math.floor(n), 1), 50);
const esc = (s: string): string => s.replace(/[\\%_]/gu, (m) => `\\${m}`);

/** `gate` (legal_v2 bridge only): counts cover public legal_v2 acts only. */
export const makeLegalVocabRepo = (db: Db, gate?: LegalBridgeGate): LegalVocabRepo => {
  const actGate = (bridge: BridgeRead | undefined): RawBuilder<SqlBool> =>
    bridge?.act(sql.ref('a.act_id')) ?? sql<SqlBool>`true`;
  // Summary-based counts also need the old document's own render rows public.
  const docGate = (bridge: BridgeRead | undefined): RawBuilder<SqlBool> =>
    bridge === undefined
      ? sql<SqlBool>`true`
      : sql<SqlBool>`(${bridge.document(sql.ref('s.document_id'))} and ${legacyDocumentRenderPublic(sql.ref('s.document_id'))})`;
  const resolveIssuers = async (
    q: string,
    limit: number
  ): Promise<Result<readonly ResolveHit[], ApiError>> => {
    const trimmed = q.trim();
    const capped = cap(limit);
    const pattern = `%${esc(trimmed)}%`;
    try {
      // Diacritics-fold both sides (unaccent-style replace) so "sanatate" matches
      // "Sănătate". issuer_slug is already folded; match the slug + count acts.
      const folded = trimmed
        .normalize('NFD')
        .replace(/[̀-ͯ]/gu, '')
        .toLowerCase()
        .replace(/\s+/gu, '-');
      const rows = await db
        .selectFrom('legal.acts as a')
        .select(['a.issuer_slug', sql<string>`count(*)`.as('cnt')])
        .where('a.issuer_slug', 'is not', null)
        .where(actGate(await gate?.read()))
        .where(
          // Parenthesized: Kysely does not wrap a raw predicate, so a bare OR
          // would escape the AND-ed conditions (the privacy gate among them).
          sql<boolean>`(a.issuer_slug ilike ${`%${esc(folded)}%`} escape '\\' or a.issuer_slug ilike ${pattern} escape '\\')`
        )
        .groupBy('a.issuer_slug')
        .orderBy(sql`count(*) desc`)
        .limit(capped)
        .execute();
      return ok(
        rows
          .filter((r): r is { issuer_slug: string; cnt: string } => r.issuer_slug !== null)
          .map((r) => ({
            kind: 'issuer',
            value: r.issuer_slug,
            label: r.issuer_slug.replace(/-/gu, ' '),
            hint: `${r.cnt} acte`,
          }))
      );
    } catch (error) {
      return err(databaseError('resolveIssuers failed', error));
    }
  };

  const resolveEnum = async (
    dim: 'domain' | 'category' | 'act_type' | 'status',
    q: string,
    limit: number
  ): Promise<Result<readonly ResolveHit[], ApiError>> => {
    const capped = cap(limit);
    const pattern = `%${esc(q.trim())}%`;
    try {
      const bridge = await gate?.read();
      if (dim === 'act_type' || dim === 'status') {
        const statusOf = dim === 'status' ? bridge : undefined;
        // On the bridge a status hint counts the acts the status filter finds.
        const value =
          dim === 'act_type'
            ? sql.ref('a.act_type')
            : statusOf === undefined
              ? sql.ref('a.status')
              : sql`coalesce(${statusOf.stated.of('a')}, 'necunoscut')`;
        const from =
          statusOf === undefined
            ? sql`legal.acts a where ${actGate(bridge)}`
            : sql`legal_v2.acts v ${statusOf.oldAct('a', sql.ref('v.act_id'))}
                  ${statusOf.stated.join(sql.ref('v.act_id'))}
                  where v.privacy_class = 'public' and not v.ended`;
        const { rows } = await sql<{ value: string | null; cnt: string }>`
          select ${value} as value, count(*) as cnt
            from ${from} and ${value} ilike ${pattern} escape '\\'
           group by 1 order by count(*) desc limit ${capped}
        `.execute(db);
        return ok(
          rows
            .filter((r): r is { value: string; cnt: string } => r.value !== null)
            .map((r) => ({ kind: dim, value: r.value, label: r.value, hint: `${r.cnt} acte` }))
        );
      }
      if (dim === 'category') {
        const rows = await db
          .selectFrom('legal.document_summaries as s')
          .select(['s.document_category as value', sql<string>`count(*)`.as('cnt')])
          .where('s.document_category', 'is not', null)
          .where(docGate(bridge))
          .where(sql<boolean>`s.document_category ilike ${pattern} escape '\\'`)
          .groupBy('s.document_category')
          .orderBy(sql`count(*) desc`)
          .limit(capped)
          .execute();
        return ok(
          rows
            .filter((r): r is { value: string; cnt: string } => r.value !== null)
            .map((r) => ({
              kind: 'category',
              value: r.value,
              label: r.value,
              hint: `${r.cnt} documente`,
            }))
        );
      }
      // domain: unnest the text[] and count.
      const rows = await db
        .selectFrom(
          sql`(select unnest(s.domains) as d from legal.document_summaries s where ${docGate(bridge)})`.as(
            'x'
          )
        )
        .select([sql.ref('x.d').as('value'), sql<string>`count(*)`.as('cnt')])
        .where(sql<boolean>`x.d ilike ${pattern} escape '\\'`)
        .groupBy(sql.ref('x.d'))
        .orderBy(sql`count(*) desc`)
        .limit(capped)
        .execute();
      return ok(
        rows
          .filter((r): r is { value: string; cnt: string } => r.value !== null)
          .map((r) => ({
            kind: 'domain',
            value: r.value,
            label: r.value,
            hint: `${r.cnt} documente`,
          }))
      );
    } catch (error) {
      return err(databaseError('resolveEnum failed', error));
    }
  };

  return { resolveIssuers, resolveEnum };
};
