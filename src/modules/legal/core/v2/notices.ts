/**
 * The act notices a reader is shown (owner, 2026-11-29: public with warnings; legal_v2.act_notice). The repository
 * returns every notice of the published set that still names a page the act serves publicly; this decides which of
 * them a response shows, with the same newerNotAvailable count that response shows (one read per node, so a reader
 * never sees the count and a newer_version_not_served notice for the same thing, nor neither).
 */
import type { LegalActNotice } from '../types.js';
import type { IsoDate } from '@/modules/shared/index.js';

/**
 * The notices shown beside a newerNotAvailable count: newer_version_not_served only when the count is exactly 0
 * (that field already warns of a newer form we hold without text; a null count is not 0).
 */
export const noticesShown = (
  notices: readonly LegalActNotice[] | undefined,
  newerNotAvailable: number | null | undefined
): LegalActNotice[] =>
  (notices ?? []).filter((n) => n.kind !== 'newer_version_not_served' || newerNotAvailable === 0);

/**
 * Drops a newer_version_not_served notice once the act serves a readable form dated on or after the date the
 * notice names: the newer version is served since (Sol's review of 992021de8, finding 5).
 */
export const noticesStillNewer = (
  notices: readonly LegalActNotice[],
  newestReadableDate: IsoDate | null
): LegalActNotice[] =>
  notices.filter(
    (n) =>
      n.kind !== 'newer_version_not_served' ||
      n.newestListedDate === null ||
      newestReadableDate === null ||
      newestReadableDate < n.newestListedDate
  );
