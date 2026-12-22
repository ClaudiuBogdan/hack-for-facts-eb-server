/** Invented digit strings, built when a test runs; no literal one is kept in the repository. */
import { isValidCnp } from '@/common/privacy/cnp.js';

const WEIGHTS = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];

/** The 12 given digits and their check digit. */
export const withCheckDigit = (twelve: string): string => {
  const sum = WEIGHTS.reduce((acc, w, i) => acc + Number(twelve.charAt(i)) * w, 0) % 11;
  return `${twelve}${String(sum === 10 ? 1 : sum)}`;
};

/** Passes the check; dated 31 February, so it belongs to nobody. */
export const VALID = withCheckDigit(['2', '90', '02', '31', '12', '345'].join(''));

/** The same digits with another check digit. */
export const OTHER = `${VALID.slice(0, 12)}${String((Number(VALID.charAt(12)) + 1) % 10)}`;

/** `digits` in groups of the given sizes. */
export const grouped = (digits: string, sizes: readonly number[], separator: string): string => {
  let at = 0;
  return sizes
    .map((size) => {
      at += size;
      return digits.slice(at - size, at);
    })
    .join(separator);
};

/** A valid run whose digits, grouped in thousands, still pass the check. */
export const validInThousands = (): string => {
  for (let serial = 100; serial < 1000; serial += 1) {
    const digits = withCheckDigit(`29002311${String(serial)}4`);
    if (isValidCnp(digits)) return digits;
  }
  throw new Error('no such run');
};

/** `[CNP…]` of the given length. */
export const stars = (length: number): string => `[CNP${'*'.repeat(length - 5)}]`;

/** An invented card number, and a series no card has (no series holds a Q). */
export const CARD_NUMBER = ['12', '34', '56'].join('');
export const SERIES = ['Q', 'W'].join('');
export const CARD = `${SERIES} nr. ${CARD_NUMBER}`;

/** `[CI…]` of the given length. */
export const cardStars = (length: number): string => `[CI${'*'.repeat(length - 4)}]`;

/** The digits in the boxes of a form. */
export const boxed = (digits: string, line = '│'): string => digits.split('').join(line);
