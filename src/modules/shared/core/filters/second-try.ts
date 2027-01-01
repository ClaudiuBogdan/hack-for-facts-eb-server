import { HIDDEN_SEARCH_WORD } from '@/common/privacy/hidden-names.js';

import { MAX_SEARCH_TERMS, searchTerms } from './search-policy.js';

/** "RO1234567890", "CUI 1234567890", "C.I.F.: RO 1234567890": the number is the code. */
const TAX_CODE = /^(?:(?:C\.?U\.?I\.?|C\.?I\.?F\.?)[\s:]*)?(?:RO\s*)?([1-9]\d{1,9})$/iu;
/** A complete tax identifier, never a sequence embedded in a name. */
export const taxCodeOf = (text: string): string | undefined => TAX_CODE.exec(text.trim())?.[1];

/** The trade register's old number: J99/123/1000. */
const OLD_NUMBER = /^([JFC])(\d{1,2})\s?\/\s?(\d{1,6})\s?\/\s?(\d{4})$/iu;
/** Its new number: letter, year, order in six digits, county in two, a check digit. */
const NEW_NUMBER = /^([JFC])(\d{4})(\d{6})(\d{2})\d?$/iu;
/** "SC" or "S.C." before a company name. */
const COMPANY_PREFIX = /^(?:S\.\s?C\.\s*|S\s?C\.?\s+)/iu;
/** "SRL", "S.R.L.", "SRL-D", "SA" or "S.A." after it. */
const LEGAL_FORM = /[\s,]+(?:S\.?\s?R\.?\s?L\.?(?:-D\.?)?|S\.?\s?A\.?)$/iu;

/** Quotes, and dashes that begin a word: a long name is searched without them. */
const MARKS = /"|(?<![\p{L}\p{N}])-/gu;

/**
 * The register writes a county below ten both ways, "J05/…" and "J5/…", and the
 * engine does not equate them. "J5" goes second: it also begins J50 to J59.
 */
const countyForms = (county: string): readonly string[] => {
  const plain = String(Number(county));
  return plain.length === 1 ? [`0${plain}`, plain] : [plain];
};

const numberForms = (text: string): readonly string[] | undefined => {
  const code = taxCodeOf(text);
  if (code !== undefined) return [code];
  const [, oldLetter = '', oldCounty = '', oldOrder = '', oldYear = ''] =
    OLD_NUMBER.exec(text) ?? [];
  if (oldLetter !== '') {
    // Without the check digit: the engine finds the number by its beginning.
    const renewed = `${oldLetter}${oldYear}${oldOrder.padStart(6, '0')}${oldCounty.padStart(2, '0')}`;
    return [
      renewed,
      ...countyForms(oldCounty).map((c) => `${oldLetter}${c}/${oldOrder}/${oldYear}`),
    ];
  }
  const [, letter = '', year = '', order = '', county = ''] = NEW_NUMBER.exec(text) ?? [];
  if (letter === '') return undefined;
  return countyForms(county).map((c) => `${letter}${c}/${String(Number(order))}/${year}`);
};

/** The whole words from the start that stay within the engine's limit of terms. */
const firstWords = (text: string): string => {
  let kept = '';
  for (const word of text.split(/\s+/u)) {
    const next = kept === '' ? word : `${kept} ${word}`;
    if (searchTerms(next).length > MAX_SEARCH_TERMS) break;
    kept = next;
  }
  return kept;
};

const isTooLong = (text: string): boolean => searchTerms(text).length > MAX_SEARCH_TERMS;

/** The name that a second try searches for, with all its words: also those past the engine's limit. */
export const wholeName = (q: string): string => {
  const typed = q.trim().replace(/\s+/gu, ' ');
  const text = isTooLong(typed) ? typed.replace(MARKS, ' ').trim() : typed;
  return text.replace(COMPANY_PREFIX, '').replace(LEGAL_FORM, '');
};

/**
 * What to search for, in this order, when a search finds nothing as typed: the
 * forms of a name or number that people copy from an invoice or a letterhead
 * and that the index holds in another form. None for a quoted phrase, which is
 * asked for word by word, unless it is too long to be searched at all; and none
 * for a hidden name, whose search word must go on finding nothing.
 */
export const secondTries = (q: string): readonly string[] => {
  const typed = q.trim().replace(/\s+/gu, ' ');
  const tooLong = isTooLong(typed);
  if (typed.includes(HIDDEN_SEARCH_WORD) || (typed.includes('"') && !tooLong)) return [];
  const text = tooLong ? typed.replace(MARKS, ' ').trim() : typed;
  const forms = numberForms(text) ?? [firstWords(wholeName(q))];
  // "J99 / 123 / 1000" is no other form than "J99/123/1000": the engine reads the same words.
  const unspaced = (form: string): string => form.replaceAll(' ', '');
  return forms.filter((form) => unspaced(form) !== unspaced(typed) && searchTerms(form).length > 0);
};
