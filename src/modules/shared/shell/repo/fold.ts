/**
 * Shared Kernel — Romanian diacritic folding (foundation §15.7).
 *
 * `unaccent` is NOT installed in transparenta_prod and C-locale `lower()` does
 * not fold Ş/Ţ/Ă/Î/Â. Name search folds in TS rather than in SQL. Covers both
 * the cedilla (Ş Ţ) and comma-below (Ș Ț) Unicode forms. NFKD also strips
 * combining marks so accented Latin variants collapse too.
 */
const MAP: Record<string, string> = {
  ă: 'a',
  â: 'a',
  î: 'i',
  ș: 's',
  ş: 's',
  ț: 't',
  ţ: 't',
  Ă: 'a',
  Â: 'a',
  Î: 'i',
  Ș: 's',
  Ş: 's',
  Ț: 't',
  Ţ: 't',
};

export const foldDiacritics = (input: string): string => {
  let s = '';
  for (const ch of input) s += MAP[ch] ?? ch;
  return s.normalize('NFKD').replace(/[̀-ͯ]/gu, '').toLowerCase().trim();
};

/** Every letter that folds to one letter, by that letter: `a` → `aAÀÁÂ…`. */
const LETTERS_BY_FOLD = new Map<string, string>();
// ASCII, Latin-1 to Latin Extended-B (Ș and Ț included), Latin Extended Additional.
for (const [first, last] of [
  [0x41, 0x5a],
  [0x61, 0x7a],
  [0xc0, 0x24f],
  [0x1e00, 0x1eff],
] as const) {
  for (let code = first; code <= last; code += 1) {
    const letter = String.fromCodePoint(code);
    const folded = foldDiacritics(letter);
    if (folded.length !== 1) continue;
    const letters = LETTERS_BY_FOLD.get(folded) ?? folded;
    LETTERS_BY_FOLD.set(folded, letters.includes(letter) ? letters : letters + letter);
  }
}

/** A longer text is matched by its beginning: the cost of a pattern grows with its length. */
export const FOLDED_PATTERN_MAX = 200;

/**
 * A PostgreSQL regular expression for `column ~ pattern`: finds the text in a column whose accents
 * may differ, as `foldDiacritics` compares them. Built from that function, so the two sides cannot
 * drift apart. Everything that is not a letter is matched literally. Empty when nothing is left to
 * match. Not found: a column text that stores an accent as a character of its own.
 *
 * The letters are spelled out in the pattern and not folded in the column: `translate()` compares
 * every character with every listed letter, and the whole list took 4.2 s on the bill titles where
 * a pattern takes 0.09 to 0.4 s (production, 22 Dec 2026).
 */
export const foldedPattern = (text: string): string => {
  let pattern = '';
  for (const ch of Array.from(foldDiacritics(text)).slice(0, FOLDED_PATTERN_MAX)) {
    const letters = LETTERS_BY_FOLD.get(ch);
    if (letters !== undefined && letters.length > 1) pattern += `[${letters}]`;
    else pattern += /[.*+?^${}()|[\]\\]/u.test(ch) ? `\\${ch}` : ch;
  }
  return pattern;
};
