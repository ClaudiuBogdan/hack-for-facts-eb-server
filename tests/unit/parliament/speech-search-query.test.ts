import { describe, expect, it } from 'vitest';

import { blankSpeechText, speechExcerpt } from '@/modules/parliament/core/speech-excerpt.js';
import {
  normalizeSittingFilter,
  normalizeSpeechFilter,
  rankedSittingsBody,
  rankedSpeechesBody,
  speechFragmentsBody,
  type SittingSearchInput,
  type SpeechSearchInput,
} from '@/modules/parliament/core/speech-search-query.js';

import { CARD, CARD_NUMBER, cardStars } from '../../fixtures/legal/digits.js';
import { syntheticCnp } from '../../fixtures/parliament/synthetic-cnp.js';

const must = [{ match: { text: { query: 'Q', operator: 'or' } } }];
const preferred = { term: { preferred: true } };
const year = (y: string) => ({ range: { session_date: { gte: y + '-01-01', lte: y + '-12-31' } } });
const filters = (input: SpeechSearchInput) =>
  rankedSpeechesBody('Q', normalizeSpeechFilter(input)._unsafeUnwrap()).query.bool.filter;

describe('ranked speech requests', () => {
  it('sends A for keys and C for just the page', () => {
    expect(rankedSpeechesBody('Q', {})).toEqual({
      from: 0,
      size: 200,
      track_total_hits: false,
      _source: ['session_key', 'text_hash'],
      query: { bool: { must, filter: [preferred] } },
      sort: [{ _score: 'desc' }, { session_date: 'desc' }, { speech_key: 'asc' }],
    });
    const keys = Array.from({ length: 20 }, (_, i) => 's' + String(i));
    expect(speechFragmentsBody('Q', keys)).toEqual({
      size: 20,
      track_total_hits: false,
      _source: false,
      query: { bool: { must, filter: [{ terms: { speech_key: keys } }] } },
      highlight: {
        type: 'unified',
        pre_tags: ['\uE000'],
        post_tags: ['\uE001'],
        fields: { text: { fragment_size: 300, number_of_fragments: 1 } },
      },
    });
    expect(speechFragmentsBody('Q', ['one']).size).toBe(1);
  });

  it('combines date bounds, ORs years and includes speakers unique to another copy', () => {
    expect(
      filters({
        chamber: { in: ['senat', 'comun'] },
        year: { in: [2024, 2026] },
        sessionDate: {
          gte: '2023-02-01',
          lte: '2026-09-10',
          between: { from: '2024-02-29', to: '2026-12-31' },
        },
        mandateKey: { in: ['m1', 'm2'] },
      })
    ).toEqual([
      {
        bool: {
          should: [preferred, { term: { speaker_only_here: true } }],
          minimum_should_match: 1,
        },
      },
      { terms: { chamber: ['senat', 'comun'] } },
      { range: { session_date: { gte: '2024-02-29', lte: '2026-09-10' } } },
      { bool: { should: [year('2024'), year('2026')], minimum_should_match: 1 } },
      { terms: { mandate_key: ['m1', 'm2'] } },
    ]);
    expect(
      filters({
        chamber: { eq: 'senat' },
        year: { eq: 2025 },
        sessionDate: { between: { to: '2025-11-15' } },
      })
    ).toEqual([
      preferred,
      { terms: { chamber: ['senat'] } },
      { range: { session_date: { lte: '2025-11-15' } } },
      year('2025'),
    ]);
    expect(filters({ mandateKey: { eq: 'm' } })).toEqual([
      {
        bool: {
          should: [preferred, { term: { speaker_only_here: true } }],
          minimum_should_match: 1,
        },
      },
      { terms: { mandate_key: ['m'] } },
    ]);
  });

  it('validates filters and keeps an empty selection empty', () => {
    const keys = Array.from({ length: 20 }, (_, i) => 'm' + String(i));
    expect(normalizeSpeechFilter({ mandateKey: { in: keys } }).isOk()).toBe(true);
    expect(normalizeSpeechFilter({ mandateKey: { eq: 'm'.repeat(64) } }).isOk()).toBe(true);
    for (const input of [
      { mandateKey: { in: keys, eq: 'extra' } },
      { mandateKey: { eq: 'm'.repeat(65) } },
      { mandateKey: { in: ['m', 'm'.repeat(65)] } },
      { sessionDate: { gte: '2025-02-29' } },
      { year: { eq: 0 } },
      { chamber: { eq: 'unknown' } },
    ]) {
      expect(normalizeSpeechFilter(input).isErr()).toBe(true);
    }
    expect(filters({ chamber: { eq: 'senat', in: ['comun'] } })).toEqual([
      preferred,
      { terms: { chamber: [] } },
    ]);
  });
});

describe('ranked sitting requests', () => {
  const request = (input: SittingSearchInput) =>
    rankedSittingsBody('Q', normalizeSittingFilter(input)._unsafeUnwrap());
  const speaker = {
    bool: { should: [preferred, { term: { speaker_only_here: true } }], minimum_should_match: 1 },
  };
  const date = { gte: '2024-01-02', lte: '2026-04-03' };
  const input = {
    chamber: { eq: 'comun' },
    sessionDate: date,
    year: { in: [2024, 2025] },
    availability: { eq: 'COMPLETE', in: ['COMPLETE', 'PARTIAL'] },
    sourceSystem: { eq: 'senat_stenogram', in: ['senat_stenogram', 'cdep_stenogram'] },
    mandateKey: { in: ['one', 'two'] },
  };
  const terms = [
    { terms: { chamber: ['comun'] } },
    { range: { session_date: date } },
    { bool: { should: [year('2024'), year('2025')], minimum_should_match: 1 } },
    { terms: { availability: ['COMPLETE'] } },
    { terms: { source_system: ['senat_stenogram'] } },
    { terms: { mandate_key: ['one', 'two'] } },
  ];

  it('sends B exactly, with the speaker selection before grouping', () => {
    expect(request(input)).toEqual({
      from: 0,
      size: 100,
      timeout: '2s',
      collapse: { field: 'session_key' },
      track_total_hits: false,
      _source: ['session_key', 'text_hash'],
      query: { bool: { must, filter: terms } },
      sort: [{ _score: 'desc' }, { session_date: 'desc' }, { speech_key: 'asc' }],
    });
    expect(request({})).toEqual({
      ...rankedSpeechesBody('Q', {}),
      size: 100,
      timeout: '2s',
      collapse: { field: 'session_key' },
    });
    for (const [i, [key, value]] of Object.entries(input).entries()) {
      const copies = key === 'mandateKey' ? [speaker] : key === 'sourceSystem' ? [] : [preferred];
      expect(request({ [key]: value }).query.bool.filter).toEqual([...copies, terms[i]]);
    }
    // One site holds no second copy; both sites together do.
    const sourceSystem = { in: ['senat_stenogram', 'cdep_stenogram'] };
    const bothSites = { terms: { source_system: sourceSystem.in } };
    expect(request({ sourceSystem }).query.bool.filter).toEqual([preferred, bothSites]);
    const several = { ...input, sourceSystem };
    expect(request(several).query.bool.filter).toEqual([
      speaker,
      ...terms.map((term, i) => (i === 4 ? bothSites : term)),
    ]);
    const includeAlternateCaptures = { eq: true };
    expect(request({ includeAlternateCaptures }).query.bool.filter).toEqual([]);
    expect(request({ ...input, includeAlternateCaptures }).query.bool.filter).toEqual(terms);
    expect(request({ includeAlternateCaptures: { eq: false } }).query.bool.filter).toEqual([
      preferred,
    ]);
  });

  it('intersects operands, validates sitting fields and leaves A unchanged', () => {
    expect(
      request({
        availability: { eq: 'COMPLETE', in: ['PARTIAL'] },
        sourceSystem: { eq: 'senat_stenogram', in: [] },
        mandateKey: { eq: 'one', in: ['two'] },
      }).query.bool.filter
    ).toEqual([
      speaker,
      { terms: { availability: [] } },
      { terms: { source_system: [] } },
      { terms: { mandate_key: [] } },
    ]);
    expect(normalizeSittingFilter({ availability: { eq: 'unknown' } }).isErr()).toBe(true);
    expect(normalizeSittingFilter({ sourceSystem: { eq: 'unknown' } }).isErr()).toBe(true);
    expect(filters(input)).toEqual([speaker, ...terms.slice(0, 3), terms[5]]);
  });
});

describe('speech text', () => {
  it('blanks exactly thirteen decimal digits without moving surrounding text', () => {
    const code = syntheticCnp();
    const short = code.slice(1);
    const long = code + '0';
    expect(blankSpeechText(`  a${code}b ${short} ${long}  `)).toBe(
      `  a#############b ${short} ${long}  `
    );
    for (const digit of ['٣', '５', '𝟙']) {
      expect(blankSpeechText(digit.repeat(13))).toBe('#############');
      expect(blankSpeechText(digit + code)).toBe(digit + code);
    }
  });

  it('leaves no digit of a code in an excerpt, wherever the cut falls', () => {
    const code = syntheticCnp();
    const mark = '\uE000stea\uE001';
    const run = '#'.repeat(13);
    const text = `în ${code} stea ${code} final`;
    for (const fragment of [
      `${run} ${mark}`,
      `${mark} ${run}`,
      `în ${run} ${mark} ${run} final`,
      `### ${mark} #####`,
    ]) {
      const plain = fragment.replace(/[\uE000\uE001]/gu, '');
      const start = plain.indexOf('stea');
      expect(speechExcerpt(text, fragment)).toEqual({
        text: plain,
        matches: [{ start, end: start + 4 }],
      });
      expect(plain).not.toMatch(/\d/u);
    }
    // A fragment that still held digits of the code would not be found, so nothing is cut.
    expect(speechExcerpt(text, `${code.slice(-3)} ${mark}`)).toBeNull();
  });

  it('leaves no identity card in an excerpt, also when the words that name it are cut off', () => {
    const mark = '\uE000stea\uE001';
    const masked = cardStars(CARD.length);
    const text = `C.I. seria ${CARD} stea, contract seria ${CARD}`;
    // A fragment is found in the text before the mask; what stands around the card keeps its offsets.
    for (const [fragment, served] of [
      [`${CARD} ${mark}`, `${masked} stea`],
      [`nr. ${CARD_NUMBER} ${mark}, contract`, `${masked.slice(3)} stea, contract`],
      [`${mark}, contract seria ${CARD}`, `stea, contract seria ${CARD}`],
    ] as const) {
      const start = served.indexOf('stea');
      expect(speechExcerpt(text, fragment)).toEqual({
        text: served,
        matches: [{ start, end: start + 4 }],
      });
    }
  });

  it('never cuts inside a number, and never returns a text far above the size asked for', () => {
    const mark = '\uE000stea\uE001';
    for (const lead of ['٣', '𝟙', '7']) {
      const long = lead + syntheticCnp();
      expect(speechExcerpt(`${long} stea`, `${long.slice(-6)} ${mark}`)).toBeNull();
      expect(speechExcerpt(`stea ${long}`, `${mark} ${long.slice(0, 6)}`)).toBeNull();
      expect(speechExcerpt(`${long} stea`, `${long} ${mark}`)?.text).toBe(`${long} stea`);
    }
    const text = `stea ${'a '.repeat(1_000)}`;
    expect(speechExcerpt(text, text.replace('stea', mark))).toBeNull();
  });

  it('returns UTF-16 offsets or null when the fragment is not in the text', () => {
    expect(
      speechExcerpt('în 🌿 rouă și soare.', '🌿 \uE000rouă\uE001 și \uE000soare\uE001')
    ).toEqual({
      text: '🌿 rouă și soare',
      matches: [
        { start: 3, end: 7 },
        { start: 11, end: 16 },
      ],
    });
    for (const fragment of [
      '\uE000lună\uE001',
      'stea',
      '\uE000stea',
      'stea\uE001',
      '\uE000\uE000stea\uE001',
    ]) {
      expect(speechExcerpt('stea', fragment)).toBeNull();
    }
    expect(speechExcerpt('𝟙'.repeat(13) + ' stea', '\uE000stea\uE001')?.text).toBe('stea');
  });
});
