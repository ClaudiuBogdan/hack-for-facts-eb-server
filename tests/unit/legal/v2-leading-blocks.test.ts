/** The masthead's blocks from the first characters of a chunk: the same run as from the whole one, or null. */
import { describe, expect, it } from 'vitest';

import { leadingBlocksOf } from '@/modules/legal/core/v2/leading-blocks.js';

const block = (kind: string, text = kind) => ({
  kind,
  span: [0, text.length],
  content: [{ text, span: [0, text.length] }],
});
const den = block('titlu_act');
const sub = block('subtitlu_act');
const emt = block('emitent');
const pub = block('publicare');
const par = block('paragraf', 'text "cu" {acolade] și \\ bare');
const art = block('articol');
const chunk = (...blocks: unknown[]) =>
  JSON.stringify({ format: 'x', head: { blocks: [1], note: '"blocks":[' }, blocks, marks: [] });
const kinds = (text: string) =>
  leadingBlocksOf(text, 8)?.map((b) => (b as { kind: string }).kind) ?? null;

describe('leadingBlocksOf', () => {
  it('takes the leading masthead blocks', () => {
    expect(kinds(chunk(den, sub, emt, pub, par, art))).toEqual([
      'titlu_act',
      'subtitlu_act',
      'emitent',
      'publicare',
    ]);
    expect(kinds(chunk(emt, par))).toEqual(['emitent']);
    expect(kinds(chunk(par, den))).toEqual([]);
    expect(kinds(chunk())).toEqual([]);
  });

  it('goes on through the issuer when the title opens and only plain lines stand between', () => {
    expect(kinds(chunk(den, par, par, emt, pub, art))).toEqual([
      'titlu_act',
      'paragraf',
      'paragraf',
      'emitent',
    ]);
    // another kind before the issuer, no issuer, or no title: the plain run
    expect(kinds(chunk(den, par, art, emt))).toEqual(['titlu_act']);
    expect(kinds(chunk(den, par, par))).toEqual(['titlu_act']);
    expect(kinds(chunk(sub, par, emt))).toEqual(['subtitlu_act']);
  });

  it('counts eight blocks at most', () => {
    const lines = Array.from({ length: 7 }, () => par);
    expect(kinds(chunk(den, ...lines, emt))).toEqual(['titlu_act']);
    expect(kinds(chunk(den, ...lines.slice(1), emt))).toHaveLength(8);
  });

  it('says so when the characters do not decide, and never guesses', () => {
    const text = chunk(den, par, emt, pub, art);
    const whole = kinds(text);
    let decided = 0;
    for (let n = 0; n <= text.length; n += 1) {
      const some = kinds(text.slice(0, n));
      if (some === null) continue;
      decided += 1;
      expect(some).toEqual(whole);
    }
    expect(decided).toBeGreaterThan(50);
    expect(kinds(text.slice(0, 90))).toBeNull();
  });

  it('leaves everything else to the full read', () => {
    for (const text of [
      '',
      'text',
      '[]',
      '{}',
      '{"blocks":{}}',
      '{"blocks":["x"]}',
      '{"blocks":[{"kind":}]}',
      '{"a":[{"b":"}"}],"c":1.5,"d":null}',
      // what jsonb refuses
      chunk(block('titlu_act', 'a\u0000b'), emt, par),
      chunk(den, emt, par).replace('[0,', '[0e9999,'),
    ])
      expect(leadingBlocksOf(text, 8), text).toBeNull();
    // spaces and other keys before the list are read
    expect(
      kinds(`{ "a" : 1.5, "b" : null , "blocks" : [ ${JSON.stringify(den)} , {"kind":"x"} ] }`)
    ).toEqual(['titlu_act']);
  });
});
