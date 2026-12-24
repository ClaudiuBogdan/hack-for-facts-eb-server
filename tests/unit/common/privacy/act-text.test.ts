/** The digit mask of legislation texts: what it replaces, what it leaves, and the lengths. */
import { describe, expect, it } from 'vitest';

import {
  ACT_TEXT_MASK_VERSION,
  actTextRanges,
  holdsCodeContext,
  inputHoldsMaskedNumber,
  maskActText,
  maskActTextDeep,
} from '@/common/privacy/act-text.js';
import { CNP_PLACEHOLDER, isValidCnp } from '@/common/privacy/cnp.js';

import {
  OTHER,
  VALID,
  boxed,
  grouped,
  stars,
  validInThousands,
  withCheckDigit,
} from '../../../fixtures/legal/digits.js';

/** Only the rules that apply to every legislation text. */
const always = (text: string): string => maskActText(text, {});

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
      expect(always(text)).toBe(text);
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
        expect(always(`${before}${text}${after}`)).toBe(`${before}${stars(text.length)}${after}`);
    }
    const one = grouped(VALID, SPACES, ' ');
    expect(always(`1 ${one} 2 ${one} 3`)).toBe(`1 ${stars(one.length)} 2 ${stars(one.length)} 3`);
  });

  it('is left when the check digit is another one', () => {
    for (const [sizes, separator] of [
      [SPACES, ' '],
      [DOTS, '.'],
      [DASHES, '-'],
    ] as const) {
      const text = grouped(OTHER, sizes, separator);
      expect(always(text)).toBe(text);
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

describe('near a code', () => {
  const near = (text: string): string => maskActText(text, { near: true });

  it('runs of 12 and 14 digits are masked, others are not', () => {
    for (const length of [12, 14])
      expect(near(`nr. ${'7'.repeat(length)} din`)).toBe(`nr. ${stars(length)} din`);
    for (const length of [10, 11, 15, 16]) {
      const text = `nr. ${'7'.repeat(length)} din`;
      expect(near(text)).toBe(text);
    }
  });

  it('groups with a usual shape are masked, give or take one digit in one group', () => {
    for (const [sizes, separator] of [
      [SPACES, ' '],
      [DASHES, '-'],
      [[1, 6, 6], ' '],
      [DOTS, '.'],
    ] as const) {
      const exact = grouped(OTHER, sizes, separator);
      expect(near(`x ${exact}, y`)).toBe(`x ${stars(exact.length)}, y`);
      sizes.forEach((size, i) => {
        for (const off of [-1, 1]) {
          // The lone first digit cannot go; with dots it does not grow either.
          if (size + off === 0 || (separator === '.' && i === 0)) continue;
          const changed = sizes.map((s, k) => (k === i ? s + off : s));
          const digits = `${OTHER}${OTHER}`.slice(
            0,
            changed.reduce((a, b) => a + b, 0)
          );
          const text = grouped(digits, changed, separator);
          expect(near(`x ${text}, y`), text.replace(/\d/gu, '0')).toBe(
            `x ${stars(text.length)}, y`
          );
        }
      });
    }
  });

  it('leaves no digit of a second number whose start completes the first by chance', () => {
    const later = '7654321';
    let joined = 0;
    for (let serial = 10000; serial < 10200; serial += 1) {
      const short = `2 90 02 31 ${String(serial)}`;
      if (isValidCnp(`${short.replaceAll(' ', '')}1`)) joined += 1;
      expect(near(`${short} 1 85 03 12 ${later}`)).not.toMatch(/[0-9]/u);
    }
    expect(joined).toBeGreaterThan(0);
  });

  it('two digits off, rows of two-digit numbers, dates and amounts are left', () => {
    for (const text of [
      grouped(`${OTHER}${OTHER}`.slice(0, 15), [1, 2, 2, 2, 8], ' '),
      '10 11 12 13 14 15 16 17 18',
      '10-11-12-13-14-15-16',
      '65.02.04.02.20.01.30',
      '1.1.2007-31.12.2007',
      '01.01.2024 31.12.2024',
      '1.234.567.890.123 lei',
      '021.555.01.23',
    ])
      expect(near(text)).toBe(text);
  });

  it('a web address keeps to the rules that always apply', () => {
    const stamp = `https://example.ro/${'7'.repeat(14)}.pdf`;
    expect(near(stamp)).toBe(stamp);
    expect(near(`https://example.ro/${OTHER}.pdf`)).toBe(
      `https://example.ro/${CNP_PLACEHOLDER}.pdf`
    );
    expect(near(`vezi ${stamp}`)).toBe(`vezi https://example.ro/${stars(14)}.pdf`);
  });

  it('single digits in boxes are masked, 12 to 14 of them', () => {
    const label = 'Cod numeric personal';
    for (const digits of [VALID, OTHER, OTHER.slice(1), `${OTHER}7`])
      for (const line of ['│', '┃', '|', '¦', ' │ ', '\u00a0|']) {
        const boxes = boxed(digits, line);
        expect(near(`${label} │${boxes}│ x`)).toBe(`${label} │${stars(boxes.length)}│ x`);
        expect(always(`${label} │${boxes}│ x`)).toBe(`${label} │${boxes}│ x`);
      }
  });

  it('other digits in a table or a form are left', () => {
    for (const text of [
      boxed(OTHER.slice(0, 11)),
      boxed(`${OTHER}77`),
      boxed(OTHER, '\n'),
      boxed(OTHER, ' '),
      boxed(OTHER, '││'),
      '│ 9 │ 9 │ 10 │ 11 │ 12 │ 13 │ 14 │ 15 │ 16 │ 17 │ 18 │ 19 │ 20 │',
    ])
      expect(near(`CNP ${text}`)).toBe(`CNP ${text}`);
    expect(holdsCodeContext(boxed(VALID))).toBe(false);
  });

  it('knows the texts that hold a code or name one', () => {
    for (const text of [
      `x ${VALID} y`,
      grouped(VALID, SPACES, ' '),
      'CNP: 12',
      '(C.N.P. 12)',
      'codul numeric personal',
      'CODURILE NUMERICE PERSONALE',
      'cod\nnumeric  personal',
      'CNPul',
      'CNP-ul',
      'C.  N.  P.',
      'codul numeric-personal',
    ])
      expect(holdsCodeContext(text), text.replace(/\d/gu, '0')).toBe(true);
    for (const text of [OTHER, 'cont 123456789012', 'ACNPS', 'cod personal', 'număr personal'])
      expect(holdsCodeContext(text), text.replace(/\d/gu, '0')).toBe(false);
  });
});

describe('a number directly behind the label', () => {
  const LABELS = ['CNP', 'CNP-ul', 'C.N.P.:', 'CNP nr. ', 'cod numeric personal '];

  it('is replaced with 6 to 15 digits, whatever its check digit', () => {
    for (const label of LABELS)
      for (const number of ['123456', '12345678', '123-45678', '123456-1234567', '1'.repeat(15)])
        expect(always(`${label} ${number}, din`), `${label} ${number}`).toBe(
          `${label} ${stars(number.length)}, din`
        );
    // a whole code across a slash, and a paper with its date
    for (const sign of ['/', ' ', '-'])
      expect(always(`CNP ${grouped(OTHER, [7, 6], sign)}, din`)).toBe(`CNP ${stars(14)}, din`);
    expect(always('CNP 1234567/2003')).toBe(`CNP ${stars(7)}/2003`);
  });

  it('stays when it is a date, too short or too long, or not directly behind', () => {
    for (const text of [
      'CNP 01.02.2003',
      'CNP 2003-02-01',
      'Ordinul CNP nr. 123/2020',
      'CNP 12345',
      `CNP ${'1'.repeat(16)}`,
      'CNP al firmei 1234567',
      'ACNP 1234567',
      'cod personal 1234567',
      'cod fiscal/CNP 1234567',
      'CUI/CNP: 12345678',
      'C.I.F. / CNP 1234567',
      'CF/CNP 1234567',
      'CUI (CNP) 1234567',
      'cod unic de înregistrare/CNP 1234567',
      'CIF sau CNP 1234567',
      '(CNP), 500000 lei',
    ])
      expect(always(text), text).toBe(text);
    // beside a tax code a whole code is still hidden
    expect(always(`cod fiscal/CNP ${OTHER}`)).toBe(`cod fiscal/CNP ${stars(13)}`);
  });

  it('is not looked for behind a placeholder', () => {
    const once = always(`CNP ${OTHER}, 7654321`);
    expect(once).toBe(`CNP ${stars(13)}, 7654321`);
    expect(always(once)).toBe(once);
  });

  it('is left to the other texts that take the identity cards alone', () => {
    expect(maskActText('CNP 1234567', { cardsOnly: true })).toBe('CNP 1234567');
  });
});

describe('an excerpt', () => {
  const excerpt = (text: string): string => maskActText(text, { near: true, excerpt: true });

  it('is masked where a number may be cut at its ends', () => {
    const tail = grouped(VALID.slice(3), [2, 2, 6], ' ');
    expect(excerpt(`${tail} din lege`)).toBe(`${stars(tail.length)} din lege`);
    const head = grouped(VALID.slice(0, 9), [1, 2, 2, 2, 2], ' ');
    expect(excerpt(`din lege ${head}`)).toBe(`din lege ${stars(head.length)}`);
    expect(excerpt(`… ${VALID.slice(4)} din`)).toBe(`… ${stars(9)} din`);
    expect(excerpt(`din <em>${VALID.slice(0, 8)}</em> `)).toBe(`din ${stars(8)} `);
  });

  it('keeps a whole date, range of years or amount at its ends', () => {
    for (const text of [
      '01.01.2024 intră în vigoare',
      'din 31-12-2023',
      '2024-01-01 și 1.2.2025.',
      'în perioada 2014-2020',
      '10.000.000 lei din 250 000',
    ])
      expect(excerpt(text)).toBe(text);
    // Not these: no such year, a leading zero, mixed separators.
    for (const [text, masked] of [
      ['01.31.4001 x', `${stars(10)} x`],
      ['012.345 x', `${stars(7)} x`],
      ['12.345 678 x', `${stars(10)} x`],
    ] as const)
      expect(excerpt(text)).toBe(masked);
  });

  it('keeps short numbers at its ends, and long ones inside', () => {
    for (const text of ['227/2015 și 95', '12 din 2004', `din ${'7'.repeat(9)} lei`, '', '7'])
      expect(excerpt(text)).toBe(text);
  });

  it('is what a search hit carries under `snippet`, and nothing else is', () => {
    const cut = VALID.slice(4);
    expect(maskActTextDeep({ snippet: `${cut} x`, label: `${cut} x` })).toEqual({
      snippet: `${stars(9)} x`,
      label: `${cut} x`,
    });
    expect(maskActTextDeep(`${cut} x`, { key: 'snippet' })).toBe(`${stars(9)} x`);
    expect(maskActTextDeep({ snippet: [`${cut} x`] })).toEqual({ snippet: [`${stars(9)} x`] });
  });
});

describe('a search input', () => {
  it('is refused for a number that is always masked, wherever it stands', () => {
    for (const value of [
      OTHER,
      `x ${VALID}`,
      { q: grouped(VALID, SPACES, ' ') },
      { filter: { q: { contains: OTHER } } },
      { filter: { any: [OTHER] } },
    ])
      expect(inputHoldsMaskedNumber(value)).toBe(true);
    for (const value of [
      'legea 227/2015',
      grouped(OTHER, SPACES, ' '),
      { q: '123456789012', first: Number(OTHER) },
      { after: OTHER },
      { moActKey: `${'ab'.repeat(12)}c${OTHER}${'de'.repeat(13)}` },
      null,
      undefined,
    ])
      expect(inputHoldsMaskedNumber(value)).toBe(false);
  });
});

it('reads a table of 200,000 numbers quickly', () => {
  const text = Array.from({ length: 200_000 }, (_, i) => String((i * 7919) % 1000)).join(' ');
  const t0 = performance.now();
  actTextRanges(text, { near: true });
  expect(performance.now() - t0).toBeLessThan(1000);
});

it('reads long runs of spaces, signs and labels quickly', () => {
  const spaces = ' '.repeat(100_000);
  for (const text of [
    spaces,
    `fiscal${spaces}/${spaces}CNP 1`,
    `/${`${' '.repeat(50)}c`.repeat(4_000)}`,
    `${' '.repeat(2_000)}CNP`.repeat(100),
    `cod${' '.repeat(2_000)}`.repeat(100),
    `CNP ${'1'.repeat(200_000)}`,
    `CNP ${'1-'.repeat(100_000)}`,
    `CNP ${'1/'.repeat(100_000)}`,
    'CNP 123456 '.repeat(20_000),
  ]) {
    const t0 = performance.now();
    actTextRanges(text);
    expect(performance.now() - t0, text.slice(0, 12)).toBeLessThan(1000);
  }
});

it('takes a line that holds very many numbers', () => {
  const line = Array.from({ length: 150_000 }, () => OTHER).join(' ');
  const t0 = performance.now();
  expect(actTextRanges(line, { near: true })).toHaveLength(150_000);
  expect(performance.now() - t0).toBeLessThan(3000);
});

it('GOLDEN: a change to the rule needs ACT_TEXT_MASK_VERSION and LEGAL_FOLD_MASK_VERSION bumped', () => {
  expect(ACT_TEXT_MASK_VERSION).toBe('5');
  expect(withCheckDigit(VALID.slice(0, 12))).toBe(VALID);
  const cases: [string, string][] = [
    [VALID, CNP_PLACEHOLDER],
    [OTHER, CNP_PLACEHOLDER],
    [grouped(VALID, SPACES, ' '), stars(17)],
    [grouped(OTHER, SPACES, ' '), grouped(OTHER, SPACES, ' ')],
    [OTHER.slice(0, 12), OTHER.slice(0, 12)],
    [`${OTHER}0`, `${OTHER}0`],
  ];
  for (const [input, expected] of cases) expect(always(input)).toBe(expected);
  expect(maskActText(OTHER.slice(0, 12))).toBe(stars(12));
  expect(maskActText(grouped(OTHER, SPACES, ' '))).toBe(stars(17));
});
