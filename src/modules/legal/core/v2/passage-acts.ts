/**
 * What the passage rule needs to know of the acts a search found: whether indexing is OPEN, and
 * whether the act is on sanctions. The act page's decision (`decideIndexing`), read from the newest
 * version of each act alone: a search asks for up to a hundred acts, and the heavily amended ones have
 * more than a hundred versions. Both answers were the same from all versions for each of the 136,310
 * acts of an open kind on production (2026-12-24). An act whose title lines cannot be read counts as
 * not open.
 */
import { ok, type Result } from 'neverthrow';

import { onSanctions, type PassageAct } from './search-passages.js';
import { decideIndexing, mastheadText, mastheadTitle } from './seo.js';

import type { LegalActsRepo, LegalRenderRepo } from '../ports.js';
import type { ApiError } from '@/modules/shared/index.js';

export type PassageActs = (
  actIds: readonly string[]
) => Promise<Result<ReadonlyMap<string, PassageAct>, ApiError>>;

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
              const { indexing } = decideIndexing(felul.get(id), mastheads);
              return [
                id,
                { open: read && indexing === 'OPEN', sanctions: !read || onSanctions(text) },
              ] as const;
            })
          )
      )
    );
  };
};
