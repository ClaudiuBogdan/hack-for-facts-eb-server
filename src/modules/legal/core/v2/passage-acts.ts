/**
 * What the passage rule needs to know of the acts a search found: whether indexing is OPEN, whether
 * the act is on sanctions, about single persons or judged strictly. The first is the act page's
 * decision (`decideIndexing`). All are read from the newest version of each act alone: a search asks
 * for up to a hundred acts, and the heavily amended ones have more than a hundred versions. The first
 * two were the same from all versions for each of the 136,310 acts of an open kind on production
 * (2026-12-24). An act whose title lines cannot be read counts as not open.
 */
import { ok, type Result } from 'neverthrow';

import { judgedStrictly, onSanctions, type PassageAct } from './search-passages.js';
import {
  decideIndexing,
  foldDiacritics,
  holdsPersonMarker,
  mastheadText,
  mastheadTitle,
  type LegalActFelul,
} from './seo.js';

import type { LegalActsRepo, LegalRenderRepo } from '../ports.js';
import type { ApiError } from '@/modules/shared/index.js';

export type PassageActs = (
  actIds: readonly string[]
) => Promise<Result<ReadonlyMap<string, PassageAct>, ApiError>>;

/** The title of a decree: appointments, decorations and pardons come as one. */
const DECREE_RE = /^\s*decret/u;

/**
 * An act about single persons: by its group, also when the placement is weak; by a person marker in
 * its title lines, whatever its kind; and a decree whose kind is not certain.
 */
const aboutPersons = (placement: LegalActFelul | undefined, titleLines: string): boolean =>
  placement?.group === 'individual' ||
  holdsPersonMarker(titleLines) ||
  ((placement === undefined || placement.weak || placement.group === 'unplaced') &&
    DECREE_RE.test(foldDiacritics(titleLines)));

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
              const { indexing } = decideIndexing(placement, mastheads);
              return [
                id,
                {
                  open: read && indexing === 'OPEN',
                  sanctions: !read || onSanctions(text),
                  individual: aboutPersons(placement, text),
                  strict: judgedStrictly(text),
                },
              ] as const;
            })
          )
      )
    );
  };
};
