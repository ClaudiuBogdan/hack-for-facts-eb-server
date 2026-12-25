import { describe, expect, it } from 'vitest';

import { HIDDEN_SEARCH_WORD, makeHiddenNames } from '@/common/privacy/hidden-names.js';

import cases from '../../../fixtures/hidden-names/cases.json' with { type: 'json' };

/** Every name here is invented. */
const entry = { requestNo: '2027-001', name: 'Exemplescu Hadasa', context: null };

describe('hidden names', () => {
  it.each(cases.texts)('$what', ({ list, in: input, out }) => {
    const names = makeHiddenNames(list);
    expect(names.mask(input).value).toBe(out);
    const value = { items: [input, 7, null] };
    const masked = names.maskDeep(value);
    expect(masked.value).toEqual({ items: [out, 7, null] });
    if (out === input) expect(masked.value).toBe(value);
  });

  it.each(cases.bodies)('$what', ({ list, body, out }) => {
    expect(makeHiddenNames(list).mask(body).value).toBe(out);
  });

  it.each(cases.searches)('a search: $what', ({ list, in: q, out }) => {
    const expected = out.replace('{T}', HIDDEN_SEARCH_WORD);
    expect(makeHiddenNames(list).rewriteSearch({ q, n: 1 })).toEqual({ q: expected, n: 1 });
  });

  it('counts, and says only the numbers of the requests', () => {
    const list = [entry, { ...entry, requestNo: '2027-002', name: 'Popescu Vilian' }];
    expect(
      makeHiddenNames(list).mask('Vilian Popescu; Hadasa Exemplescu, Exemplescu Hadasa')
    ).toMatchObject({ count: 3, requestNos: ['2027-002', '2027-001'] });
  });

  it('hides the longer of two names whole', () => {
    const list = [entry, { ...entry, name: 'Exemplescu Hadasa Iboya' }];
    expect(makeHiddenNames(list).mask('Exemplescu Hadasa Iboya').value).toMatch(/^\[nume\*+\]$/u);
  });

  it.each([
    'Hadasa1 Exemplescu',
    '1Exemplescu Hadasa',
    'Gigica-Exemplescu Hadasa',
    'Hadasa Exemplescu-Popescu',
    'Hadasa Exemplescu\u2011Popescu',
    'Gigica Exemplescu. Hadasa Popescu',
  ])('keeps %s', (text) => {
    expect(makeHiddenNames([entry]).mask(text).value).toBe(text);
  });

  it.each([
    ['a word that ends like the name', 'persoana Exemplescu, Ana', 'persoana [nume*********]'],
    ['a long indentation', `Exemplescu\n${' '.repeat(60)}Ana`, `[nume${'*'.repeat(68)}]`],
  ])('finds the name behind %s', (_, text, out) => {
    expect(makeHiddenNames([{ ...entry, name: 'Ana Exemplescu' }]).mask(text).value).toBe(out);
  });

  it('never takes the letter of a JSON escape for the first letter of a name', () => {
    const names = makeHiddenNames([{ ...entry, name: 'Nadasa Exemplescu' }]);
    const body = JSON.stringify({ q: '\nAdasa Exemplescu', r: '\nNadasa Exemplescu' });
    expect(names.mask(body).value).toBe(
      JSON.stringify({ q: '\nAdasa Exemplescu', r: '\n[nume***********]' })
    );
  });

  it('finds a name behind an escaped line break that looks like the start of another', () => {
    const list = [
      { ...entry, name: 'Nhadasa Popescu' },
      { ...entry, name: 'Hadasa Exemplescu' },
    ];
    const text = JSON.stringify('semnat\nHadasa Exemplescu');
    expect(makeHiddenNames(list).mask(text).value).not.toMatch(/hadasa/iu);
  });

  it('never writes the word of a search into an answer', () => {
    expect(HIDDEN_SEARCH_WORD).toMatch(/^[a-z]+$/u);
    expect(makeHiddenNames([entry]).mask(`/?q=${HIDDEN_SEARCH_WORD}`).value).toBe('/?q=[nume]');
  });

  it('takes any entry of the table without an error, and leaves out one without words', () => {
    const odd = ['Exemplescu{ Hadasa', "O'Popescu (Iboya)", '.. ..'].map((name) => ({
      ...entry,
      name,
    }));
    const names = makeHiddenNames([...odd, { ...entry, name: 'Georgescu Betuel' }]);
    expect(names.mask('Georgescu Betuel; .. ..').value).toBe('[nume**********]; .. ..');
  });

  it('reads hostile text in good time', () => {
    const names = makeHiddenNames([entry, { ...entry, context: 'lui Exemplescu Hadasa, Q' }]);
    const started = performance.now();
    for (const sign of [' ', '\\', '\\n', '. ', 'Exemplescu ', '<em>', 'Exemplescu Hadasa x '])
      names.mask('Exemplescu' + sign.repeat(100_000) + '-');
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
