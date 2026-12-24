/**
 * What the passage rule needs to know of the acts a search found: whether indexing is OPEN, whether
 * the act is on sanctions, and whether it is about single persons. The act page's decision
 * (`decideIndexing`), read from the newest version of each act alone: a search asks for up to a hundred
 * acts, and the heavily amended ones have more than a hundred versions. Both answers were the same from all versions for each of the 136,310
 * acts of an open kind on production (2026-12-24). An act whose title lines cannot be read counts as
 * not open.
 */
import { ok, type Result } from 'neverthrow';

import { onSanctions, type PassageAct } from './search-passages.js';
import { decideIndexing, foldDiacritics, mastheadText, mastheadTitle } from './seo.js';

import type { LegalActsRepo, LegalRenderRepo } from '../ports.js';
import type { ApiError } from '@/modules/shared/index.js';

export type PassageActs = (
  actIds: readonly string[]
) => Promise<Result<ReadonlyMap<string, PassageAct>, ApiError>>;

/** The title of a decree: appointments, decorations and pardons come as one. */
const DECREE_RE = /^\s*decret/u;

/** Undefined when the source has neither read (the legacy one): then no act is known. */
export const makePassageActs = (
  acts: Pick<LegalActsRepo, 'felulForActs'>,
  render: Pick<LegalRenderRepo, 'mastheadsForActs'>
): PassageActs | undefined => {
  const { felulForActs } = acts;
  const { mastheadsForActs } = render;
  if (felulForActs === undefined || mastheadsForActs === undefined) return undefined;
  return async (actIds) => {
    if (actIds.length === 0) return ok(new Map());
    const [placed, heads] = await Promise.all([
      felulForActs(actIds),
      mastheadsForActs(actIds, { newestOnly: true }),
    ]);
    return placed.andThen((felul) =>
      heads.map(
        (byAct) =>
          new Map(
            actIds.map((id) => {
              const mastheads = [...(byAct.get(id)?.values() ?? [])];
              const text = mastheads.map((m) => `${mastheadTitle(m)} ${mastheadText(m)}`).join(' ');
              const read = text.trim() !== '';
              const placement = felul.get(id);
              const { indexing, reason } = decideIndexing(placement, mastheads);
              return [
                id,
                {
                  open: read && indexing === 'OPEN',
                  sanctions: !read || onSanctions(text),
                  // by its group, so that a weak placement counts too; a decree waits for its kind
                  individual:
                    placement?.group === 'individual' ||
                    (placement === undefined && DECREE_RE.test(foldDiacritics(text))) ||
                    reason === 'PERSON_MARKER',
                },
              ] as const;
            })
          )
      )
    );
  };
};
