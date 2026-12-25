/**
 * The API's CNP mask (owner decision of 30 Nov 2026). Every code here is synthetic: built from
 * made-up digits with the checksum computed below, no real person's.
 */

import { describe, expect, it } from 'vitest';

import {
  CNP_PLACEHOLDER,
  inputHoldsCnp,
  isValidCnp,
  maskCnpDeep,
  maskCnpForLog,
  maskCnpJson,
  maskCnpRuns,
  purchaseInputHoldsCnp,
  toolInputHoldsCnp,
} from '@/common/privacy/cnp.js';

/** Parses a body this test built or received (trusted test data). */
const parse = (text: string): unknown =>
  // eslint-disable-next-line no-restricted-syntax -- the test parses a body it just produced
  JSON.parse(text);

const WEIGHTS = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];
/** A synthetic CNP: 12 chosen digits plus their control digit. */
const cnp = (twelve: string): string => {
  const sum = WEIGHTS.reduce((acc, w, i) => acc + Number(twelve.charAt(i)) * w, 0);
  const rest = sum % 11;
  return `${twelve}${String(rest === 10 ? 1 : rest)}`;
};

const A = cnp('180010140123'); // 1800101401237
const B = cnp('290123047001'); // 2|90|12|30|47|001: county 47 (old Bucharest sector 7): still masked
const C = cnp('512123170045'); // county 70
const wrongControl = (code: string): string =>
  `${code.slice(0, 12)}${String((Number(code.slice(12)) + 1) % 10)}`;

describe('isValidCnp', () => {
  it('accepts the synthetic codes, whatever the county', () => {
    expect(A).toBe('1800101401237');
    for (const code of [A, B, C]) expect(isValidCnp(code)).toBe(true);
  });

  it('refuses a wrong control digit, month, day, first digit or length', () => {
    expect(isValidCnp(wrongControl(A))).toBe(false);
    expect(isValidCnp(cnp('180130140123'))).toBe(false); // month 13
    expect(isValidCnp(cnp('180000140123'))).toBe(false); // month 00
    expect(isValidCnp(cnp('180010040123'))).toBe(false); // day 00
    expect(isValidCnp(cnp('180132440123'))).toBe(false); // month 13, day 24
    expect(isValidCnp(cnp('180013440123'))).toBe(false); // day 34
    expect(isValidCnp(cnp('080010140123'))).toBe(false); // first digit 0
    expect(isValidCnp(A.slice(0, 12))).toBe(false);
    expect(isValidCnp(`${A}0`)).toBe(false);
    expect(isValidCnp(`${A.slice(0, 6)}x${A.slice(7)}`)).toBe(false);
  });
});

describe('the checksum remainder 10', () => {
  it('maps to control digit 1', () => {
    // 180010140018: weighted sum mod 11 is 10, so its control digit is 1, not 0.
    expect(isValidCnp('1800101400181')).toBe(true);
    expect(isValidCnp('1800101400180')).toBe(false);
  });
});

describe('maskCnpRuns', () => {
  it('masks each valid run with the same-length placeholder', () => {
    const text = `Subsemnatul, CNP ${A}, domiciliat; martor ${B}.`;
    const masked = maskCnpRuns(text);
    expect(masked.count).toBe(2);
    expect(masked.text).toBe(
      `Subsemnatul, CNP ${CNP_PLACEHOLDER}, domiciliat; martor ${CNP_PLACEHOLDER}.`
    );
    expect(masked.text.length).toBe(text.length);
    expect(CNP_PLACEHOLDER).toHaveLength(13);
    expect(/[0-9]/u.test(CNP_PLACEHOLDER)).toBe(false);
  });

  it('leaves invalid runs and runs inside longer digit strings', () => {
    const text = `nr. ${wrongControl(A)} / ${A}9 / 9${A} / ${A.slice(0, 12)}`;
    expect(maskCnpRuns(text)).toEqual({ text, count: 0 });
  });

  it('masks a run glued to letters, and around multibyte text', () => {
    const text = `CNP${A}ă — șțî ${B}🙂${C}`;
    const masked = maskCnpRuns(text);
    expect(masked.count).toBe(3);
    expect(masked.text).toBe(`CNP${CNP_PLACEHOLDER}ă — șțî ${CNP_PLACEHOLDER}🙂${CNP_PLACEHOLDER}`);
  });

  it('leaves a run inside a hex token of 16+ characters with a letter (a hash)', () => {
    const sha = `ab${A}cdef0123456789abcdef0123456789abcdef0123456789ab`;
    expect(maskCnpRuns(`sha256 ${sha}`).count).toBe(0);
    // 15 characters: not a hash, masked.
    expect(maskCnpRuns(`ab${A}`).count).toBe(1);
  });

  it('is idempotent', () => {
    const once = maskCnpRuns(`x ${A} y`).text;
    expect(maskCnpRuns(once)).toEqual({ text: once, count: 0 });
  });
});

describe('decimal numbers (root, 30 Nov: only a bare JSON number or a whole-decimal string)', () => {
  it('a money field whose digits pass the CNP test stays, as a string or a bare number', () => {
    const body = JSON.stringify({ valueRon: `${A}.45`, neg: `-${A}.45`, small: `${A}.5` });
    expect(maskCnpJson(`${body.slice(0, -1)},"n":${A}.45,"m":-${A}.45}`).count).toBe(0);
    const value = { valueRon: `${A}.45`, n: Number(`${A}.45`) };
    expect(maskCnpDeep(value).value).toBe(value);
    expect(inputHoldsCnp({ minValue: `${A}.45`, max: Number(`${A}.45`) })).toBe(false);
  });

  it('the same digits inside longer text are masked, decimal or not', () => {
    for (const prose of [
      `plătit ${A}.45 lei`,
      `x.${A}`,
      `${A},5`,
      `CNP ${A}.`,
      `${A}.45 `,
      ` ${A}.45`,
    ]) {
      expect(maskCnpRuns(prose).count).toBe(1);
      expect(maskCnpJson(JSON.stringify({ t: prose })).count).toBe(1);
      expect(maskCnpDeep({ t: prose }).count).toBe(1);
      expect(inputHoldsCnp(prose)).toBe(true);
    }
  });

  it('a whole decimal whose value is a CNP, or whose fraction holds one, is masked and refused', () => {
    // Integral values (as JavaScript reads them), and a CNP in the fraction (two CNPs).
    for (const whole of [`${A}.0`, `${A}.00`, `${A}.00001`, `${A}.${B}`, `0.${A}`, `-${A}.0`]) {
      const json = maskCnpJson(JSON.stringify({ v: whole }));
      expect(json.count).toBeGreaterThan(0);
      expect(inputHoldsCnp(parse(json.text))).toBe(false);
      const deep = maskCnpDeep({ v: whole });
      expect(deep.count).toBeGreaterThan(0);
      expect(inputHoldsCnp(deep.value)).toBe(false);
      expect(inputHoldsCnp(whole)).toBe(true);
    }
    // Bare numbers: an integral decimal and a CNP fraction.
    const bare = maskCnpJson(`{"a":${A}.0,"b":${A}.00,"c":${A}.${B},"d":0.${A}}`);
    expect(bare.count).toBe(4);
    expect(parse(bare.text)).toEqual({
      a: CNP_PLACEHOLDER,
      b: CNP_PLACEHOLDER,
      c: CNP_PLACEHOLDER,
      d: CNP_PLACEHOLDER,
    });
    expect(maskCnpDeep({ n: Number(`${A}.0`), f: Number(`0.${A}`) }).count).toBe(2);
  });

  it('a bare integer, and a whole-decimal string that rounds to a CNP as an input, still count', () => {
    expect(maskCnpJson(`{"n":${A}}`).count).toBe(1);
    expect(inputHoldsCnp(`${String(Number(A) - 1)}.99999`)).toBe(true);
  });
});

describe('maskCnpForLog', () => {
  it('masks a run glued to hex letters too (no hash exception in logs)', () => {
    expect(maskCnpForLog(`/x/face${A}`)).toBe(`/x/face${CNP_PLACEHOLDER}`);
    expect(maskCnpRuns(`/x/face${A}`).count).toBe(0);
  });
});

describe('maskCnpJson', () => {
  it('masks inside strings with the same length, and the body still parses', () => {
    const body = JSON.stringify({ text: `a ${A} b`, nested: [B], sha: 'f'.repeat(64) });
    const masked = maskCnpJson(body);
    expect(masked.count).toBe(2);
    expect(masked.text.length).toBe(body.length);
    expect(parse(masked.text)).toEqual({
      text: `a ${CNP_PLACEHOLDER} b`,
      nested: [CNP_PLACEHOLDER],
      sha: 'f'.repeat(64),
    });
  });

  it('quotes the placeholder for a bare number, so the body still parses', () => {
    const body = `{"id":${A},"neg":-${B},"exp":${C}e0,"float":${C}.5,"ok":1234567890123,"list":[${A}]}`;
    const masked = maskCnpJson(body);
    expect(masked.count).toBe(4);
    expect(parse(masked.text)).toEqual({
      id: CNP_PLACEHOLDER,
      neg: CNP_PLACEHOLDER,
      exp: CNP_PLACEHOLDER,
      float: Number(`${C}.5`), // a decimal is not a CNP
      ok: 1234567890123,
      list: [CNP_PLACEHOLDER],
    });
  });

  it('handles escapes: an escaped quote does not end the string, an escape is a boundary', () => {
    const body = JSON.stringify({ t: `"${A}"\n${B}\\`, u: `\u0001${C}` });
    const masked = maskCnpJson(body);
    expect(masked.count).toBe(3);
    expect(parse(masked.text)).toEqual({
      t: `"${CNP_PLACEHOLDER}"\n${CNP_PLACEHOLDER}\\`,
      u: `\u0001${CNP_PLACEHOLDER}`,
    });
  });

  it('a malformed unicode escape does not hide the digits after it', () => {
    expect(maskCnpJson(`{"a":"\\\\u12${A}"}`).count).toBe(0); // escaped backslash: text, then a 15-char run
    expect(maskCnpJson(`{"a":"\\u1${A}"}`).count).toBe(0); // joins "1": 14 digits, no CNP
    expect(maskCnpJson(`{"a":"\\uZ${A}"}`).count).toBe(1);
  });

  it('still masks text that is not well-formed JSON', () => {
    expect(maskCnpJson(`{"a": "${A}`).count).toBe(1);
    expect(maskCnpJson(`data: ${A} "${B}`).count).toBe(2);
  });

  it('every masked JSON body parses (mixed strings and numbers)', () => {
    const values = [A, B, C, wrongControl(A)];
    for (let k = 0; k < 64; k += 1) {
      const pick = (n: number): string => values[(k + n) % values.length] ?? A;
      const doc = {
        n: Number(pick(0)),
        s: `${pick(1)} ${pick(2)}`,
        arr: [Number(pick(3)), pick(0), { deep: `x${pick(1)}y` }],
        sha: `${pick(2)}abcdef0123456789`,
      };
      const masked = maskCnpJson(JSON.stringify(doc));
      expect(() => parse(masked.text)).not.toThrow();
      expect(inputHoldsCnp(parse(masked.text))).toBe(
        // The hash-glued run is left alone by design; nothing else survives.
        isValidCnp(pick(2))
      );
    }
  });
});

describe('maskCnpDeep', () => {
  it('masks strings and numbers in a nested value, and keeps an unchanged value as is', () => {
    const value = { a: [`x ${A}`, Number(B)], b: { c: 7, d: null, e: true } };
    const masked = maskCnpDeep(value);
    expect(masked.count).toBe(2);
    expect(masked.value).toEqual({ a: [`x ${CNP_PLACEHOLDER}`, CNP_PLACEHOLDER], b: value.b });
    class Item {
      constructor(readonly code: number) {}
    }
    const odd = maskCnpDeep({ [`k${A}`]: 1, item: new Item(Number(A)), at: new Date(0) });
    expect(odd.value).toEqual({
      [`k${CNP_PLACEHOLDER}`]: 1,
      item: { code: CNP_PLACEHOLDER },
      at: '1970-01-01T00:00:00.000Z',
    });
    // toJSON is called with its key (as JSON.stringify does); one returning itself does not loop.
    const keyed = { item: { toJSON: (key: string) => (key === 'item' ? Number(A) : 0) } };
    expect(maskCnpDeep(keyed).value).toEqual({ item: CNP_PLACEHOLDER });
    const selfish = {
      toJSON(): unknown {
        return this;
      },
      n: Number(A),
    };
    expect(maskCnpDeep(selfish).value).toMatchObject({ n: CNP_PLACEHOLDER });
    // Kept keys (correlation ids) are not masked.
    expect(
      maskCnpDeep(
        { id: `call_${A}`, text: A, input: { id: A } },
        { keepKeys: new Set(['id']), keepKeysMaxDepth: 0 }
      ).value
    ).toEqual({ id: `call_${A}`, text: CNP_PLACEHOLDER, input: { id: CNP_PLACEHOLDER } });
    const clean = { a: 'nothing', n: 1234567890123 };
    expect(maskCnpDeep(clean).value).toBe(clean);
  });
});

describe('inputHoldsCnp', () => {
  it('finds a CNP in a string, a number, a key or a nested value', () => {
    expect(inputHoldsCnp(A)).toBe(true);
    expect(inputHoldsCnp(Number(A))).toBe(true);
    expect(inputHoldsCnp({ filter: { cui: { eq: Number(B) } } })).toBe(true);
    expect(inputHoldsCnp({ [`k${C}`]: 1 })).toBe(true);
    expect(inputHoldsCnp(`query { company(cui: "${A}") { name } }`)).toBe(true);
    // No hash exception on input: refused, not served.
    expect(inputHoldsCnp(`abcdef${A}abcdef`)).toBe(true);
    // A GraphQL literal written through an escape or an exponent.
    expect(inputHoldsCnp(`{ company(cui: "\\u0031${A.slice(1)}") { name } }`)).toBe(true);
    expect(inputHoldsCnp(`{ company(cui: "\\u{31}${A.slice(1)}") { name } }`)).toBe(true);
    expect(inputHoldsCnp(`{ x(n: 1.${A.slice(1)}e12) }`)).toBe(true);
    expect(inputHoldsCnp(`{ x(n: ${A.slice(0, 7)}.${A.slice(7)}e6) }`)).toBe(true);
    expect(inputHoldsCnp('{ x(n: 1.5e3, m: 2e21) }')).toBe(false);
    // Rounded by JavaScript to the integer (a GraphQL Float), and the 8-hex braced escape.
    expect(inputHoldsCnp(`{ x(n: ${String(Number(A) - 1)}.99999) }`)).toBe(true);
    expect(inputHoldsCnp(`{ x(n: 1.${A.slice(1)}00001e12) }`)).toBe(true);
    expect(inputHoldsCnp(`{ c(cui: "\\u{00000031}${A.slice(1)}") }`)).toBe(true);
  });

  it('scans a long digit run in linear time (no regex backtracking)', () => {
    const long = `${'7'.repeat(200_000)} name ${'1.'.repeat(50_000)}e`;
    const started = performance.now();
    expect(inputHoldsCnp(long)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('passes ordinary inputs', () => {
    expect(inputHoldsCnp({ cui: '14841555', q: 'spital 2024', page: 2 })).toBe(false);
    expect(inputHoldsCnp(wrongControl(A))).toBe(false);
    expect(inputHoldsCnp(`${A}0`)).toBe(false);
    expect(inputHoldsCnp(null)).toBe(false);
  });
});

describe('a purchase id among named inputs', () => {
  // Made-up ids: 64 hex characters around a synthetic code, or around a number that reads as one.
  const withRun = `ab${A}cd`.padEnd(64, 'f');
  const withNumber = 'a273103e7b'.padEnd(64, 'c');
  const ids = [withRun, withNumber, 'a1430728e6b'.padEnd(64, 'd')];

  it('is not read for digits when it is the value of purchaseId, and only then', () => {
    for (const id of ids) {
      expect(id).toHaveLength(64);
      expect(inputHoldsCnp(id)).toBe(true);
      expect(inputHoldsCnp({ purchaseId: id })).toBe(true);
      expect(purchaseInputHoldsCnp({ purchaseId: id })).toBe(false);
      expect(purchaseInputHoldsCnp({ purchaseId: id, page: 1, q: 'apa' })).toBe(false);
    }
  });

  it('reads everything else as any input', () => {
    const refused: unknown[] = [
      { purchaseId: A },
      { purchaseId: `see ${withRun}` },
      { purchaseId: withRun.slice(1) },
      { purchaseId: `${withRun}f` },
      { purchaseId: withRun.toUpperCase() },
      { purchaseId: withRun.replace('f', 'g') },
      { purchaseId: withRun.replace('18', String.raw`\u00318`) },
      { purchaseId: [withRun] },
      { purchaseId: withRun, q: A },
      { purchaseId: withRun, other: withNumber },
      { filter: { purchaseId: withRun } },
      { id: withRun },
      [{ purchaseId: withRun }],
      withRun,
    ];
    for (const input of refused) expect(purchaseInputHoldsCnp(input)).toBe(true);
    for (const input of [undefined, null, {}, { purchaseId: 7 }, { purchaseId: 'DA12345678' }])
      expect(purchaseInputHoldsCnp(input)).toBe(false);
  });

  it('for tools: the purchase tool alone', () => {
    const tool = 'get_procurement_da_purchase';
    expect(toolInputHoldsCnp(tool, { purchaseId: withRun })).toBe(false);
    expect(toolInputHoldsCnp(tool, { purchaseId: withRun, note: A })).toBe(true);
    expect(toolInputHoldsCnp('list_procurement_da_purchases', { purchaseId: withRun })).toBe(true);
    expect(toolInputHoldsCnp(undefined, { purchaseId: withRun })).toBe(true);
  });
});

describe('the known false-mask cost', () => {
  it('about 0.37% of random 13-digit numbers pass the checks (12% × 31% × 10%)', () => {
    // xorshift32: deterministic, integer only.
    let seed = 0x2f6b_1d3a;
    const next = (): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed >>> 0;
    };
    const SAMPLES = 400_000;
    let passed = 0;
    for (let k = 0; k < SAMPLES; k += 1) {
      let run = String(1 + (next() % 9));
      for (let d = 1; d < 13; d += 1) run += String(next() % 10);
      if (isValidCnp(run)) passed += 1;
    }
    // Recorded: 0.372% expected; the sample lands within ±0.03 points of it.
    expect(passed / SAMPLES).toBeGreaterThan(0.0034);
    expect(passed / SAMPLES).toBeLessThan(0.004);
  });
});
