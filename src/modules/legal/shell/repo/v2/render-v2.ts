/**
 * Both render surfaces read the form gate and its generation in one snapshot.
 * Index 0 holds a whole-unit envelope or a manifest. Each subsequent index
 * serves one stored chunk in (component ordinal, chunk_seq) order.
 */
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  databaseError,
  inPieces,
  type ApiError,
  type ProdDatabase,
} from '@/modules/shared/index.js';

import { documentFormPickSql, formReadableSql } from './v2-reads.js';
import { COMPONENT_BOUNDARY } from '../../../core/v2/composition.js';
import { formDocumentId, parseDocumentRef, versionKindOf } from '../../../core/v2/forms.js';
import { leadingBlocksOf } from '../../../core/v2/leading-blocks.js';
import {
  MASTHEAD_ISSUER_KINDS,
  MASTHEAD_KINDS,
  MASTHEAD_LINE_KINDS,
  mastheadOf,
  type Masthead,
} from '../../../core/v2/seo.js';
import {
  V2_HEAD_SUBSTITUTIONS,
  V2_RENDER_SOURCE,
  formChunkInPieces,
  storedLeadingBlocks,
  v2PhysicalChunkCount,
  type V2RenderComponent,
} from '../../../core/v2/tldf-unit.js';

import type { LegalRenderRepo, LegalRenderSource } from '../../../core/ports.js';
import type { LegalRenderInfo, LegalRenderStatus } from '../../../core/types.js';

type Db = Kysely<ProdDatabase>;

export interface V2ServedForm {
  readonly documentId: string;
  readonly versionKind: string;
  readonly versionDate: string | null;
  readonly caveat: string | null;
  readonly portalLabelRaw: string | null;
  readonly portalLabelDate: string | null;
  readonly sourceUrl: string | null;
}

interface HeadRow {
  form_id: string;
  status: LegalRenderStatus | 'restricted';
  form_kind: string;
  caveat: string | null;
  portal_label_raw: string | null;
  portal_label_date: string | null;
  portal_order_date: string | null;
  receipt_id: string | null;
  published_at: string | null;
  composition_digest: string;
  pair: boolean;
  public_chunks: number;
  source_url: string | null;
  text_sha256: string | null;
  compiler_version: string | null;
  body_sha256: string;
  parse_build_id: string;
  content_parser_version: string;
}

// A pair's folded SHA cannot be derived from two unit SHAs. Cache only that
// scalar, pin it to the published composition and recheck privacy on every read.
const MAX_PAIR_HASHES = 128;
const hashesByDb = new WeakMap<Db, Map<string, Record<string, string>>>();
const rememberHash = (db: Db, row: HeadRow): void => {
  if (!row.pair || row.status !== 'served' || row.text_sha256 === null) return;
  const hashes = hashesByDb.get(db) ?? new Map<string, Record<string, string>>();
  hashes.delete(row.form_id);
  hashes.set(row.form_id, { [row.composition_digest]: row.text_sha256 });
  if (hashes.size > MAX_PAIR_HASHES) {
    const oldest = hashes.keys().next().value;
    if (oldest !== undefined) hashes.delete(oldest);
  }
  hashesByDb.set(db, hashes);
};

const foldedPairHash = (db: Db): RawBuilder<unknown> => sql`coalesce(
  ${JSON.stringify(Object.fromEntries(hashesByDb.get(db) ?? []))}::jsonb -> f.form_id::text ->> gate.composition_digest,
  (select encode(sha256(convert_to(string_agg(part.unit_text, ${COMPONENT_BOUNDARY} order by part.ordinal), 'UTF8')), 'hex')
     from (
       select c.ordinal, string_agg(legal_v2.render_chunk_text(u.render_state, ur.body), '' order by ur.chunk_seq) as unit_text
         from legal_v2.form_components c
         join legal_v2.text_units u on u.unit_id = c.unit_id and u.privacy_class = 'public'
         join legal_v2.unit_render ur on ur.unit_id = u.unit_id and ur.privacy_class = 'public'
        where c.form_id = f.form_id and c.privacy_class = 'public'
        group by c.ordinal
     ) part))`;

/**
 * `wantedChunk`: a body read's chunk index. The pair's text is folded for its hash only when
 * that index can be answered (0, the manifest, or a data chunk the gate counts), so a stale or
 * out-of-range index costs no fold before its 404.
 */
const renderHeadSql = (
  db: Db,
  scope: RawBuilder<unknown>,
  includeTextHash: boolean,
  wantedChunk?: number
) => sql`
  select f.form_id::text as form_id, f.form_kind, f.caveat, f.portal_label_raw,
         f.portal_label_date::text, f.portal_order_date::text,
         gate.status, gate.receipt_id::text, gate.public_chunks, gate.composition_digest, gate.source_url,
         to_json(r.published_at) #>> '{}' as published_at,
         coalesce(c.slot = 'body', false) as pair, u.compiler_version, u.parse_build_id, u.content_parser_version,
         case when c.slot = 'body' then gate.composition_digest else u.body_sha256 end as body_sha256,
         case when c.slot = 'body' then ${
           !includeTextHash
             ? sql`null`
             : wantedChunk === undefined
               ? foldedPairHash(db)
               : sql`case when ${wantedChunk}::int between 0 and coalesce(gate.public_chunks, 0)
                          then ${foldedPairHash(db)} end`
         }
              else u.text_sha256 end as text_sha256
    from legal_v2.forms f
    join legal_v2.acts a on a.act_id = f.act_id and a.privacy_class = 'public'
    cross join lateral (${formReadableSql(true)}) gate
    left join legal_v2.package_receipts r on r.receipt_id = gate.receipt_id and r.privacy_class = 'public'
    left join legal_v2.form_components c on gate.readable and c.form_id = f.form_id
          and c.slot in ('whole', 'body') and c.privacy_class = 'public'
    left join legal_v2.text_units u on u.unit_id = c.unit_id and u.privacy_class = 'public'
   where ${scope} and f.privacy_class = 'public'`;

const mapInfo = (row: HeadRow): LegalRenderInfo => {
  const served = row.status === 'served';
  return {
    documentId: formDocumentId(row.form_id),
    renderStatus: row.status === 'restricted' ? 'content_unavailable' : row.status,
    privacyClass: row.status === 'restricted' ? 'restricted' : 'public',
    runId: served ? (row.receipt_id ?? '') : '',
    textSha256: served ? (row.text_sha256 ?? '') : '',
    compilerVersion: served ? (row.compiler_version ?? 'text-only') : '',
    compiledAt: served ? (row.published_at ?? '') : '',
    chunkCount: served ? v2PhysicalChunkCount(row.public_chunks) : null,
  };
};

/** At most this many top-level blocks are read for the masthead: titlu_act, subtitlu_act or lines, emitent, publicare, with room. */
const MASTHEAD_BLOCKS = 8;

/**
 * The leading masthead blocks of the first chunk `ur`, parsed once: from the first top-level block, the
 * run whose kinds are masthead kinds, ending before the first that is not (at most MASTHEAD_BLOCKS).
 * When the title opens the chunk and only plain lines (MASTHEAD_LINE_KINDS) stand between it and the
 * issuer, the run goes on through the issuer, so those lines are read too: `mastheadOf` applies the same rule.
 * Only these leave the database. The first 8 blocks used to: on some acts they hold most of the text
 * (39 MB per read for act 41752, LEG-1FP4). The subtitle stops at the first non-masthead kind, so it
 * is the same in this run.
 *
 * One difference (LEG-1FP4): `storedLeadingBlocks` now checks only this run
 * against the stored-block contract. Before, a contract-breaking block after the masthead (within
 * the first 8) emptied the whole read, so a subtitle there went unseen. Now it is read. That can
 * only close an act (a marked subtitle) or serve a subject the guards pass. Production had 0 such
 * forms on 2026-12-09.
 *
 * A body whose top level is not an object, or whose `blocks` is not an array, breaks the tldf-unit
 * shape. It keeps the old lax read of the first 8, so such a body can never lose a subtitle the old
 * read found. A body that is not jsonb fails the statement. The `offset 0` keeps the cast a single
 * evaluation rather than one per reference.
 */
const leadOnce = sql`(select case
                             when jsonb_typeof(doc.j) <> 'object'
                               or jsonb_typeof(doc.j -> 'blocks') is distinct from 'array'
                               then jsonb_path_query_array(
                                 doc.j, ${`$.blocks[0 to ${String(MASTHEAD_BLOCKS - 1)}]`}::jsonpath)
                             when lead.n = 0 then '[]'::jsonb
                             else jsonb_path_query_array(
                               doc.j, ('$.blocks[0 to ' || (lead.n - 1)::text || ']')::jsonpath) end
                        from (select ur.body::jsonb as j offset 0) doc
                        cross join lateral (
                          select case when r.titled and r.issuer < r.other
                                      then greatest(r.run, r.issuer + 1) else r.run end as n
                            from (
                              select coalesce(min(i) filter (where not coalesce(
                                       kind = any(${[...MASTHEAD_KINDS]}::text[]), false)),
                                       ${sql.lit(MASTHEAD_BLOCKS)}) as run,
                                     coalesce(min(i) filter (where not coalesce(
                                       kind = any(${[...MASTHEAD_KINDS, ...MASTHEAD_LINE_KINDS]}::text[]), false)),
                                       ${sql.lit(MASTHEAD_BLOCKS)}) as other,
                                     min(i) filter (where kind = any(${[...MASTHEAD_ISSUER_KINDS]}::text[])) as issuer,
                                     coalesce(bool_or(i = 0 and kind = 'titlu_act'), false) as titled
                                from (select i, jsonb_extract_path_text(doc.j, 'blocks', i::text, 'kind') as kind
                                        from generate_series(0, ${sql.lit(MASTHEAD_BLOCKS - 1)}) i) k) r) lead)`;
/**
 * The first characters of the chunk. The database unpacks no more of the body than that: 935 versions of
 * heavily amended acts took 3,500 ms whole and 90 ms so. They hold the masthead of all but 294 of
 * 268,850 first chunks; with 4,096 characters 11,371 would be read whole (production, 2026-12-24).
 */
const MASTHEAD_CHARACTERS = 16_384;
const firstCharacters = sql`substring(ur.body for ${sql.lit(MASTHEAD_CHARACTERS)})`;
/** The same blocks behind a validity check that parses the body a second time: none (null) for a bad body. */
const leadChecked = sql`case when pg_input_is_valid(ur.body, 'jsonb') then ${leadOnce} end`;

/**
 * The soft errors of jsonb input, which `pg_input_is_valid` turns into false but a bare cast raises.
 * Read on PostgreSQL 18.6 (2026-12-09): 22P02 for bad syntax or a lone surrogate escape, 22P05 for a
 * \u0000 escape, 22003 for a number beyond numeric's range (1e200000). 54000 is jsonb's string-length
 * check (a string over about 256 MB), not reproduced. A code from elsewhere in the statement only
 * costs a reread that fails the same way.
 */
const JSON_INPUT_ERRORS: ReadonlySet<string> = new Set(['22P02', '22P05', '22003', '54000']);
const isJsonInputError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  typeof error.code === 'string' &&
  JSON_INPUT_ERRORS.has(error.code);

/**
 * Runs `read` with the one-parse lead; only when a body's cast fails, reruns the whole batch with the
 * checked lead, so a malformed body still gives none (null) and the result is always one statement's
 * complete rows. On the pool a failed statement leaves nothing behind. In a transaction it is rolled
 * back to a savepoint first (one read at a time per transaction: savepoints of parallel reads would
 * undo each other). Any other failure is thrown as it was, and so is the read's own error when the
 * savepoint cannot be recovered.
 */
const onceThenChecked = async <T>(
  db: Db,
  read: (lead: RawBuilder<unknown>) => Promise<T>
): Promise<T> => {
  if (!db.isTransaction) {
    try {
      return await read(leadOnce);
    } catch (error) {
      if (!isJsonInputError(error)) throw error;
      return read(leadChecked);
    }
  }
  await sql`savepoint legal_masthead_read`.execute(db);
  try {
    const rows = await read(leadOnce);
    await sql`release savepoint legal_masthead_read`.execute(db);
    return rows;
  } catch (error) {
    try {
      await sql`rollback to savepoint legal_masthead_read`.execute(db);
      await sql`release savepoint legal_masthead_read`.execute(db);
    } catch {
      throw error;
    }
    if (!isJsonInputError(error)) throw error;
    return read(leadChecked);
  }
};

export const makeLegalRenderRepoV2 = (db: Db): LegalRenderRepo => {
  const renderInfoForDocuments = async (
    documentIds: readonly string[],
    includeTextHash = true
  ): Promise<Result<ReadonlyMap<string, LegalRenderInfo>, ApiError>> => {
    const formIds = new Map<string, string>();
    for (const id of documentIds) {
      const ref = parseDocumentRef(id);
      if (ref.kind === 'form') formIds.set(ref.formId, id);
    }
    if (formIds.size === 0) return ok(new Map());
    try {
      const scope = sql`f.form_id = any(${[...formIds.keys()]}::bigint[])`;
      const result = await sql<HeadRow>`${renderHeadSql(db, scope, includeTextHash)}`.execute(db);
      const map = new Map<string, LegalRenderInfo>();
      for (const row of result.rows) {
        rememberHash(db, row);
        const key = formIds.get(row.form_id);
        if (key !== undefined) map.set(key, mapInfo(row));
      }
      return ok(map);
    } catch (error) {
      return err(databaseError('legal_v2 renderInfo failed', error));
    }
  };

  /**
   * The masthead (subtitle and plain lines) of every served form of each act: the first stored chunk of each
   * form's first public component (the header of a pair), behind the same head gate as the render
   * routes. One statement per batch. Only the chunk's leading masthead blocks leave the database
   * (`leadOnce`), and only for a structured unit; a body that is not JSON gives none (null), never a
   * failed batch. A first chunk averaged 65 KB on 2026-12-04, but the largest acts nest their text
   * under a few top-level blocks: Legea 263/2010 (act 28856) has 74 forms with first chunks of about
   * 875 KB, 65 MB of JSON per read. So each body is parsed once (`onceThenChecked`), not checked and
   * then cast: 1.6 s down to 0.6 s on production for that act (LEG-1FP4). Since 2026-12-24 only the
   * first characters are read, and a body whole only when they do not decide (`leadingBlocksOf`). `newestOnly` reads the newest
   * version with text alone, for a caller that asks for many acts at once.
   */
  const mastheadsForActs = async (
    actIds: readonly string[],
    options: { readonly newestOnly?: boolean } = {}
  ): Promise<Result<ReadonlyMap<string, ReadonlyMap<string, Masthead>>, ApiError>> => {
    const ids = [...new Set(actIds.filter((id) => /^[0-9]{1,18}$/u.test(id)))];
    if (ids.length === 0) return ok(new Map());
    try {
      const scope =
        options.newestOnly === true
          ? sql`f.form_id = any(array(
              select distinct on (n.act_id) n.form_id
                from legal_v2.forms n
               where n.act_id = any(${ids}::bigint[]) and n.privacy_class = 'public' and not n.ended
                 and exists (select 1 from legal_v2.form_components nc
                              where nc.form_id = n.form_id and nc.privacy_class = 'public')
               order by n.act_id, n.portal_order_date desc nulls last, n.form_id desc))`
          : sql`f.act_id = any(${ids}::bigint[])`;
      const readLeads = async (of: RawBuilder<unknown>, lead: RawBuilder<unknown>) =>
        (
          await sql<{ act_id: string; form_id: string; lead: unknown }>`
        with head as (${renderHeadSql(db, of, false)}),
        first_unit as (
          select distinct on (head.form_id) head.form_id, u.unit_id, u.render_state
            from head
            join legal_v2.form_components c
              on c.form_id = head.form_id::bigint and c.privacy_class = 'public'
            join legal_v2.text_units u on u.unit_id = c.unit_id and u.privacy_class = 'public'
           where head.status = 'served'
           order by head.form_id, c.ordinal
        )
        select f.act_id::text as act_id, fu.form_id,
               case when fu.render_state = 'structured' then (
                 select ${lead}
                   from (select ur.body from legal_v2.unit_render ur
                          where ur.unit_id = fu.unit_id and ur.privacy_class = 'public'
                          order by ur.chunk_seq limit 1) ur) end as lead
          from first_unit fu
          join legal_v2.forms f on f.form_id = fu.form_id::bigint
      `.execute(db)
        ).rows;
      const map = new Map<string, Map<string, Masthead>>();
      const keep = (row: { act_id: string; form_id: string }, lead: unknown): void => {
        const forms = map.get(row.act_id) ?? new Map<string, Masthead>();
        const { blocks, cut } = storedLeadingBlocks(lead);
        forms.set(formDocumentId(row.form_id), mastheadOf(blocks, cut));
        map.set(row.act_id, forms);
      };
      // The first characters decide nearly every form; the others are read whole.
      const undecided: string[] = [];
      for (const row of await readLeads(scope, firstCharacters)) {
        const blocks =
          typeof row.lead === 'string' ? leadingBlocksOf(row.lead, MASTHEAD_BLOCKS) : [];
        if (blocks === null) undecided.push(row.form_id);
        else keep(row, blocks);
      }
      if (undecided.length > 0) {
        const whole = sql`f.form_id = any(${undecided}::bigint[])`;
        const rows = await onceThenChecked(db, (lead) => readLeads(whole, lead));
        for (const row of rows) keep(row, row.lead);
      }
      return ok(map);
    } catch (error) {
      return err(databaseError('legal_v2 masthead read failed', error));
    }
  };

  return {
    renderInfoForDocuments,
    mastheadsForActs,
    renderInfo: async (id) => (await renderInfoForDocuments([id])).map((m) => m.get(id) ?? null),
    renderRow: () =>
      Promise.resolve(
        err(databaseError('legal_v2 has no physical render rows; use the v2 render source'))
      ),
  };
};

interface BodyComponent {
  ordinal: number;
  render_state: 'structured' | 'text_only';
  fidelity_flags: string[];
  chunks: { chunk_seq: number; char_start: number; char_end: number; body: string | null }[];
  links: {
    ordinal: number;
    href: string | null;
    target_fragment: string | null;
    target_act_id: string | null;
    target_form_id: string | null;
  }[];
  assets: { ordinal: number; sha256: string | null }[];
}
interface BodyRow {
  route_status: string;
  head: HeadRow | null;
  components: BodyComponent[];
}
/** The statement's rows: the form once, without bodies, then each body that was asked for. */
interface ReadRow {
  form: BodyRow | null;
  ordinal: number | null;
  chunk_seq: number | null;
  body: string | null;
}

/**
 * Link and asset ordinals belong to the supplying unit. Links go in the envelope or manifest.
 *
 * The act of a link is the owner of its page. A version of an act that the Portal files on a
 * page of its own has no owner in `page_acts` (`no_current_owner`); its act is the act of the
 * version that the page is bound to. That was 1.55 of 5.8 million links on 2026-12-31, each page
 * bound to one act.
 */
const UNIT_LINKS_SQL = sql`
  select json_agg(json_build_object(
           'ordinal', l.ordinal, 'href', l.href, 'target_fragment', l.target_fragment,
           'target_act_id', coalesce((
             select ta.act_id::text from legal_v2.page_acts pa
               join legal_v2.acts ta on ta.act_id = pa.act_id and ta.privacy_class = 'public'
              where pa.page_id = l.target_page_id and pa.privacy_class = 'public'), (
             select ta.act_id::text from legal_v2.page_acts pa
               join legal_v2.form_sources s on s.page_id = pa.page_id
               join legal_v2.forms tf on tf.form_id = s.form_id and tf.privacy_class = 'public'
               join legal_v2.acts ta on ta.act_id = tf.act_id and ta.privacy_class = 'public'
              where pa.page_id = l.target_page_id and pa.basis = 'no_current_owner'
                and pa.privacy_class = 'public' and not tf.ended and not ta.ended
                and s.route = 'afis' and s.subject_kind = 'capture' and s.is_latest and s.status = 'bound'
                and s.privacy_class = 'public' limit 1)),
           'target_form_id', (
             select tf.form_id::text from legal_v2.form_sources s
               join legal_v2.forms tf on tf.form_id = s.form_id and tf.privacy_class = 'public'
               join legal_v2.acts ta on ta.act_id = tf.act_id and ta.privacy_class = 'public'
              where s.page_id = l.target_page_id and s.route = l.target_route
                and s.subject_kind = 'capture' and s.is_latest and s.status = 'bound'
                and s.privacy_class = 'public' limit 1)))
    from legal_v2.unit_links l where l.unit_id = u.unit_id and l.privacy_class = 'public'`;

const UNIT_ASSETS_SQL = sql`
  select json_agg(json_build_object('ordinal', ua.ordinal,
                   'sha256', case when ac.bytes_held then ac.object_sha256 end))
    from legal_v2.unit_assets ua
    left join legal_v2.asset_custody ac on ac.asset_id = ua.asset_id and ac.privacy_class = 'public'
   where ua.unit_id = u.unit_id and ua.privacy_class = 'public'`;

const readBody = async (db: Db, documentId: string, wanted: number): Promise<BodyRow | null> => {
  const ref = parseDocumentRef(documentId);
  if (ref.kind === 'invalid') return null;
  const scope = sql`f.form_id = (select form_id from pick where route_status = 'bound')`;
  const result = await sql<ReadRow>`
    with pick as (${documentFormPickSql(ref)}), head as (${renderHeadSql(db, scope, true, wanted)}),
    units as (
      select c.ordinal, u.unit_id, u.render_state, u.fidelity_flags
        from head
        join legal_v2.form_components c on c.form_id = head.form_id::bigint and c.privacy_class = 'public'
        join legal_v2.text_units u on u.unit_id = c.unit_id and u.privacy_class = 'public'
       where head.status = 'served'
    ),
    chunks as (
      select u.unit_id, u.ordinal, ur.chunk_seq, ur.char_start, ur.char_end,
             case when ${wanted}::int = 0 or
                   row_number() over (order by u.ordinal, ur.chunk_seq) = ${wanted}::int then ur.body end as body
        from units u join legal_v2.unit_render ur on ur.unit_id = u.unit_id and ur.privacy_class = 'public'
    ), parts as (
      select u.ordinal, u.render_state, u.fidelity_flags,
             (select json_agg(json_build_object(
                       'chunk_seq', ch.chunk_seq, 'char_start', ch.char_start,
                       'char_end', ch.char_end) order by ch.chunk_seq)
                from chunks ch where ch.unit_id = u.unit_id) as chunks,
             case when ${wanted}::int = 0 then coalesce((${UNIT_LINKS_SQL}), '[]')
                  else '[]'::json end as links,
             coalesce((${UNIT_ASSETS_SQL}), '[]') as assets
        from units u
    )
    select json_build_object(
             'route_status', pick.route_status, 'head', (select to_json(head) from head),
             'components', coalesce((select json_agg(parts order by parts.ordinal) from parts), '[]')) as form,
           null::int as ordinal, null::int as chunk_seq, null::text as body
      from pick
    union all
    select null, ch.ordinal::int, ch.chunk_seq::int, ch.body from chunks ch where ch.body is not null
  `.execute(db);
  const form = result.rows.find((row) => row.form !== null)?.form;
  if (form === undefined || form === null) return null;
  const keyOf = (ordinal: number | null, seq: number | null) => `${String(ordinal)}:${String(seq)}`;
  const bodies = new Map(result.rows.map((r) => [keyOf(r.ordinal, r.chunk_seq), r.body]));
  return {
    ...form,
    components: form.components.map((c) => ({
      ...c,
      chunks: c.chunks.map((ch) => ({
        ...ch,
        body: bodies.get(keyOf(c.ordinal, ch.chunk_seq)) ?? null,
      })),
    })),
  };
};

const toComponent = (u: BodyComponent): V2RenderComponent => ({
  componentOrdinal: u.ordinal,
  renderState: u.render_state,
  chunks: u.chunks.map((c) => ({
    chunkSeq: c.chunk_seq,
    charStart: c.char_start,
    charEnd: c.char_end,
    body: c.body,
  })),
  links: new Map(
    u.links.map((l) => [
      l.ordinal,
      {
        ordinal: l.ordinal,
        href: l.href,
        targetFragment: l.target_fragment,
        targetActId: l.target_act_id,
        targetFormId: l.target_form_id,
      },
    ])
  ),
  publicAssets: new Map(u.assets.map((a) => [a.ordinal, a.sha256])),
});

export const makeLegalRenderSourceV2 = (db: Db): LegalRenderSource => ({
  read: async (documentId, chunkIndex) => {
    let row: BodyRow | null;
    try {
      row = await readBody(db, documentId, chunkIndex);
    } catch (error) {
      return err(databaseError('legal_v2 render read failed', error));
    }
    const notFound = { reason: 'render_not_found' as const, documentId };
    if (row === null || row.route_status === 'restricted') return err(notFound);
    if (row.route_status !== 'bound') {
      return err({ reason: 'render_unavailable', documentId, renderStatus: 'not_loaded' });
    }
    const head = row.head;
    if (head === null) return err(notFound);
    const info = mapInfo(head);
    const servedId = info.documentId;
    if (head.status === 'restricted')
      return err({ reason: 'render_restricted', documentId: servedId });
    if (head.status !== 'served') {
      return err({ reason: 'render_unavailable', documentId: servedId, renderStatus: head.status });
    }
    rememberHash(db, head);
    const converted = await inPieces(
      formChunkInPieces(
        {
          documentId: servedId,
          runId: Number(head.receipt_id),
          compilerVersion: info.compilerVersion,
          textSha256: info.textSha256,
          bodySha256: head.body_sha256,
          parseBuildId: head.parse_build_id,
          contentParserVersion: head.content_parser_version,
          sourceUrl: head.source_url ?? '',
        },
        row.components.map(toComponent),
        chunkIndex
      )
    );
    if (converted.isErr()) {
      return converted.error === 'not_found'
        ? err(notFound)
        : err({ reason: 'render_inconsistent', documentId: servedId, detail: converted.error });
    }
    const servedForm: V2ServedForm = {
      documentId: servedId,
      versionKind: versionKindOf(head.form_kind),
      versionDate: head.portal_order_date,
      caveat:
        head.caveat ?? (head.form_kind === 'consolidation' ? 'unofficial_consolidation' : null),
      portalLabelRaw: head.portal_label_raw,
      portalLabelDate: head.portal_label_date,
      sourceUrl: head.source_url,
    };
    return ok({
      kind: converted.value.kind,
      chunkIndex,
      info,
      tldf: converted.value.tldf as unknown as Record<string, unknown>,
      renderSource: V2_RENDER_SOURCE,
      cacheable: false,
      extraMeta: {
        servedForm,
        renderHead: head.pair
          ? {
              ...V2_HEAD_SUBSTITUTIONS,
              version: 2,
              'generation.body_sha256': 'form_current.composition_digest',
              'generation.structure_parser_version': 'body text_units.parse_build_id',
              'generation.content_parser_version': 'body text_units.content_parser_version',
              compiler_version: 'body text_units.compiler_version or text-only',
            }
          : V2_HEAD_SUBSTITUTIONS,
        fidelityFlags: [...new Set(row.components.flatMap((u) => u.fidelity_flags))],
      },
    });
  },
});
