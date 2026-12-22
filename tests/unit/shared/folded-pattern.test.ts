import { describe, expect, it } from 'vitest';

import { foldDiacritics, foldedPattern } from '@/modules/shared/index.js';

const matches = (pattern: string, value: string): boolean => new RegExp(pattern, 'u').test(value);

describe('foldedPattern', () => {
  it('finds a name with any accent, typed with or without it', () => {
    for (const [name, typed] of [
      ['Test Sándor', 'sandor'],
      ['Test Sándor', 'Sándor'],
      ['Test Szőke', 'szoke'],
      ['TEST ȘTEFĂNIŢĂ', 'stefanita'],
      ['sesizatã de Curte', 'sesizată'],
      ['Müller-Łuk', 'muller-łuk'],
    ] as const) {
      expect(matches(foldedPattern(typed), name), `${typed} in ${name}`).toBe(true);
    }
    expect(matches(foldedPattern('sandor'), 'Test Sandru')).toBe(false);
  });

  it('agrees with foldDiacritics for every accented Latin letter', () => {
    const ranges = [
      [0xc0, 0x24f],
      [0x1e00, 0x1eff],
    ] as const;
    let checked = 0;
    for (const [first, last] of ranges) {
      for (let code = first; code <= last; code += 1) {
        const letter = String.fromCodePoint(code);
        const folded = foldDiacritics(letter);
        if (folded.length !== 1) continue;
        checked += 1;
        expect(matches(`^${foldedPattern(folded)}$`, letter), letter).toBe(true);
        expect(matches(`^${foldedPattern(letter)}$`, letter), letter).toBe(true);
        expect(matches(`^${foldedPattern(folded === 'q' ? 'w' : 'q')}$`, letter), letter).toBe(
          false
        );
      }
    }
    expect(checked).toBeGreaterThan(500);
    for (const [name, typed] of [
      ['Sǎtmar', 'satmar'],
      ['Nguyễn', 'nguyen'],
    ] as const) {
      expect(matches(foldedPattern(typed), name)).toBe(true);
    }
  });

  it('is empty when nothing is left to match, and stops after 200 characters', () => {
    for (const nothing of ['', '  ', '\u0301', '´']) expect(foldedPattern(nothing)).toBe('');
    const long = 'lege '.repeat(100);
    expect(foldedPattern(long)).toBe(foldedPattern(long.slice(0, 200) + 'xyz'));
    expect(matches(foldedPattern(long), long.slice(0, 199))).toBe(false);
  });

  it('matches everything that is not a letter literally', () => {
    const typed = 'nr. 5/2026 (a+b) [c] {2} ^$ | \\ * ? % _ -';
    expect(matches(`^${foldedPattern(typed)}$`, typed.toUpperCase())).toBe(true);
    for (const [pattern, value] of [
      ['.', 'x'],
      ['a*', 'aa'],
      ['%', 'abc'],
      ['(?i)a', 'A'],
      ['***=a', 'a'],
    ] as const) {
      expect(matches(foldedPattern(pattern), value), pattern).toBe(false);
    }
  });
});
