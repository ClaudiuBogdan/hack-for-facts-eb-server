import { describe, expect, it } from 'vitest';

import { HIDDEN_SEARCH_WORD, makeHiddenNames } from '@/common/privacy/hidden-names.js';

import cases from '../../../fixtures/hidden-names/cases.json' with { type: 'json' };
import typing from '../../../fixtures/hidden-names/searches.json' with { type: 'json' };

describe('hidden names', () => {
  it.each(cases.texts)('$what', ({ list, in: input, out }) => {
    const names = makeHiddenNames(list);
    expect(names.maskText(input).value).toBe(out);
    const value = { items: [input, 7, null] };
    const masked = names.maskDeep(value);
    expect(masked.value).toEqual({ items: [out, 7, null] });
    if (out === input) expect(masked.value).toBe(value);
    expect(names.maskBody(JSON.stringify(value)).value).toBe(JSON.stringify(masked.value));
  });

  it.each(cases.bodies)('$what', ({ list, body, out }) => {
    const names = makeHiddenNames(list);
    expect(names.maskBody(body).value).toBe(out);
    const bytes = Buffer.from(body);
    const result = names.maskBody(bytes);
    expect(result.value).toEqual(Buffer.from(out));
    if (body === out) expect(result.value).toBe(bytes);
  });

  it('keeps every byte around multibyte text', () => {
    const names = makeHiddenNames(cases.texts[22]!.list);
    const input = Buffer.from('😃ăî Mureșulescu Iboya-Țina șț');
    expect(names.maskBody(input).value).toEqual(Buffer.from('😃ăî [nume****************] șț'));
  });
});

describe('matching boundaries', () => {
  const names = makeHiddenNames(cases.texts[0]!.list);
  it.each([
    'Exemplescu. Hadasa',
    'Exemplescu. . . . . . . . . Hadasa',
    '1Exemplescu Hadasa',
    'Exemplescu Hadasa\u2011Iboya',
    'Gigica-Exemplescu Hadasa',
    'Hadasa Exemplescu1',
  ])('keeps %s', (text) => {
    expect(names.maskText(text).value).toBe(text);
  });

  it('keeps separate JSON strings separate at both levels', () => {
    for (const pair of [
      ['Exemplescu', 'Hadasa'],
      ['Exemplescu\\', 'Hadasa'],
    ]) {
      const body = JSON.stringify(pair);
      expect(names.maskBody(body).value).toBe(body);
      expect(names.maskBody(JSON.stringify(body)).value).toBe(JSON.stringify(body));
    }
  });

  it.each([
    String.raw`Exemplescu\u00a0Hadasa`,
    String.raw`Exemplescu\"Hadasa`,
    String.raw`Exemplescu\\nHadasa`,
    String.raw`Exemplescu\n                Hadasa`,
    'Exemplescu │                Hadasa',
  ])('recognizes %s', (text) => {
    expect(names.maskBody(text).count).toBe(1);
  });

  it('reads hostile text in good time', () => {
    const started = performance.now();
    for (const sign of ['%FF', '%C8', ' ', '\\', '. ', 'Exemplescu ', '<em>'])
      names.rewriteSearch('Exemplescu' + sign.repeat(100_000) + '-');
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('masks encoded letters and the last word first', () => {
    const list = makeHiddenNames(cases.texts.at(-2)!.list);
    expect(list.maskText(encodeURIComponent('Mureșulescu Iboya-Țina')).count).toBe(1);
    expect(list.maskText('Eusebia Dasulescu Petroneta').count).toBe(1);
  });
});

describe('search matching', () => {
  const names = makeHiddenNames(cases.texts[0]!.list);

  it('uses the fixed lowercase letters in requests only', () => {
    expect(HIDDEN_SEARCH_WORD).toBe('qxjzwvkqxjzw');
    expect(HIDDEN_SEARCH_WORD).toMatch(/^[a-z]+$/u);
    expect(decodeURIComponent(typing.echo.encoded)).toBe(HIDDEN_SEARCH_WORD);
    expect(
      names.maskDeep({
        query: typing.echo.encoded,
        link: 'https://exemplu.ro/?q=' + typing.echo.encoded,
      }).value
    ).toEqual({ query: typing.echo.query, link: typing.echo.link });
  });

  it('leaves prefixes alone in answers and in contextual searches', () => {
    const input = typing.echo.in;
    expect(names.rewriteSearch(input)).toBe(HIDDEN_SEARCH_WORD);
    expect(names.maskText(input).value).toBe(input);
    const contextual = makeHiddenNames([
      { name: 'Exemplescu Hadasa', context: 'lui Exemplescu Hadasa', requestNo: '2027-001' },
    ]);
    expect(contextual.rewriteSearch(input)).toBe(input);
  });

  it('treats apostrophes alike', () => {
    const list = makeHiddenNames([{ name: "O'Neil Hadasa", context: null, requestNo: '2027-001' }]);
    expect(list.maskText('O’Neil Hadasa').count).toBe(1);
    expect(list.rewriteSearch('O’Nei Had')).toBe(HIDDEN_SEARCH_WORD);
  });

  it('does not inspect inputs, answers or tool values with an empty list', () => {
    const empty = makeHiddenNames([]);
    const value = {
      get text(): string {
        throw new Error('Value was read');
      },
    };
    expect(empty.maskDeep(value).value).toBe(value);
    expect(empty.rewriteSearch(value)).toBe(value);
    const bytes = Buffer.from(HIDDEN_SEARCH_WORD);
    expect(empty.maskBody(bytes).value).toBe(bytes);
    expect(empty.maskText(HIDDEN_SEARCH_WORD).value).toBe(HIDDEN_SEARCH_WORD);
  });
});
