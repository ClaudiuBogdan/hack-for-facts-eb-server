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
 * held texts say comes before it (held-status.ts). And the old record of an act
 * that holds several acts under one number reads as absent (several-acts.ts).
 */

import { sql, type RawBuilder, type SqlBool } from 'kysely';

/** True when the act id expression names a public legal_v2 act. */
export type LegalActGate = (actId: RawBuilder<unknown>) => RawBuilder<SqlBool>;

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

/**
 * A day the old corpus gives for an act, or null when it is the day of one of the act's
 * republications (LEG-HBCZ). The old corpus copied the day of the text it held, and a republication
 * brings nothing into force: the act applied long before. No other day is served instead, for none
 * is known. No text held on 2026-12-25 says that a law starts with its republication.
 */
const unlessRepublished = (actId: string, day: string): RawBuilder<string | null> =>
  sql<string | null>`case when exists (select 1 from legal_v2.forms rf
      where rf.act_id = ${sql.ref(actId)} and rf.form_kind = 'republication' and not rf.ended
        and rf.privacy_class = 'public' and rf.gazette_date_reported = ${sql.ref(day)})
      then null else ${sql.ref(day)} end`;

/** The day a `legal.acts` row came into force, as the v2 source states it. */
export const oldEntryDay = (acts: 'l' | 'sa'): RawBuilder<string | null> =>
  unlessRepublished(`${acts}.act_id`, `${acts}.entry_into_force`);

/**
 * The day of a `legal.act_status_events` row aliased `e`, as the v2 source states it. A Portal event
 * carries the start day of the act that makes the change; the Gazette's events have days of their own.
 */
export const oldEventDay: RawBuilder<string | null> = sql<string | null>`case
  when e.event_source = 'portal' then ${unlessRepublished('e.source_act_id', 'e.effective_date')}
  else e.effective_date end`;

/** How the v2 source states an act's status and its total repeals, for one query. */
export interface StatedStatus {
  /** Joins what the texts say about the act as `held` (held-status.ts); `of` and `event` read it. */
  readonly join: (actId: RawBuilder<unknown>) => RawBuilder<unknown>;
  readonly of: (acts: 'a' | 'l') => RawBuilder<string>;
  readonly event: (events: 'e') => RawBuilder<SqlBool>;
  /** The relation of a reference between two acts, where the old corpus takes a rejection or a promulgation for a repeal. */
  readonly relation: (
    relation: RawBuilder<unknown>,
    sourceActId: RawBuilder<unknown>,
    targetActId: RawBuilder<unknown>
  ) => RawBuilder<string>;
}

/** What one query may read of the old corpus. */
export interface BridgeRead {
  /** True when the act id names a public legal_v2 act whose old record holds one act. */
  readonly act: LegalActGate;
  /** The same of the act an old document belongs to. */
  readonly document: (documentId: RawBuilder<unknown>) => RawBuilder<SqlBool>;
  /**
   * True when an old document belongs to a public act, its record mixed or not. For
   * counts of what an act's documents cite: the citing document is known either way.
   */
  readonly publicDocument: (documentId: RawBuilder<unknown>) => RawBuilder<SqlBool>;
  /** True when the act's old record holds several acts, so nothing is read from it. */
  readonly several: LegalActGate;
  /** Joins the act's old record as `alias`; absent when it holds several acts. */
  readonly oldAct: (alias: 'a' | 'l', actId: RawBuilder<unknown>) => RawBuilder<unknown>;
  readonly stated: StatedStatus;
}

/**
 * The bridge from the old corpus (makeV2BridgeGate). Every query that serves a bridged
 * fact asks for a `BridgeRead` and applies it.
 */
export interface LegalBridgeGate {
  readonly read: () => Promise<BridgeRead>;
}

/** `expr is null or visible(expr)`: an optional act reference. */
export const optionalActVisible = (
  gate: LegalActGate,
  actId: RawBuilder<unknown>
): RawBuilder<SqlBool> => sql<SqlBool>`(${actId} is null or ${gate(actId)})`;
