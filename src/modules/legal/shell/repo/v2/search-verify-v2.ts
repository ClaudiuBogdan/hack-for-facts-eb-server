/**
 * Verifies the legal-v2 units index's hits against legal_v2 before any of
 * their text is served (search-design §5.3: the index's `uses` name the form,
 * the unit, the provision and the range of every use of a wording).
 *
 * ONE statement per verification (one snapshot) checks each use:
 *  - its form is a public form of the hit's public act and servable — the
 *    render's rule (`FORM_READABLE_SQL`: current public composition, public chunks
 *    in each unit, slot-bound sources, a consolidation's label date);
 *  - its unit is that form's current public component;
 *  - its provision is public and holds the use's WHOLE range [start, end); a use outside every
 *    provision has none: no withheld provision may touch its range, and its unit answers for it (below);
 *  - the unit's public chunks cover the whole range, which is then offset into the form;
 * and answers the occurrence's own facts: the provision's parser address and
 * label, whether its content key is the indexed wording's, and the form's own
 * source (the gate's: a whole unit's capture, or a pair's header). The section's
 * path is the provision's outline path (the namespaced block id), read from the
 * outline reader that the outline itself uses. Text units are sealed and their
 * ids never reused, so a replaced unit fails the check, and a range outside every
 * provision holds the indexed wording as long as its unit is served.
 *
 * Of a wording's valid uses the newest version by Portal date answers.
 */

import { sql, type Kysely } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import { databaseError, type ApiError, type ProdDatabase } from '@/modules/shared/index.js';

import { BOUND_COMPONENT_SOURCE_SQL, FORM_READABLE_SQL } from './v2-reads.js';
import { COMPONENT_BOUNDARY } from '../../../core/v2/composition.js';
import { formDocumentId, versionKindOf } from '../../../core/v2/forms.js';
import { v2ProvisionKey } from '../../../core/v2/outline.js';

import type { V2OutlineReader } from './outline-v2.js';
import type { LegalV2HitVerifier, V2HitUse, VerifiedUse } from '../../../core/v2/search.js';

type Db = Kysely<ProdDatabase>;

/** Uses read per verification; not measured. Shared: every hit's first use before any second one. */
const MAX_USES = 2_000;

interface VerifiedRow {
  idx: number;
  form_id: string;
  form_kind: string;
  caveat: string | null;
  portal_label_raw: string | null;
  portal_label_date: string | null;
  portal_order_date: string | null;
  address: string | null;
  label_raw: string | null;
  same_wording: boolean;
  in_article: boolean;
  composed: boolean;
  ordinal: number;
  provision_seq: number | null;
  char_start: number;
  char_end: number;
  source_url: string | null;
  composition_digest: string | null;
}

interface UseCandidate {
  readonly key: number;
  readonly actId: string;
  readonly use: V2HitUse;
}

/** The uses to check, at most `max`: the first use of every hit, then every second one, and so on. */
export const sharedUses = (
  candidates: readonly {
    readonly key: number;
    readonly actId: string;
    readonly uses: readonly V2HitUse[];
  }[],
  max: number
): UseCandidate[] => {
  // Only an occurrence with a whole range can supply the displayed fields.
  const usable = candidates.map((c) => ({
    ...c,
    uses: c.uses.filter(
      (u) =>
        u.charStart !== null && u.charEnd !== null && u.charStart >= 0 && u.charEnd > u.charStart
    ),
  }));
  const out: UseCandidate[] = [];
  const most = Math.max(0, ...usable.map((c) => c.uses.length));
  for (let depth = 0; depth < most; depth += 1) {
    for (const { key, actId, uses } of usable) {
      const use = uses[depth];
      if (use === undefined) continue;
      if (out.length >= max) return out;
      out.push({ key, actId, use });
    }
  }
  return out;
};

/** True when `a` is of a newer version than `b` by Portal date; an undated version is the oldest. */
const newer = (a: VerifiedRow, b: VerifiedRow): boolean =>
  (a.portal_order_date ?? '') > (b.portal_order_date ?? '');

export const makeLegalV2HitVerifier = (
  db: Db,
  provisionPaths?: V2OutlineReader['provisionPaths']
): LegalV2HitVerifier => ({
  verifyUses: async (candidates) => {
    const flat = sharedUses(candidates, MAX_USES).map((c, idx) => ({ ...c, idx }));
    if (flat.length === 0) return ok(new Map());
    let rows: VerifiedRow[];
    try {
      const values = sql.join(
        flat.map(
          (f) =>
            sql`(${f.idx}::int, ${f.actId}::bigint, ${f.use.formId}::bigint, ${f.use.unitId}::bigint,
                 ${f.use.provisionSeq}::int, ${f.use.charStart}::int, ${f.use.charEnd}::int,
                 ${f.use.contentKey}::text)`
        ),
        sql`, `
      );
      const result = await sql<VerifiedRow>`
        with hit(idx, act_id, form_id, unit_id, provision_seq, char_start, char_end, content_key)
          as (values ${values})
        select hit.idx, f.form_id::text as form_id, f.form_kind, f.caveat, f.portal_label_raw,
               f.portal_label_date::text as portal_label_date,
               f.portal_order_date::text as portal_order_date,
               p.address, p.label_raw, c.slot <> 'whole' as composed, c.ordinal::int as ordinal,
               p.provision_seq::int as provision_seq,
               hit.char_start + preceding.length as char_start, hit.char_end + preceding.length as char_end,
               (hit.provision_seq is null
                or (hit.content_key is not null and p.content_key = hit.content_key)) as same_wording,
               coalesce(p.kind in ('articol', 'ART') or p.address ~ '(^|/)art:', false) as in_article,
               gate.source_url, gate.composition_digest
          from hit
          join legal_v2.forms f
            on f.form_id = hit.form_id and f.act_id = hit.act_id and f.privacy_class = 'public'
          join legal_v2.acts a on a.act_id = f.act_id and a.privacy_class = 'public'
          cross join lateral (${FORM_READABLE_SQL}) gate
          join legal_v2.form_components c
            on c.form_id = f.form_id and c.unit_id = hit.unit_id and c.privacy_class = 'public'
          join legal_v2.text_units u on u.unit_id = c.unit_id and u.privacy_class = 'public'
          join legal_v2.form_sources s on ${BOUND_COMPONENT_SOURCE_SQL}
          left join legal_v2.unit_provisions p
            on p.unit_id = hit.unit_id and p.provision_seq = hit.provision_seq
           and p.privacy_class = 'public'
          cross join lateral (
            select coalesce(sum((select max(ur.char_end) from legal_v2.unit_render ur
                                  where ur.unit_id = prev.unit_id and ur.privacy_class = 'public')
                                + ${COMPONENT_BOUNDARY.length}::int), 0)::int as length
              from legal_v2.form_components prev
             where prev.form_id = c.form_id and prev.ordinal < c.ordinal and prev.privacy_class = 'public'
          ) preceding
         where gate.readable
           and case when hit.provision_seq is not null
                 then p.char_start <= hit.char_start and hit.char_end <= p.char_end
                 else not exists (select 1 from legal_v2.unit_provisions w
                                   where w.unit_id = hit.unit_id and w.privacy_class <> 'public'
                                     and w.char_start < hit.char_end and hit.char_start < w.char_end)
               end
           and (select range_agg(int4range(ur.char_start, ur.char_end)) @> int4range(hit.char_start, hit.char_end)
                  from legal_v2.unit_render ur
                 where ur.unit_id = hit.unit_id and ur.privacy_class = 'public'
                   and ur.char_start < hit.char_end and hit.char_start < ur.char_end)
      `.execute(db);
      rows = result.rows;
    } catch (error) {
      return err(databaseError('legal_v2 hit verification failed', error));
    }
    const byIdx = new Map(rows.map((r) => [r.idx, r]));
    // No outline is read here: the verification ranks and filters; the outline path is
    // confirmed later, only for the sections that are returned (`confirmPath`).
    const best = new Map<number, { readonly use: V2HitUse; readonly row: VerifiedRow }>();
    for (const f of flat) {
      const row = byIdx.get(f.idx);
      const held = best.get(f.key);
      if (row === undefined || (held !== undefined && !newer(row, held.row))) continue;
      best.set(f.key, { use: f.use, row });
    }
    const out = new Map<number, VerifiedUse>();
    for (const [key, { use, row }] of best) {
      out.set(key, {
        use,
        path: row.address,
        ordinal: row.ordinal,
        compositionDigest: row.composition_digest,
        composed: row.composed,
        charStart: row.char_start,
        charEnd: row.char_end,
        address: row.address,
        label: row.label_raw,
        sameWording: row.same_wording,
        inArticle: row.in_article,
        servedForm: {
          versionKind: versionKindOf(row.form_kind),
          versionDate: row.portal_order_date,
          sourceUrl: row.source_url,
          // The act's amendment facts are merged in by the usecase.
          amendedAfterPublication: null,
          latestConsolidationDate: null,
          latestConsolidationLoaded: false,
          documentId: formDocumentId(row.form_id),
          caveat:
            row.caveat ?? (row.form_kind === 'consolidation' ? 'unofficial_consolidation' : null),
          portalLabelRaw: row.portal_label_raw,
          portalLabelDate: row.portal_label_date,
        },
      });
    }
    return ok(out);
  },
  ...(provisionPaths !== undefined && {
    confirmPath: async (
      actId: string,
      v: VerifiedUse
    ): Promise<Result<string | null, ApiError>> => {
      const documentId = v.servedForm.documentId ?? null;
      const seq = v.use.provisionSeq;
      if (documentId === null || seq === null) return ok(null);
      const read = await provisionPaths(documentId);
      if (read.isErr()) return err(read.error);
      const o = read.value;
      // The outline's own gate, now: same act, same composition, same serving unit at that
      // ordinal. Anything else (an identity publication, a replaced or restricted unit between
      // the two reads) drops the section rather than mix two publications.
      if (o?.actId !== actId || o.compositionDigest !== v.compositionDigest) return ok(null);
      if (o.unitIds.get(v.ordinal) !== v.use.unitId) return ok(null);
      return ok(o.paths.get(v2ProvisionKey(v.ordinal, seq)) ?? null);
    },
  }),
});
