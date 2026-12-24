/** Identity cards in a text: which numbers are replaced, which stay, and the lengths. */
import { describe, expect, it } from 'vitest';

import {
  actTextRanges,
  inputHoldsMaskedNumber,
  maskActText,
  maskActTextDeep,
} from '@/common/privacy/act-text.js';
import { purchaseCardRanges } from '@/common/privacy/identity-card.js';

import {
  CARD,
  CARD_NUMBER,
  SERIES,
  VALID,
  cardStars,
  stars,
} from '../../../fixtures/legal/digits.js';

const always = (text: string): string => maskActText(text, {});
const HIDDEN = cardStars(CARD.length);
const NUMBER = cardStars(CARD_NUMBER.length);

describe('an identity card', () => {
  it('is replaced from the series to the last digit after a card word or a holder', () => {
    for (const before of [
      'C.I. seria',
      'CI seria',
      'CI SERIA',
      'B.I. seria',
      'c.i. seria',
      'ci serie',
      'carte de identitate seria',
      'cartea electronică de identitate seria',
      'cărţii de identitate seria',
      'cărți de identitate: seria',
      'actul de identitate seria',
      'buletinul seria',
      'legitimat cu seria',
      'legitimată cu seria',
      'identificat prin seria',
      'posesor al seria',
      'C.I. ................ seria',
      'C.I. | seria |',
      'C.I.\nseria\n',
    ])
      expect(always(`${before} ${CARD}, din`), before).toBe(`${before} ${HIDDEN}, din`);
  });

  it('takes the usual ways to write the number', () => {
    for (const written of [
      `${SERIES}, numărul ${CARD_NUMBER}`,
      `${SERIES} nr.${CARD_NUMBER}`,
      `${SERIES} NR ${CARD_NUMBER}`,
      `${SERIES} ${CARD_NUMBER}`,
      `${SERIES}\n${CARD_NUMBER}`,
      `${SERIES.toLowerCase()} numarul ${CARD_NUMBER}`,
    ])
      expect(always(`CI seria ${written}, 2 copii`)).toBe(
        `CI seria ${cardStars(written.length)}, 2 copii`
      );
  });

  it('replaces the number alone when the series is written in another way', () => {
    for (const between of ['Q.W. nr. ', 'Q.W. ', 'Q W ', `${SERIES} și numărul `])
      expect(always(`B.I. seria ${between}${CARD_NUMBER}.`)).toBe(
        `B.I. seria ${between}${NUMBER}.`
      );
  });

  it('needs no "seria" between a card word and two capital letters', () => {
    for (const [before, written] of [
      ['C.I. ', `${SERIES} ${CARD_NUMBER}`],
      ['CI (copie) ', `${SERIES} nr.${CARD_NUMBER}`],
      ['carte de identitate ', CARD],
      ['B.I.\n', `${SERIES}\n${CARD_NUMBER}`],
      ['posesor al cărții de identitate ', CARD],
    ] as const)
      expect(always(`${before}${written}, din`), before).toBe(
        `${before}${cardStars(written.length)}, din`
      );
    expect(maskActText(`CI (copie) ${CARD}, CNP ${VALID}`, { cardsOnly: true })).toBe(
      `CI (copie) ${HIDDEN}, CNP ${VALID}`
    );
    expect(maskActText(`CI (copie) ${CARD}, CNP ${VALID}`)).toBe(
      `CI (copie) ${HIDDEN}, CNP ${stars(13)}`
    );
    expect(inputHoldsMaskedNumber({ q: `CI ${CARD}` }, { cardsOnly: true })).toBe(true);
  });

  it('without "seria" leaves small letters, tax codes, other lengths and other words', () => {
    for (const text of [
      `BI ${SERIES.toLowerCase()} ${CARD_NUMBER}`,
      `C.I., CUI RO ${CARD_NUMBER}`,
      `C.I., CUI RO${CARD_NUMBER}`,
      `C.I. ${SERIES} ${CARD_NUMBER}7`,
      `C.I. ${SERIES} 12 34 56`,
      `C.I. ${SERIES}Q ${CARD_NUMBER}`,
      `C.I. Q ${CARD_NUMBER}`,
      `legitimat cu ${CARD}`,
      `${CARD}, eliberat de SPCLEP`,
      `contract ${CARD}`,
      `C.I. ${'x'.repeat(45)} ${CARD}`,
    ])
      expect(always(text), text).toBe(text);
  });

  it('is known by its issuer too', () => {
    for (const issuer of [
      'eliberată de SPCLEP Exemplu',
      'eliberat la 1.02.2010 de S.P.C.L.E.P.',
      'eliberat de Poliția Exemplu',
      'eliberată de Evidenţa populaţiei',
    ])
      expect(always(`seria ${CARD}, ${issuer}`)).toBe(`seria ${HIDDEN}, ${issuer}`);
  });

  it('stands beside a code, each with its own placeholder', () => {
    expect(maskActText(`CI seria ${CARD}, CNP ${VALID}`)).toBe(
      `CI seria ${HIDDEN}, CNP ${stars(13)}`
    );
    expect(always(`C.I., CNP ${VALID}, seria ${CARD}`)).toBe(
      `C.I., CNP ${stars(13)}, seria ${HIDDEN}`
    );
  });

  it('gives way to a code that overlaps it', () => {
    const text = `CI seria ${SERIES} ${CARD_NUMBER} 78 9012`;
    expect(maskActText(text)).toBe(`CI seria ${stars(text.length - 9)}`);
  });

  it('leaves other series and other numbers', () => {
    for (const text of [
      `contract seria ${CARD}`,
      `certificat de producător seria ${CARD}`,
      `seria ${CARD}, eliberat de Primăria Exemplu`,
      `carte de identitate seria ${CARD}789`,
      `carte de identitate seria ${SERIES} nr. ${CARD_NUMBER.slice(2)}`,
      `carte de identitate seria ${SERIES} nr. 12 34 56`,
      `act de identitate nr. ${CARD_NUMBER}`,
      `act de identitate nr. ${CARD_NUMBER}7`,
      `C.I.F. seria ${CARD}`,
      `C.I. Parhon, CPV 12345678-9`,
      'actele de identitate; PL-x 123/2019',
      `C.I. seria ${SERIES} nr. 1234xx`,
      `C.I. ${'x'.repeat(45)} seria ${CARD}`,
    ])
      expect(always(text)).toBe(text);
  });

  it('behind a card word with "seria" can have five to eight digits', () => {
    for (const number of ['12345', '1234567', '12345678']) {
      expect(always(`C.I. seria ${SERIES} nr. ${number}, din`)).toBe(
        `C.I. seria ${cardStars(SERIES.length + 5 + number.length)}, din`
      );
      expect(always(`carte de identitate seria Q.W. nr. ${number}/01.02.2003`)).toBe(
        `carte de identitate seria Q.W. nr. ${cardStars(number.length)}/01.02.2003`
      );
      for (const text of [
        // without "seria", without a card word, behind a holder or before an issuer: six digits only
        `C.I. ${SERIES} ${number}`,
        `contract seria ${SERIES} ${number}`,
        `legitimat cu seria ${SERIES} ${number}`,
        `seria ${SERIES} ${number}, eliberat de SPCLEP`,
        // the card of a weapon, and RO before a tax code
        `CARTEA DE IDENTITATE A ARMEI Seria ${SERIES} nr. ${number}`,
        `cartea de identitate a vehiculului seria ${SERIES} ${number}`,
        `Buletinul Oficial seria Q nr. ${number}`,
        `C.I., factura seria ${SERIES} nr. ${number}`,
        `C.I. seria RO nr. ${number}`,
      ])
        expect(always(text), text).toBe(text);
    }
    expect(always(`cartea de identitate a armei seria ${CARD}`)).toBe(
      `cartea de identitate a armei seria ${HIDDEN}`
    );
  });

  it('with another length never hides a card behind it', () => {
    for (const between of [' și seria ', ', CI seria ', ' nr. '])
      for (const first of ['12345', '1234567', '12345678', '1234', '123456789']) {
        const behind = between === ' nr. ' ? CARD_NUMBER : CARD;
        const text = `C.I. seria ${SERIES} ${first}${between}${behind}, din`;
        const before = `C.I. seria ${SERIES} x${between}${behind}, din`;
        if (always(before).includes(CARD_NUMBER)) continue;
        expect(first.length >= 6 || !always(text).includes(CARD_NUMBER), text).toBe(true);
      }
    expect(always(`carte de identitate seria ${SERIES} nr. 12345 și seria ${CARD}`)).not.toContain(
      CARD_NUMBER
    );
    expect(always(`C.I. seria ${SERIES} 12345 nr. ${CARD_NUMBER}`)).not.toContain(CARD_NUMBER);
    expect(always(`C.I. seriaQ.W. 12345, seria ${CARD}`)).not.toContain(CARD_NUMBER);
    const cut = `${'x'.repeat(90)} seria ${SERIES} 12345 ${'.'.repeat(90)}`;
    expect(maskActText(cut, { cardsOnly: true, excerpt: true })).not.toContain('12345');
  });

  it('is found whatever other series stand around it', () => {
    const issued = `C.I. seria ${CARD}, eliberată de SPCLEP`;
    const hidden = `C.I. seria ${HIDDEN}, eliberată de SPCLEP`;
    for (const before of ['o serie de acte: ', `contract seria ${CARD}, `, 'seria și numărul: '])
      expect(always(`${before}C.I. seria ${CARD} și ${issued}`)).toBe(
        `${before}C.I. seria ${HIDDEN} și ${hidden}`
      );
  });

  it('is found behind a long form line and after a digit that touches the word', () => {
    const dots = '.'.repeat(600);
    for (const before of [`C.I. ${dots} seria`, `C.I. seria ${dots}`, 'C.I. 5seria'])
      expect(always(`${before} ${CARD}`)).toBe(`${before} ${HIDDEN}`);
  });

  it('is not made by an issuer of another kind', () => {
    const text = `seria ${CARD}, eliberat cu polița de asigurare`;
    expect(always(text)).toBe(text);
  });

  it('a card word names the first number after it only', () => {
    expect(always(`C.I. seria ${CARD}, contract seria ${CARD}`)).toBe(
      `C.I. seria ${HIDDEN}, contract seria ${CARD}`
    );
    const longer = `C.I. seria ${CARD}789, contract seria ${CARD}`;
    expect(always(longer)).toBe(longer);
    // A line break inside the placeholder, as between two text runs, changes nothing.
    const broken = `C.I. seria [CI**\n****], contract seria ${CARD}`;
    expect(always(broken)).toBe(broken);
  });

  it('masking a masked text again changes nothing', () => {
    for (const text of [
      `C.I. seria ${CARD}, contract seria ${CARD}`,
      `B.I. seria Q.W. nr. ${CARD_NUMBER}, contract seria ${CARD}`,
      `seria ${CARD}, eliberată de SPCLEP, contract seria ${CARD}`,
    ])
      for (const options of [{}, { near: true }, { excerpt: true }, { cardsOnly: true }]) {
        const once = maskActText(text, options);
        expect(once).not.toBe(text);
        expect(once).toHaveLength(text.length);
        expect(maskActText(once, options)).toBe(once);
      }
  });

  it('is read without the highlight marks of a search', () => {
    expect(maskActText(`C.I. <em>seria</em> ${SERIES} nr. <em>${CARD_NUMBER}</em>`)).toBe(
      `C.I. seria ${HIDDEN}`
    );
  });
});

describe('a card in a text that arrives cut', () => {
  const cut = (text: string): string => maskActText(text, { excerpt: true });
  const filler = 'privind lucrările publice din județ '.repeat(4);

  it('needs no card word near the ends', () => {
    expect(cut(`seria ${CARD}, domiciliat ${filler}`)).toBe(
      `seria ${HIDDEN}, domiciliat ${filler}`
    );
    expect(cut(`${filler} seria ${CARD}, elib`)).toBe(`${filler} seria ${HIDDEN}, elib`);
    const inside = `${filler} contract seria ${CARD} ${filler}`;
    expect(cut(inside)).toBe(inside);
  });

  it('hides a code cut at the end beside the card', () => {
    const text = `${filler} C.I. seria ${CARD} ${VALID.slice(0, 6)}`;
    const masked = maskActText(text, { near: true, excerpt: true });
    expect(masked).toBe(`${filler} C.I. seria ${stars(CARD.length + 7)}`);
    expect(maskActText(text.slice(0, -7), { near: true, excerpt: true })).toBe(
      `${filler} C.I. seria ${HIDDEN}`
    );
  });

  it('loses the first digits of a number cut at the end', () => {
    for (const digits of [1, 3, 5]) {
      const number = `${SERIES} nr. ${CARD_NUMBER.slice(0, digits)}`;
      for (const end of ['', '…', ' ...'])
        expect(cut(`${filler} seria ${number}${end}`)).toBe(
          `${filler} seria ${cardStars(number.length)}${end}`
        );
    }
    const whole = `seria ${SERIES} nr. 123 din registru`;
    expect(cut(whole)).toBe(whole);
  });
});

describe('texts that are not legislation', () => {
  it('lose the cards and nothing else', () => {
    const text = `cont ${VALID}, C.I. seria ${CARD}, ${'7'.repeat(12)}`;
    expect(maskActTextDeep({ items: [{ text }] }, { cardsOnly: true })).toEqual({
      items: [{ text: text.replace(CARD, HIDDEN) }],
    });
  });

  it('a summary counts as cut there, and only there', () => {
    const value = { summary: `seria ${CARD}`, text: `seria ${CARD}` };
    expect(maskActTextDeep(value, { cardsOnly: true })).toEqual({
      summary: `seria ${HIDDEN}`,
      text: `seria ${CARD}`,
    });
    expect(maskActTextDeep(value)).toBe(value);
  });
});

it('a search for a card is refused, one for a series is not', () => {
  for (const options of [{}, { cardsOnly: true }]) {
    expect(inputHoldsMaskedNumber({ q: `CI seria ${CARD}` }, options)).toBe(true);
    expect(inputHoldsMaskedNumber({ q: `contract seria ${CARD}` }, options)).toBe(false);
  }
  expect(inputHoldsMaskedNumber({ q: VALID }, { cardsOnly: true })).toBe(false);
});

it('reads a long text with many series quickly', () => {
  const text = `C.I. seria ${SERIES}; seria A nr. 1, act, carte ... `.repeat(20_000);
  const t0 = performance.now();
  expect(actTextRanges(text, { cardsOnly: true })).toEqual([]);
  expect(performance.now() - t0).toBeLessThan(3000);
  const cards = `C.I. seria ${CARD}\n`.repeat(20_000);
  const t1 = performance.now();
  expect(actTextRanges(cards, { cardsOnly: true })).toHaveLength(20_000);
  expect(performance.now() - t1).toBeLessThan(3000);
  const dots = '.'.repeat(250_000) + cards;
  const t2 = performance.now();
  expect(actTextRanges(dots, { cardsOnly: true, excerpt: true })).toHaveLength(20_000);
  expect(performance.now() - t2).toBeLessThan(3000);
});

describe('the rule for purchases beside it', () => {
  // The same text under both rules: legislation and transcripts keep theirs.
  it.each([
    ['CAROTA BI-METAL 65 MM 123456 BUC 1', 'CAROTA BI-METAL 65 [CI*****] BUC 1'],
    [
      'Buletin de verificare aparat cu seria 123456',
      'Buletin de verificare aparat cu seria [CI**]',
    ],
  ])('leaves %s to this rule alone', (text, masked) => {
    expect(maskActText(text, { cardsOnly: true })).toBe(masked);
    expect(maskActText(text, {})).toBe(masked);
    expect(purchaseCardRanges(text)).toEqual([]);
  });

  it.each(['CNP [cod personal] QW 123456', 'delegat Xantor Ion QW 123456'])(
    'finds %s, which this rule does not',
    (text) => {
      expect(maskActText(text, { cardsOnly: true })).toBe(text);
      expect(purchaseCardRanges(text)).toHaveLength(1);
    }
  );
});
