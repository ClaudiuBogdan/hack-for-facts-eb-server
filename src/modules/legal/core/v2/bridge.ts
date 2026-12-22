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
 * The status has a second source: the whole-act repeals read from held texts
 * (LEG-N168). A repeal in effect wins over the bridged status. Once a repeal set
 * is published, an act with neither is stated as `necunoscut`.
 */

import type { LegalAct, LegalActStatus } from '../types.js';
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
}

/** The old corpus's facts for one act (`legal.acts`), when it holds the act. */
export interface V2LegacyFacts {
  readonly status: LegalActStatus;
  readonly statusEvidence: Record<string, unknown>;
  readonly entryIntoForce: IsoDate | null;
  readonly inDegree: number;
}

/** What the current repeal set says about one act. */
export interface V2RepealFacts {
  /** A repeal set is current: without a status the act is "not known", not null. */
  readonly read: boolean;
  /** The repeal in effect, or null. The repealing act is null when it is not public. */
  readonly repeal: {
    readonly effectiveDate: IsoDate;
    readonly repealingActId: string | null;
  } | null;
}

const NO_REPEALS: V2RepealFacts = { read: false, repeal: null };

const repealEvidence = (repeal: NonNullable<V2RepealFacts['repeal']>): Record<string, unknown> => ({
  signal: 'held_text',
  effective_date: repeal.effectiveDate,
  abrogated_by: repeal.repealingActId === null ? [] : [Number(repeal.repealingActId)],
});

/** The bridged fields of an act whose status comes from a repeal instead. */
const BRIDGED_WITHOUT_STATUS: readonly string[] = V2_BRIDGED_ACT_FIELDS.filter(
  (field) => field !== 'status' && field !== 'statusEvidence'
);

/**
 * One `LegalAct` from a v2 identity, the bridged facts and the repeals. Without
 * facts the internal placeholders (`necunoscut`, `{}`, 0) keep the internal
 * consumers total; the output surfaces read `bridged === false` and
 * `statusStated === false` and answer null.
 */
export const mergeBridgedAct = (
  identity: V2ActIdentity,
  facts: V2LegacyFacts | null,
  canonicalDocumentId: string | null = null,
  { read, repeal }: V2RepealFacts = NO_REPEALS
): LegalAct => ({
  actId: identity.actId,
  actNaturalKey: identity.actNaturalKey,
  actType: identity.actType,
  actNumber: identity.actNumber,
  actYear: identity.actYear,
  issuerSlug: identity.issuerSlug,
  canonicalDocumentId,
  displayCitation: identity.displayCitation,
  status: repeal !== null ? 'abrogat' : (facts?.status ?? 'necunoscut'),
  statusEvidence: repeal !== null ? repealEvidence(repeal) : (facts?.statusEvidence ?? {}),
  statusStated: facts !== null || read,
  entryIntoForce: facts?.entryIntoForce ?? null,
  inDegree: facts?.inDegree ?? 0,
  bridged: facts !== null,
  bridgedFields:
    facts === null ? [] : repeal !== null ? BRIDGED_WITHOUT_STATUS : V2_BRIDGED_ACT_FIELDS,
  ended: identity.ended,
});

/** A bridged scalar as GraphQL serves it: null when the act was not bridged. */
export const bridgedOrNull = <T>(act: Pick<LegalAct, 'bridged'>, value: T): T | null =>
  act.bridged === false ? null : value;

/** The status or its evidence as an output surface serves it: null when nothing states it. */
export const statedOrNull = <T>(act: Pick<LegalAct, 'statusStated'>, value: T): T | null =>
  act.statusStated === false ? null : value;

/**
 * An act (or act card) as an output surface states it: for an act the old
 * corpus lacks, every bridged fact is null, never `{}` or 0 asserted as a fact;
 * its status is null unless a repeal set states it (MCP items and summaries use
 * this; GraphQL resolves the same through its field resolvers).
 */
export const exposeBridged = (act: LegalAct): Record<string, unknown> => {
  const copy: Record<string, unknown> = { ...(act as object) };
  copy['status'] = statedOrNull(act, act.status);
  copy['statusEvidence'] = statedOrNull(act, act.statusEvidence);
  if (act.bridged !== false) return copy;
  copy['inDegree'] = null;
  copy['entryIntoForce'] = null;
  if ('amendedAfterPublication' in copy) copy['amendedAfterPublication'] = null;
  return copy;
};
