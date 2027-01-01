/**
 * Shared Kernel — a search by name, for a name that is served masked.
 *
 * Such a name is found in full or by its tax code. In full: the search has the
 * words that the mask hides in the name, all of them and no other. Their order,
 * case, accents and hyphens make no difference, and the words that the mask
 * leaves whole need not be typed.
 */

import { createHash } from 'node:crypto';

import { taxCodeOf } from './filters/second-try.js';
import { hiddenPersonWords } from './person-name-mask.js';

/** One spelling: no accent, no case; whatever is no letter separates words. */
const foldedWords = (text: string): readonly string[] =>
  text
    .normalize('NFKD')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .match(/\p{L}+/gu) ?? [];

/**
 * The words of a full name that a search has to name, in one order; empty when it has none: no word
 * is hidden, or the source itself writes a star. A repeated word counts as often as it stands there,
 * and an initial only beside fewer than two longer words.
 */
export const personNameWords = (name: string): readonly string[] => {
  if (name.includes('*')) return [];
  const words = hiddenPersonWords(name).flatMap(foldedWords);
  const longer = words.filter((word) => word.length > 1);
  return [...(longer.length < 2 ? words : longer)].sort();
};

/** Whether the search is for this one: it has the whole name, or the tax code. */
export const asksForPerson = (q: string, code: string | null, name: string): boolean => {
  if (code !== null && taxCodeOf(q) === code) return true;
  const words = personNameWords(name).join(' ');
  return words !== '' && words === personNameWords(q).join(' ');
};

/** The form of `personNameKey`. The search index says which one it holds. */
export const PERSON_NAME_KEY_VERSION = 1;

/** The words of a full name as the search index holds them; null when it has none. */
export const personNameKey = (name: string): string | null => {
  const words = personNameWords(name);
  if (words.length === 0) return null;
  const text = `name-key/${String(PERSON_NAME_KEY_VERSION)} ${words.join(' ')}`;
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
};
