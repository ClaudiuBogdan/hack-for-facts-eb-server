import { sql, type Kysely } from 'kysely';
import { ok, err, type Result } from 'neverthrow';

import { databaseError, type ApiError, type ProdDatabase } from '@/modules/shared/index.js';

import { makeLegalActsRepoV2 } from './acts-repo-v2.js';
import { makeV2OutlineReader } from './outline-v2.js';
import { makeLegalRenderRepoV2, makeLegalRenderSourceV2, type V2ServedForm } from './render-v2.js';
import { BOUND_COMPONENT_SOURCE_SQL, formReadableSql } from './v2-reads.js';
import { legalGenerationToken } from '../../../core/generation-token.js';
import { readArticle, type ArticleReading } from '../../../core/v2/article.js';
import { parseDocumentRef, versionKindOf } from '../../../core/v2/forms.js';
import { soleArticlePath, v2ProvisionKey } from '../../../core/v2/outline.js';
import { makePassageActs } from '../../../core/v2/passage-acts.js';
import { makeLegalActsRepo } from '../acts-repo.js';

import type { LegalBridgeGate } from './gate.js';
import type { TldfEnvelope } from '../../../core/tldf/types.js';
import type { LegalOutlineEntry } from '../../../core/types.js';

interface BoundArticle extends ArticleReading {
  readonly entry: LegalOutlineEntry;
  readonly paragraph?: LegalOutlineEntry;
  readonly actId: string;
  readonly generationToken: string;
  readonly edition: V2ServedForm;
}
interface ParagraphLocation {
  readonly entry: LegalOutlineEntry;
  readonly paragraph: LegalOutlineEntry;
  readonly actId: string;
  readonly edition?: Omit<V2ServedForm, 'portalLabelRaw'>;
}

export interface ExpectedArticle {
  readonly actId: string;
  readonly articleNumber: string;
}
export type ArticleReader = (
  documentId: string,
  path: string,
  paragraphNumber?: string,
  expected?: ExpectedArticle,
  mode?: 'location' | 'text'
) => Promise<Result<BoundArticle | ParagraphLocation | null, ApiError>>;

const MAX_RENDER_BYTES = 256 * 1024;

// A historical capture may still serve the reader after its URL has moved on.
// Only offer the stored public URL of the latest matching whole-page capture.
const portalPage = sql`(
  select s.requested_url from legal_v2.form_sources s
  where ${BOUND_COMPONENT_SOURCE_SQL} and s.is_latest and s.act_id=f.act_id
    and s.route='afis' and u.route=s.route and u.page_id=s.page_id
    and s.page_id ~ '^[1-9][0-9]{0,17}$'
    and s.body_sha256 ~ '^[0-9a-f]{64}$' and s.body_sha256=u.body_sha256
    and s.requested_url='https://legislatie.just.ro/Public/DetaliiDocumentAfis/' || s.page_id
    and u.requested_url=s.requested_url
    and (s.final_url is null or s.final_url=s.requested_url)
    and (u.final_url is null or u.final_url=s.requested_url)
)`;

/** The existing outline and render readers must see the same composition,
 * publication and privacy decisions. Keep only the verified public text. */
export const makeV2ArticleReader =
  (db: Kysely<ProdDatabase>, shared: LegalBridgeGate): ArticleReader =>
  async (documentId, path, paragraphNumber, expected, mode = 'text') => {
    const ref = parseDocumentRef(documentId);
    if (ref.kind !== 'form' || path.length > 512) return ok(null);
    try {
      // Share the corpus-wide legacy checks. A cold read cannot wait for the
      // same pool connection as an already-open article snapshot.
      const legacyView = await shared.read();
      return await db
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute(async (trx) => {
          await sql`set transaction read only`.execute(trx);
          // Only a public outline can supply a position. The excerpt reader
          // has a separate byte ceiling and never runs on oversized forms.
          // A private nested provision rules out even a paragraph link.
          const anchors = await sql<{
            act_id: string;
            unit_id: string;
            receipt_id: string;
            compiler: string;
            composition_digest: string;
            ordinal: number;
            chars: number;
            text_fits: boolean;
            form_kind: string;
            portal_order_date: string | null;
            portal_label_date: string | null;
            caveat: string | null;
            source_url: string | null;
          }>`
    select f.act_id::text, u.unit_id::text, gate.receipt_id::text, u.compiler_version as compiler, gate.composition_digest, c.ordinal, ur.char_end as chars,
           f.form_kind, f.portal_order_date::text, f.portal_label_date::text, f.caveat,
           ${mode === 'text' && paragraphNumber !== undefined ? portalPage : sql`null`} as source_url,
           octet_length(ur.body)<=${MAX_RENDER_BYTES} as text_fits
    from legal_v2.forms f
    join legal_v2.acts a on a.act_id=f.act_id and a.privacy_class='public'
    cross join lateral (${formReadableSql(true)}) gate
    join legal_v2.package_receipts r on r.receipt_id=gate.receipt_id and r.privacy_class='public'
    join legal_v2.form_components c on c.form_id=f.form_id and c.privacy_class='public' and c.slot='whole'
    join legal_v2.text_units u on u.unit_id=c.unit_id and u.privacy_class='public'
    join legal_v2.unit_render ur on ur.unit_id=u.unit_id and ur.privacy_class='public'
    where f.form_id=${ref.formId}::bigint and f.privacy_class='public'
      and gate.readable and gate.public_chunks=1 and gate.composition_digest is not null
      and u.render_state='structured' and cardinality(u.fidelity_flags)=0
      and ur.chunk_seq=0 and ur.char_start=0
      and not exists (select 1 from legal_v2.unit_assets x where x.unit_id=u.unit_id)
      and not exists (select 1 from legal_v2.unit_provisions p where p.unit_id=u.unit_id and p.privacy_class is distinct from 'public')
    limit 2`.execute(trx);
          const anchor = anchors.rows[0];
          if (anchor === undefined || anchors.rows.length !== 1) return ok(null);
          const locationOnly = mode === 'location' || !anchor.text_fits;
          if (locationOnly && paragraphNumber === undefined) return ok(null);

          const gate = { read: () => Promise.resolve(legacyView) };
          const acts = makeLegalActsRepoV2({ db: trx, legacy: makeLegalActsRepo(trx, gate), gate });
          const eligibility = makePassageActs(acts, makeLegalRenderRepoV2(trx));
          if (eligibility === undefined) return ok(null);
          const result = await eligibility([anchor.act_id]);
          if (result.isErr()) return err(result.error);
          const act = result.value.get(anchor.act_id);
          if (act?.open !== true || act.individual || act.sanctions || act.aid) return ok(null);
          const outline = makeV2OutlineReader(
            trx,
            paragraphNumber === undefined ? undefined : 'single-unit-anchors'
          );
          const entry = await outline.repo.entryByPath(documentId, path);
          if (entry.isErr()) return err(entry.error);
          const e = entry.value;
          if (
            e?.documentId !== documentId ||
            e.path !== path ||
            e.nodeKind !== 'articol' ||
            e.orderIndex < 0
          )
            return ok(null);
          if (expected !== undefined) {
            // The first lookup predates this snapshot. Recheck both the act
            // and uniqueness inside the same transaction as the excerpt.
            if (anchor.act_id !== expected.actId || e.numberKey !== expected.articleNumber)
              return ok(null);
            const located = await outline.articleLocations(documentId, expected.articleNumber);
            if (located.isErr()) return err(located.error);
            if (located.value?.actId !== anchor.act_id || soleArticlePath(located.value) !== path)
              return ok(null);
          }
          const paths = await outline.provisionPaths(documentId);
          if (paths.isErr()) return err(paths.error);
          const keys = paths.value;
          if (
            keys?.actId !== anchor.act_id ||
            keys.compositionDigest !== anchor.composition_digest ||
            keys.unitIds.size !== 1 ||
            keys.unitIds.get(anchor.ordinal) !== anchor.unit_id ||
            [...keys.paths.values()].filter((p) => p === path).length !== 1
          )
            return ok(null);

          let paragraph: LegalOutlineEntry | undefined;
          if (paragraphNumber !== undefined) {
            // Check the source hierarchy, not just text containment. Addresses
            // belong to one unit and the render and outline share this snapshot.
            const children = await sql<{ parent_seq: number; provision_seq: number }>`
              select p.parent_seq,p.provision_seq
              from legal_v2.unit_provisions a
              join legal_v2.unit_provisions p on p.unit_id=a.unit_id and p.parent_seq=a.provision_seq
              where a.unit_id=${anchor.unit_id}::bigint
                and a.kind='articol' and p.kind='alineat'
                and a.privacy_class='public' and p.privacy_class='public'
                and a.char_start=${e.charStart} and a.char_end=${e.charEnd}
                and p.address=a.address || '/alin:' || ${paragraphNumber}
              limit 2`.execute(trx);
            const child = children.rows[0];
            if (
              children.rows.length !== 1 ||
              child === undefined ||
              keys.paths.get(v2ProvisionKey(anchor.ordinal, child.parent_seq)) !== path
            )
              return ok(null);
            const childPath = keys.paths.get(v2ProvisionKey(anchor.ordinal, child.provision_seq));
            if (
              childPath === undefined ||
              [...keys.paths.values()].filter((p) => p === childPath).length !== 1
            )
              return ok(null);
            const found = await outline.repo.entryByPath(documentId, childPath);
            if (found.isErr()) return err(found.error);
            const p = found.value;
            if (
              p?.documentId !== documentId ||
              p.path !== childPath ||
              p.nodeKind !== 'alineat' ||
              p.numberStatus !== 'parsed' ||
              p.numberKey !== paragraphNumber ||
              e.numberStatus !== 'parsed' ||
              e.numberKey === null ||
              p.charStart === null ||
              p.charEnd === null ||
              e.charStart === null ||
              e.charEnd === null ||
              p.charStart < e.charStart ||
              p.charEnd > e.charEnd ||
              p.charEnd <= p.charStart
            )
              return ok(null);
            paragraph = p;
          }
          const location: ParagraphLocation | null =
            paragraph === undefined
              ? null
              : {
                  entry: e,
                  paragraph,
                  actId: anchor.act_id,
                  ...(anchor.source_url !== null && {
                    edition: {
                      documentId,
                      versionKind: versionKindOf(anchor.form_kind),
                      versionDate: anchor.portal_order_date,
                      portalLabelDate: anchor.portal_label_date,
                      caveat:
                        anchor.caveat ??
                        (anchor.form_kind === 'consolidation' ? 'unofficial_consolidation' : null),
                      sourceUrl: anchor.source_url,
                    },
                  }),
                };
          if (locationOnly) return ok(location);

          const read = await makeLegalRenderSourceV2(trx).read(documentId, 0);
          if (read.isErr()) return 'reason' in read.error ? ok(null) : err(read.error);
          const payload = read.value;
          const { info } = payload;
          if (
            payload.kind !== 'envelope' ||
            payload.tldf['offset_unit'] !== 'utf16_code_unit' ||
            payload.chunkIndex !== 0 ||
            info.chunkCount !== 1 ||
            info.documentId !== documentId ||
            info.runId !== anchor.receipt_id ||
            info.compilerVersion !== anchor.compiler ||
            info.compilerVersion === ''
          )
            return ok(null);
          const token = legalGenerationToken(info);
          // These two values originate exclusively in the typed v2 converter above.
          const body = payload.tldf as unknown as TldfEnvelope;
          const edition = payload.extraMeta?.['servedForm'] as V2ServedForm | undefined;
          if (
            token === '' ||
            edition?.documentId !== documentId ||
            body.text_sha256 !== info.textSha256 ||
            body.accounting.emitted_chars + body.accounting.separator_chars !== anchor.chars
          )
            return ok(null);
          const reading = readArticle(e, body, act, paragraph);
          return ok(
            reading === null
              ? location
              : {
                  entry: e,
                  ...(paragraph !== undefined && { paragraph }),
                  actId: anchor.act_id,
                  ...reading,
                  generationToken: token,
                  edition,
                }
          );
        });
    } catch (cause) {
      return err(databaseError('Public article could not be verified', cause));
    }
  };
