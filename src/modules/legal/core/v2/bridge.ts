/**
 * The bridge: legal_v2 identity + the old `legal` corpus's facts (pure).
 *
 * legal_v2 serves identity, forms and text. What it does not rebuild yet
 * (status, its evidence, in-degree, links in and out, anchors, timeline, the
 * changes feed, the AI summary with its domains and category, the title) is
 * read from `legal.*` by act_id — the two schemas share act ids — and labelled
 * as such in `bridgedFields`. An act that `legal` does not hold has NO bridged
 * facts: the scalars are null on the GraphQL surface (`bridged: false`), never
 * a guessed default.
 *
 * The status has a second source: what the held texts say (V2HeldStatus). It
 * wins over the bridged status. An act with neither has no status (null).
 */

import { everydayName } from './law-names.js';

import type { LegalAct, LegalActStatus, LegalActWithheldReason } from '../types.js';
import type { IsoDate } from '@/modules/shared/index.js';

/** Every field the v2 source reads from the old corpus when the act is there. */
export const V2_BRIDGED_ACT_FIELDS: readonly string[] = [
  'status',
  'statusEvidence',
  'inDegree',
  'entryIntoForce',
  'amendedAfterPublication',
  'links',
  'incomingAnchors',
  'timeline',
  'summary',
  'domains',
  'categories',
  'title',
];

/** A legal_v2.acts row (public), as the v2 repo reads it. */
export interface V2ActIdentity {
  readonly actId: string;
  readonly actNaturalKey: string;
  readonly actType: string;
  readonly actNumber: string | null;
  readonly actYear: number | null;
  readonly issuerSlug: string | null;
  readonly displayCitation: string;
  readonly ended: boolean;
  readonly withheldReason?: LegalActWithheldReason;
}

/** The old corpus's facts for one act (`legal.acts`), when it holds the act. */
export interface V2LegacyFacts {
  readonly status: LegalActStatus;
  /** False when the old corpus itself had not evaluated the status. */
  readonly statusStated: boolean;
  readonly statusEvidence: Record<string, unknown>;
  readonly entryIntoForce: IsoDate | null;
  readonly inDegree: number;
}

/** What the held texts say about one act's status (shell/repo/v2/held-status.ts). */
export interface V2HeldStatus {
  /** As of today: `abrogat` once the day of the repeal has come. */
  readonly status: LegalActStatus;
  /** `held_text`: read by the repeal rule; `reviewed_text`: read by reviewers. */
  readonly signal: string;
  /** The first day without the act, possibly ahead; null when no whole repeal is known. */
  readonly repealedFrom: IsoDate | null;
  /** The act that repeals it, in whole or in part, or rejects it; null when none or not public. */
  readonly byActId: string | null;
  /** `byActId` rejected this ordinance: it is out of force, which is no repeal (usecases.ts, `rejectingLaw`). */
  readonly rejected: boolean;
}

const heldEvidence = (held: V2HeldStatus): Record<string, unknown> => ({
  signal: held.signal,
  ...(held.rejected
    ? { rejected_by: held.byActId === null ? [] : [Number(held.byActId)] }
    : held.status === 'abrogat'
      ? {
          effective_date: held.repealedFrom,
          abrogated_by: held.byActId === null ? [] : [Number(held.byActId)],
        }
      : held.repealedFrom !== null && {
          repealed_from: held.repealedFrom,
          ...(held.byActId !== null && { repealed_by: [Number(held.byActId)] }),
        }),
});

/** The bridged fields of an act whose status the held texts give. */
const BRIDGED_WITHOUT_STATUS: readonly string[] = V2_BRIDGED_ACT_FIELDS.filter(
  (field) => field !== 'status' && field !== 'statusEvidence'
);

/**
 * One `LegalAct` from a v2 identity, the bridged facts and the held status. Without
 * facts the internal placeholders (`necunoscut`, `{}`, 0) keep the internal
 * consumers total; the output surfaces read `bridged === false` and
 * `statusStated === false` and answer null.
 */
export const mergeBridgedAct = (
  identity: V2ActIdentity,
  facts: V2LegacyFacts | null,
  canonicalDocumentId: string | null = null,
  held: V2HeldStatus | null = null
): LegalAct => ({
  actId: identity.actId,
  ...everydayName(identity),
  actNaturalKey: identity.actNaturalKey,
  actType: identity.actType,
  actNumber: identity.actNumber,
  actYear: identity.actYear,
  issuerSlug: identity.issuerSlug,
  canonicalDocumentId,
  displayCitation: identity.displayCitation,
  status: held?.status ?? facts?.status ?? 'necunoscut',
  statusEvidence: held !== null ? heldEvidence(held) : (facts?.statusEvidence ?? {}),
  entryIntoForce: facts?.entryIntoForce ?? null,
  inDegree: facts?.inDegree ?? 0,
  bridged: facts !== null,
  statusStated: held !== null || (facts?.statusStated ?? false),
  bridgedFields:
    facts === null ? [] : held !== null ? BRIDGED_WITHOUT_STATUS : V2_BRIDGED_ACT_FIELDS,
  ended: identity.ended,
  ...(identity.withheldReason !== undefined && { withheldReason: identity.withheldReason }),
});

/** What a reader is told instead of the withheld facts (owner, 2026-12-23). */
export const SEVERAL_ACTS_NOTE =
  'Sub acest număr sunt mai multe acte diferite. Le separăm; până atunci nu afișăm un rezumat.';

/** Why the previous corpus says nothing of an act (`bridged` is false), for an assistant's tool. */
export const unknownWhy = (act: LegalAct): string =>
  act.withheldReason === undefined
    ? 'the act is not in the previous corpus'
    : SEVERAL_ACTS_NOTE.replace(/\.$/u, '');

/** A bridged scalar as GraphQL serves it: null when the act was not bridged. */
export const bridgedOrNull = <T>(act: Pick<LegalAct, 'bridged'>, value: T): T | null =>
  act.bridged === false ? null : value;

/** The status as an output surface serves it: null when nothing evaluated the act. */
export const statusOrNull = <T>(act: Pick<LegalAct, 'statusStated'>, status: T): T | null =>
  act.statusStated === false ? null : status;

/** The status evidence: null when neither the held texts nor the old corpus hold any. */
export const evidenceOrNull = <T>(
  act: Pick<LegalAct, 'bridged' | 'statusStated'>,
  evidence: T
): T | null => (act.bridged === false && act.statusStated === false ? null : evidence);

/**
 * An act (or act card) as an output surface states it: for an act the old
 * corpus lacks, every bridged fact is null, never `{}` or 0 asserted as a fact;
 * its status is null unless the held texts state it (MCP items and summaries use
 * this; GraphQL resolves the same through its field resolvers).
 */
export const exposeBridged = (act: LegalAct): Record<string, unknown> => {
  const copy: Record<string, unknown> = { ...(act as object) };
  copy['status'] = statusOrNull(act, act.status);
  copy['statusEvidence'] = evidenceOrNull(act, act.statusEvidence);
  if (act.bridged !== false) return copy;
  copy['inDegree'] = null;
  copy['entryIntoForce'] = null;
  if ('amendedAfterPublication' in copy) copy['amendedAfterPublication'] = null;
  return copy;
};
