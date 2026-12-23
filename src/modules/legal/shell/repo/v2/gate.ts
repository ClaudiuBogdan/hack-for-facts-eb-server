/**
 * The bridge's privacy gate (LEGAL_SOURCE=v2). Everything the v2 source reads
 * from the old `legal` corpus is gated on legal_v2: an act is visible only when
 * its legal_v2 row is public, so a restricted act never appears on EITHER end
 * of a bridged fact (an event's act and its acting act, a reference's citing
 * and cited acts, an anchor's source, a vocabulary count). The predicates go
 * into the WHERE of the bridged statement, before counting or paging.
 *
 * `legal.acts`, `act_documents`, `act_references` and `document_summaries`
 * carry no `privacy_class` of their own; `act_status_events` and
 * `document_link_edges` do, and the legacy repos already filter those rows.
 * A bridged title or summary is additionally withheld when the old document's
 * own render rows are not all public.
 *
 * It also says how the old corpus's status is stated (`oldStatus`); what the
 * held texts say comes before it (held-status.ts).
 */

import { sql, type RawBuilder, type SqlBool } from 'kysely';

/** True when the act id expression names a public legal_v2 act. */
export type LegalActGate = (actId: RawBuilder<unknown>) => RawBuilder<SqlBool>;

export const v2ActVisible: LegalActGate = (actId) =>
  sql<SqlBool>`exists (select 1 from legal_v2.acts gv
                        where gv.act_id = ${actId} and gv.privacy_class = 'public')`;

/** True when an old document id belongs to a public legal_v2 act. */
export const v2DocumentVisible = (documentId: RawBuilder<unknown>): RawBuilder<SqlBool> =>
  sql<SqlBool>`exists (select 1 from legal.act_documents gd
                        join legal_v2.acts gv on gv.act_id = gd.act_id and gv.privacy_class = 'public'
                        where gd.document_id = ${documentId})`;

/** True when an old document's render rows are all public (or it has none). */
export const legacyDocumentRenderPublic = (documentId: RawBuilder<unknown>): RawBuilder<SqlBool> =>
  sql<SqlBool>`not exists (select 1 from legal.document_render gr
                            where gr.document_id = ${documentId} and gr.privacy_class <> 'public')`;

/**
 * The old corpus calls an act repealed on two grounds: the Portal's own mark on
 * the act's page (signal `marker`), or only a link from a later act (`edge`).
 * A link does not tell a repealed article from a repealed act: of the 554 acts
 * without the mark, at least 184 were repealed only in part (read in the texts,
 * 2026-12-22). `version` is no mark either: it says the act was republished.
 */
export const linkOnlyRepeal = (acts: 'a' | 'l'): RawBuilder<SqlBool> =>
  sql<SqlBool>`(${sql.ref(`${acts}.status`)} = 'abrogat'
    and not coalesce(${sql.ref(`${acts}.status_evidence`)} -> 'signals' @> '["marker"]'::jsonb, false))`;

/** The status of a `legal.acts` row as the v2 source states it: such a repeal is not known. */
export const oldStatus = (acts: 'a' | 'l'): RawBuilder<string> =>
  sql<string>`case when ${linkOnlyRepeal(acts)} then 'necunoscut' else ${sql.ref(`${acts}.status`)} end`;

/** How the v2 source states an act's status and its total repeals, for one query. */
export interface StatedStatus {
  /** Joins what the texts say about the act as `held` (held-status.ts); `of` and `event` read it. */
  readonly join: (actId: RawBuilder<unknown>) => RawBuilder<unknown>;
  readonly of: (acts: 'a' | 'l') => RawBuilder<string>;
  readonly event: (events: 'e') => RawBuilder<SqlBool>;
}

/** The gates a legacy repo applies when it serves the v2 bridge (makeV2BridgeGate). */
export interface LegalBridgeGate {
  readonly act: LegalActGate;
  readonly document: (documentId: RawBuilder<unknown>) => RawBuilder<SqlBool>;
  readonly status: () => Promise<StatedStatus>;
}

/** `expr is null or visible(expr)`: an optional act reference. */
export const optionalActVisible = (
  gate: LegalActGate,
  actId: RawBuilder<unknown>
): RawBuilder<SqlBool> => sql<SqlBool>`(${actId} is null or ${gate(actId)})`;
