import { describe, expect, it } from 'vitest';

import { toCsvRow } from '@/common/csv.js';

describe('toCsvRow', () => {
  it('keeps every value in its own cell, on one line, and never as a formula', () => {
    expect(toCsvRow(['a\rb', 'a\r\nb', 'a\nb', 'a\tb', 'a,b', 'a"b', '=1+1', null, 0])).toBe(
      'a b,a b,a b,a b,"a,b","a""b",\'=1+1,,0'
    );
  });
});
