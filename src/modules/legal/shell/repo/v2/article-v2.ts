import { sql, type Kysely } from 'kysely';
import { ok, err, type Result } from 'neverthrow';

import { databaseError, type ApiError, type ProdDatabase } from '@/modules/shared/index.js';

import { makeLegalActsRepoV2 } from './acts-repo-v2.js';
import { makeV2OutlineReader } from './outline-v2.js';
import { makeLegalRenderRepoV2, makeLegalRenderSourceV2, type V2ServedForm } from './render-v2.js';
import { formReadableSql } from './v2-reads.js';
import { legalGenerationToken } from '../../../core/generation-token.js';
import { articleText } from '../../../core/v2/article.js';
import { parseDocumentRef } from '../../../core/v2/forms.js';
import { makePassageActs } from '../../../core/v2/passage-acts.js';
import { makeLegalActsRepo } from '../acts-repo.js';

import type { LegalBridgeGate } from './gate.js';
import type { TldfEnvelope } from '../../../core/tldf/types.js';
import type { LegalOutlineEntry } from '../../../core/types.js';

interface BoundArticle {
  readonly entry: LegalOutlineEntry;
  readonly actId: string;
  readonly text: string;
  readonly generationToken: string;
  readonly edition: V2ServedForm;
}
export type ArticleReader = (
  documentId: string,
  path: string
) => Promise<Result<BoundArticle | null, ApiError>>;

const MAX_RENDER_BYTES = 256 * 1024;

/** The existing outline and render readers must see the same composition,
 * publication and privacy decisions. Keep only the verified public text. */
export const makeV2ArticleReader =
  (db: Kysely<ProdDatabase>, shared: LegalBridgeGate): ArticleReader =>
  async (documentId, path) => {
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
          // No body read for a chunked, illustrated, unbound, unverified or
          // over-budget form. A private nested provision also rules out its parent.
          const anchors = await sql<{
            act_id: string;
            unit_id: string;
            receipt_id: string;
            compiler: string;
            composition_digest: string;
            ordinal: number;
            chars: number;
          }>`
    select f.act_id::text, u.unit_id::text, gate.receipt_id::text, u.compiler_version as compiler, gate.composition_digest, c.ordinal, ur.char_end as chars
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
      and ur.chunk_seq=0 and ur.char_start=0 and octet_length(ur.body)<=${MAX_RENDER_BYTES}
      and not exists (select 1 from legal_v2.unit_assets x where x.unit_id=u.unit_id)
      and not exists (select 1 from legal_v2.unit_provisions p where p.unit_id=u.unit_id and p.privacy_class is distinct from 'public')
    limit 2`.execute(trx);
          const anchor = anchors.rows[0];
          if (anchor === undefined || anchors.rows.length !== 1) return ok(null);

          const gate = { read: () => Promise.resolve(legacyView) };
          const acts = makeLegalActsRepoV2({ db: trx, legacy: makeLegalActsRepo(trx, gate), gate });
          const eligibility = makePassageActs(acts, makeLegalRenderRepoV2(trx));
          if (eligibility === undefined) return ok(null);
          const result = await eligibility([anchor.act_id]);
          if (result.isErr()) return err(result.error);
          const act = result.value.get(anchor.act_id);
          if (act?.open !== true || act.individual || act.sanctions || act.aid) return ok(null);
          const outline = makeV2OutlineReader(trx);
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
          const text = articleText(e, body, act);
          return ok(
            text === null
              ? null
              : { entry: e, actId: anchor.act_id, text, generationToken: token, edition }
          );
        });
    } catch (cause) {
      return err(databaseError('Public article could not be verified', cause));
    }
  };
