/** The digit mask of legislation texts: what it replaces, what it leaves, and the lengths. */
import { describe, expect, it } from 'vitest';

import {
  ACT_TEXT_MASK_VERSION,
  actTextRanges,
  maskActText,
  maskActTextDeep,
} from '@/common/privacy/act-text.js';
import { CNP_PLACEHOLDER, isValidCnp } from '@/common/privacy/cnp.js';

import {
  OTHER,
  VALID,
  grouped,
  stars,
  validInThousands,
  withCheckDigit,
} from '../../../fixtures/legal/digits.js';

const SPACES = [1, 2, 2, 2, 6];
const DOTS = [1, 2, 2, 2, 2, 2, 2];
const DASHES = [7, 2, 4];

describe('runs of 13 digits', () => {
  it('the fixtures are what they say', () => {
    expect(isValidCnp(VALID)).toBe(true);
    expect(isValidCnp(OTHER)).toBe(false);
    expect(OTHER).toHaveLength(13);
  });

  it('are masked whatever their digits, first digit and neighbours', () => {
    const zero = `0${OTHER.slice(1)}`;
    for (const run of [VALID, OTHER, zero, '9'.repeat(13)]) {
      expect(maskActText(run)).toBe(CNP_PLACEHOLDER);
      expect(maskActText(`nr. ${run}, din`)).toBe(`nr. ${CNP_PLACEHOLDER}, din`);
      expect(maskActText(`abc${run}def`)).toBe(`abc${CNP_PLACEHOLDER}def`);
      expect(maskActText(`${run},50 lei`)).toBe(`${CNP_PLACEHOLDER},50 lei`);
      expect(maskActText(`https://example.ro/${run}/x`)).toBe(
        `https://example.ro/${CNP_PLACEHOLDER}/x`
      );
    }
    expect(maskActText(`${OTHER} ${VALID}\n${OTHER}`)).toBe(
      `${CNP_PLACEHOLDER} ${CNP_PLACEHOLDER}\n${CNP_PLACEHOLDER}`
    );
  });

  it('leave runs of any other length', () => {
    for (const length of [1, 4, 10, 11, 12, 14, 16, 20]) {
      const text = `nr. ${'7'.repeat(length)} din`;
      expect(maskActText(text)).toBe(text);
    }
  });
});

describe('a valid run in groups', () => {
  it('is masked in the usual groupings, with the length kept', () => {
    for (const [sizes, separator] of [
      [SPACES, ' '],
      [DOTS, '.'],
      [DASHES, '-'],
      [[3, 2, 2, 2, 2, 2], ' '],
      [[1, 6, 6], ' '],
      [[7, 6], ' '],
    ] as const) {
      const text = grouped(VALID, sizes, separator);
      expect(maskActText(`${text};`)).toBe(`${stars(text.length)};`);
    }
  });

  it('takes each separator of the list, also mixed, and only one at a time', () => {
    for (const separator of [' ', '\u00a0', '\u2009', '\u202f', '.', '-', '\u2011', '\u2013']) {
      const text = grouped(VALID, SPACES, separator);
      expect(maskActText(text)).toBe(stars(text.length));
    }
    const mixed = `${VALID.slice(0, 1)} ${VALID.slice(1, 7)}-${VALID.slice(7)}`;
    expect(maskActText(mixed)).toBe(stars(15));
    for (const separator of ['  ', '. ', '\n', ',', '/', ':']) {
      const text = grouped(VALID, SPACES, separator);
      expect(maskActText(text)).toBe(text);
    }
  });

  it('is found inside a longer chain: a number before it and one after it stay', () => {
    for (const [sizes, separator] of [
      [SPACES, ' '],
      [DOTS, '.'],
      [DASHES, '-'],
    ] as const) {
      const text = grouped(VALID, sizes, separator);
      for (const [before, after] of [
        ['12 ', ' 450'],
        ['3.', '.7'],
        ['', ' 1999'],
        ['117 ', ''],
      ] as const)
        expect(maskActText(`${before}${text}${after}`)).toBe(
          `${before}${stars(text.length)}${after}`
        );
    }
    const one = grouped(VALID, SPACES, ' ');
    expect(maskActText(`1 ${one} 2 ${one} 3`)).toBe(
      `1 ${stars(one.length)} 2 ${stars(one.length)} 3`
    );
  });

  it('is left when the check digit is another one', () => {
    for (const [sizes, separator] of [
      [SPACES, ' '],
      [DOTS, '.'],
      [DASHES, '-'],
    ] as const) {
      const text = grouped(OTHER, sizes, separator);
      expect(maskActText(text)).toBe(text);
    }
  });

  it('is left when a separator splits the year, the month or the day', () => {
    const digits = validInThousands();
    expect(isValidCnp(digits)).toBe(true);
    for (const sizes of [
      [1, 3, 3, 3, 3],
      [2, 11],
      [4, 4, 4, 1],
      [6, 7],
      [1, 1, 11],
    ]) {
      const text = grouped(digits, sizes, '.');
      expect(maskActText(text)).toBe(text);
    }
  });

  it('leaves amounts, dates and act numbers', () => {
    for (const text of [
      '1.234.567.890.123 lei',
      '1 234 567 890 123 lei',
      '1.1.2007-31.12.2007',
      '01.01.2024 31.12.2024',
      'Legea nr. 227/2015, art. 12 alin. (3)',
      '12 345 678 901 234 56 789',
      'tel. 021.555.01.23',
      '1234567890',
    ])
      expect(maskActText(text)).toBe(text);
  });

  it('joins overlapping matches into one placeholder', () => {
    // Two chains that share their middle groups can both pass; the result covers both.
    const ranges = actTextRanges(`${grouped(VALID, SPACES, ' ')} ${grouped(VALID, SPACES, ' ')}`);
    expect(ranges).toHaveLength(2);
    expect(ranges.every((r, i) => i === 0 || r.start >= (ranges[i - 1]?.end ?? 0))).toBe(true);
  });
});

describe('a highlighted excerpt', () => {
  it('is read without its marks, and loses them only when something is masked', () => {
    const last = VALID.slice(7);
    const head = grouped(VALID.slice(0, 7), [1, 2, 2, 2], ' ');
    for (const [open, close] of [
      ['<em>', '</em>'],
      ['⟦', '⟧'],
    ] as const) {
      expect(maskActText(`nr. ${head} ${open}${last}${close} din ${open}lege${close}`)).toBe(
        `nr. ${stars(17)} din lege`
      );
      expect(maskActText(`${open}${OTHER}${close}`)).toBe(CNP_PLACEHOLDER);
      const plain = `din ${open}lege${close} 1 < 2`;
      expect(maskActText(plain)).toBe(plain);
    }
  });
});

describe('maskActTextDeep', () => {
  it('masks strings at any depth, keeps numbers and the keys a caller sends back', () => {
    const cursor = `x${OTHER}`;
    const value = {
      items: [{ title: `nr. ${OTHER}`, count: Number(OTHER), cursor }],
      evidence: { quote: grouped(VALID, SPACES, ' '), sha256: `ab${OTHER}cd` },
      nextCursor: cursor,
      nothing: null,
    };
    expect(maskActTextDeep(value)).toEqual({
      items: [{ title: `nr. ${CNP_PLACEHOLDER}`, count: Number(OTHER), cursor }],
      evidence: { quote: stars(17), sha256: `ab${OTHER}cd` },
      nextCursor: cursor,
      nothing: null,
    });
    // The input is not changed.
    expect(value.items[0]?.title).toBe(`nr. ${OTHER}`);
  });

  it('keeps digests and UUIDs under any key, and keys that name a record', () => {
    // A digest whose letters stand around 13 digits in a row.
    const digest = `${'ab'.repeat(12)}c${OTHER}${'de'.repeat(13)}`;
    expect(digest).toHaveLength(64);
    const uuid = `1234abcd-1234-1234-1234-${OTHER.slice(0, 12)}`;
    const value = {
      evidence: { mo_act_key: digest, other: digest, upper: digest.toUpperCase(), uuid },
      moActKey: digest,
      after: 'x',
    };
    expect(maskActTextDeep(value)).toBe(value);
    // Digits alone are a number, and a digest inside a sentence is text.
    expect(maskActText(`vezi ${digest}`)).toBe(`vezi ${digest.replace(OTHER, CNP_PLACEHOLDER)}`);
  });

  it('masks text that stands under a kept key or a word an evidence record may use', () => {
    const text = `nr. ${OTHER} din`;
    const masked = `nr. ${CNP_PLACEHOLDER} din`;
    expect(
      maskActTextDeep({ before: text, after: text, next: { quote: OTHER }, cursor: text })
    ).toEqual({ before: masked, after: masked, next: { quote: CNP_PLACEHOLDER }, cursor: masked });
  });

  it('returns a value with nothing to mask as it is, and reads toJSON', () => {
    const value = { a: [{ b: 'Legea nr. 1/2000' }], at: new Date(0) };
    expect(maskActTextDeep(value)).toBe(value);
    expect(maskActTextDeep({ x: { toJSON: () => ({ t: OTHER }) } })).toEqual({
      x: { t: CNP_PLACEHOLDER },
    });
  });
});

it('reads a table of 200,000 numbers quickly', () => {
  const text = Array.from({ length: 200_000 }, (_, i) => String((i * 7919) % 1000)).join(' ');
  const t0 = performance.now();
  actTextRanges(text);
  expect(performance.now() - t0).toBeLessThan(1000);
});

it('GOLDEN: a change to the rule needs ACT_TEXT_MASK_VERSION and LEGAL_FOLD_MASK_VERSION bumped', () => {
  expect(ACT_TEXT_MASK_VERSION).toBe('1');
  expect(withCheckDigit(VALID.slice(0, 12))).toBe(VALID);
  const cases: [string, string][] = [
    [VALID, CNP_PLACEHOLDER],
    [OTHER, CNP_PLACEHOLDER],
    [grouped(VALID, SPACES, ' '), stars(17)],
    [grouped(OTHER, SPACES, ' '), grouped(OTHER, SPACES, ' ')],
    [OTHER.slice(0, 12), OTHER.slice(0, 12)],
    [`${OTHER}0`, `${OTHER}0`],
  ];
  for (const [input, expected] of cases) expect(maskActText(input)).toBe(expected);
});
