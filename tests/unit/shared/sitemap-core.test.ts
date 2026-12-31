/**
 * Shared Kernel — the sitemap key lists, the pure part: the step-1 types and their key patterns,
 * the 11-digit run, the order, the parts, the page argument, the freshness of a snapshot and its
 * cache lifetime, and the after-check of a final list.
 *
 * Every code below is invented.
 */
import { describe, expect, it } from 'vitest';

import {
  SITEMAP_MAX_AGE_MS,
  SITEMAP_PART_SIZE,
  SITEMAP_PIECE,
  SITEMAP_TYPES,
  checkFinalList,
  keptKeys,
  maxAgeSeconds,
  orderKeys,
  parsePart,
  partOf,
  partsFor,
  screenKeys,
  sitemapType,
  type InPieces,
} from '@/modules/shared/core/sitemap.js';

import { inventedCode } from '../../fixtures/sitemap.js';

const spec = (type: string) => {
  const found = sitemapType(type);
  if (found === null) throw new Error(`no type ${type}`);
  return found;
};

/** The list work as one step: its pieces one after another. */
const run = <T>(work: InPieces<T>): T => {
  for (;;) {
    const step = work.next();
    if (step.done === true) return step.value;
  }
};
const whole = {
  screenKeys: (...args: Parameters<typeof screenKeys>) => run(screenKeys(...args)),
  orderKeys: (...args: Parameters<typeof orderKeys>) => run(orderKeys(...args)),
  checkFinalList: (...args: Parameters<typeof checkFinalList>) => run(checkFinalList(...args)),
};

describe('sitemap: work in pieces', () => {
  const companies = spec('companies');
  /** Invented codes out of order: more than two pieces, none twice. */
  const many = Array.from({ length: 2 * SITEMAP_PIECE + 7 }, (_, i) =>
    String(1 + ((i * 7919) % 599_999))
  );
  const stops = (work: InPieces<unknown>): number => {
    let count = 0;
    while (work.next().done !== true) count += 1;
    return count;
  };

  it('stops after every piece of a long list, and never in a short one', () => {
    const ordered = whole.orderKeys(companies, many);
    for (const work of [
      (keys: readonly string[]) => screenKeys(companies, keys),
      (keys: readonly string[]) => keptKeys(keys, () => true),
      (keys: readonly string[]) => orderKeys(companies, keys),
      (keys: readonly string[]) => checkFinalList(companies, keys, 0),
    ]) {
      expect(stops(work(ordered))).toBeGreaterThanOrEqual(2);
      expect(stops(work(ordered.slice(0, SITEMAP_PIECE)))).toBe(0);
    }
  });

  it('answers as one go would', () => {
    const byNumber = [...many].sort((a, b) => Number(a) - Number(b));
    expect(whole.orderKeys(companies, many)).toEqual(byNumber);
    expect(run(keptKeys(many, (key) => key.endsWith('7')))).toEqual(
      many.filter((key) => key.endsWith('7'))
    );
    const screened = whole.screenKeys(companies, [...many, many[0], '0', '12345678901']);
    expect(screened.kept).toEqual(many);
    expect(screened.counts).toEqual({
      candidates: many.length + 3,
      duplicates: 1,
      droppedPattern: 1,
      droppedLongRun: 1,
    });
    expect(whole.checkFinalList(companies, byNumber, 0).isOk()).toBe(true);
    // The disorder and the double key stand on both sides of a piece's end.
    for (const at of [SITEMAP_PIECE, 2 * SITEMAP_PIECE]) {
      const swapped = [...byNumber];
      [swapped[at - 1], swapped[at]] = [byNumber[at] ?? '', byNumber[at - 1] ?? ''];
      expect(whole.checkFinalList(companies, swapped, 0).isErr()).toBe(true);
      const doubled = [...byNumber];
      doubled[at] = byNumber[at - 1] ?? '';
      expect(whole.checkFinalList(companies, doubled, 0).isErr()).toBe(true);
    }
  });
});

describe('sitemap: the step-1 types', () => {
  it('lists the step-1 types and then the companies, in a fixed order; contests are not one', () => {
    expect(SITEMAP_TYPES.map((t) => t.type)).toEqual([
      'entities',
      'procurement-institutions',
      'public-enterprises',
      'public-enterprise-authorities',
      'courts',
      'ins-datasets',
      'ins-territories',
      'elections',
      'election-places',
      'companies',
    ]);
    expect(sitemapType('election-contests')).toBeNull();
  });

  it('builds the companies with their own deadline and parts, and the index does not wait for them', () => {
    // Owner, 3 Dec 2026 (relayed by root): about 1.6M legal persons, one whole-edition statement.
    const companies = spec('companies');
    expect(companies).toMatchObject({
      organizationCodes: true,
      publicEntityStandsIn: false,
      nameMarkerGuard: false,
      pageNameGuard: false,
      maxParts: 64,
      buildDeadlineMs: 900_000,
      indexWaits: false,
    });
    for (const other of SITEMAP_TYPES.filter((t) => t.type !== 'companies')) {
      expect(other, other.type).toMatchObject({
        maxParts: 1,
        buildDeadlineMs: null,
        indexWaits: true,
      });
    }
  });

  it('marks the four organization-code types, and only them', () => {
    expect(SITEMAP_TYPES.filter((t) => t.organizationCodes).map((t) => t.type)).toEqual([
      'entities',
      'procurement-institutions',
      'public-enterprises',
      'public-enterprise-authorities',
      'companies',
    ]);
  });

  it('reads the name markers on the buyers only', () => {
    expect(SITEMAP_TYPES.filter((t) => t.nameMarkerGuard).map((t) => t.type)).toEqual([
      'procurement-institutions',
    ]);
  });

  it('lets a public-entity membership stand in for a missing directory row on the public-body types only', () => {
    expect(SITEMAP_TYPES.filter((t) => t.publicEntityStandsIn).map((t) => t.type)).toEqual([
      'entities',
      'procurement-institutions',
    ]);
  });

  it('knows no type by any other spelling', () => {
    expect(sitemapType('Courts')).toBeNull();
    expect(sitemapType(' courts')).toBeNull();
    expect(sitemapType('__proto__')).toBeNull();
    expect(sitemapType('constructor')).toBeNull();
  });
});

describe('sitemap: screening the candidates of a type', () => {
  it('keeps the keys of its pattern, as they are, and counts each drop by its cause', () => {
    const screened = whole.screenKeys(spec('entities'), [
      '9921005',
      '9921005',
      '09921005',
      'RO9921005',
      ' 9921005',
      '99210050012',
      '',
      '7',
    ]);
    expect(screened.kept).toEqual(['9921005', '7']);
    expect(screened.counts).toEqual({
      candidates: 8,
      duplicates: 1,
      droppedPattern: 4,
      droppedLongRun: 1,
    });
  });

  it('drops a run of 11 or more digits in any key, whatever the type pattern allows', () => {
    const courts = whole.screenKeys(spec('courts'), ['TRIB12345678901', 'TRIB1234567890', 'CA12']);
    expect(courts.kept).toEqual(['TRIB1234567890', 'CA12']);
    expect(courts.counts.droppedLongRun).toBe(1);
    const datasets = whole.screenKeys(spec('ins-datasets'), ['A12345678901B', 'POP105A']);
    expect(datasets.kept).toEqual(['POP105A']);
    expect(datasets.counts.droppedLongRun).toBe(1);
  });

  it('holds each type to the pattern its page accepts', () => {
    const cases: readonly (readonly [string, readonly string[], readonly string[]])[] = [
      ['public-enterprises', ['12', '9921004'], ['7', '012', 'RO12']],
      ['courts', ['TRIB', 'CA12'], ['1TRIB', 'TRI', 'TR-IB', 'TRIB/1']],
      ['ins-datasets', ['POP105A', 'A_B.C-1'], ['pop105a', 'POP 105', '-POP']],
      ['ins-territories', ['1', '179132'], ['0179', '1791320', '17913a']],
      [
        'elections',
        ['ro:local:2024', 'ro:local:2024:2024-06-09'],
        ['ro:Local:2024', 'ro:local:24', 'ro:local:2024:2024-6-9'],
      ],
      ['election-places', ['1', '1791320'], ['01', '17913200']],
    ];
    for (const [type, accepted, refused] of cases) {
      const screened = whole.screenKeys(spec(type), [...accepted, ...refused]);
      expect(screened.kept, type).toEqual(accepted);
      expect(screened.counts.droppedPattern, type).toBe(refused.length);
    }
  });

  it('drops a key that is not a string', () => {
    const screened = whole.screenKeys(spec('courts'), ['TRIB', null, 12, undefined] as never);
    expect(screened.kept).toEqual(['TRIB']);
    expect(screened.counts.droppedPattern).toBe(3);
  });
});

describe('sitemap: the order', () => {
  it('orders the codes of a numeric type by value, without leading-zero tricks', () => {
    expect(whole.orderKeys(spec('entities'), ['100', '9', '99', '10', '9921005'])).toEqual([
      '9',
      '10',
      '99',
      '100',
      '9921005',
    ]);
  });

  it('orders the keys of a text type by code unit, case included', () => {
    expect(whole.orderKeys(spec('courts'), ['TRIB', 'CAPB', 'Trib', 'CA12'])).toEqual([
      'CA12',
      'CAPB',
      'TRIB',
      'Trib',
    ]);
  });

  it('returns a new array and leaves its input as it was', () => {
    const input = ['2', '1'];
    expect(whole.orderKeys(spec('entities'), input)).toEqual(['1', '2']);
    expect(input).toEqual(['2', '1']);
  });
});

describe('sitemap: parts', () => {
  it('splits at 50,000 keys a part, and an empty list is one empty part', () => {
    expect(SITEMAP_PART_SIZE).toBe(50_000);
    expect(partsFor(0)).toBe(1);
    expect(partsFor(1)).toBe(1);
    expect(partsFor(50_000)).toBe(1);
    expect(partsFor(50_001)).toBe(2);
    expect(partsFor(100_000)).toBe(2);
    expect(partsFor(100_001)).toBe(3);
  });

  it('serves a part by its 1-based number, and nothing outside the range', () => {
    const keys = Array.from({ length: 50_002 }, (_, i) => `k${String(i + 1)}`);
    expect(partOf(keys, 1)?.length).toBe(50_000);
    expect(partOf(keys, 2)).toEqual(['k50001', 'k50002']);
    expect(partOf(keys, 3)).toBeNull();
    expect(partOf(keys, 0)).toBeNull();
    expect(partOf([], 1)).toEqual([]);
    expect(partOf([], 2)).toBeNull();
  });

  it('reads the page argument: absent is 1; a positive integer of at most 6 digits; nothing else', () => {
    expect(parsePart(undefined)).toBe(1);
    expect(parsePart('1')).toBe(1);
    expect(parsePart('12')).toBe(12);
    expect(parsePart('999999')).toBe(999_999);
    for (const bad of ['0', '01', '-1', '1.0', '1e3', ' 1', '1 ', '', '1000000', 'one', ['1'], 2]) {
      expect(parsePart(bad), String(bad)).toBeNull();
    }
  });
});

describe('sitemap: freshness and cache lifetime', () => {
  it('lets a snapshot live 24 hours', () => {
    expect(SITEMAP_MAX_AGE_MS).toBe(24 * 60 * 60 * 1000);
  });

  it('caps the public lifetime at an hour and at what is left of the snapshot', () => {
    const now = 1_000_000_000;
    expect(maxAgeSeconds(now + 5 * 3_600_000, now)).toBe(3600);
    expect(maxAgeSeconds(now + 3_600_000, now)).toBe(3600);
    expect(maxAgeSeconds(now + 1_800_500, now)).toBe(1800);
    expect(maxAgeSeconds(now + 999, now)).toBe(0);
    expect(maxAgeSeconds(now, now)).toBe(0);
    expect(maxAgeSeconds(now - 1, now)).toBe(0);
  });
});

describe('sitemap: the after-check of a final list', () => {
  it('passes an ordered list of distinct keys of the type, within one part budget', () => {
    expect(whole.checkFinalList(spec('entities'), ['7', '9921005'], 0).isOk()).toBe(true);
    expect(whole.checkFinalList(spec('courts'), [], 0).isOk()).toBe(true);
  });

  it('fails on a key with an 11-digit run, a key off the pattern, disorder, a duplicate or persons', () => {
    const failures: readonly (readonly [string, readonly string[], number])[] = [
      ['an 11-digit run', ['TRIB12345678901'], 0],
      ['off the pattern', ['07'], 0],
      ['out of order', ['9921005', '7'], 0],
      ['a duplicate', ['7', '7'], 0],
      ['a person code found on the final list', ['7'], 1],
    ];
    for (const [why, keys, persons] of failures) {
      const type = why === 'an 11-digit run' ? 'courts' : 'entities';
      expect(whole.checkFinalList(spec(type), keys, persons).isErr(), why).toBe(true);
    }
  });

  it('fails on more keys than the type allows: one part for step 1, 64 for the companies', () => {
    // SIRUTA codes, not company codes: one part for every step-1 type.
    const keys = Array.from({ length: 50_001 }, (_, i) => String(i + 1));
    expect(whole.checkFinalList(spec('ins-territories'), keys, 0).isErr()).toBe(true);
    expect(whole.checkFinalList(spec('ins-territories'), keys.slice(0, 50_000), 0).isOk()).toBe(
      true
    );
    // Invented company codes (an invalid check digit), in order.
    const companies = Array.from({ length: 50_001 }, (_, i) => inventedCode(9_900_000 + i));
    expect(whole.checkFinalList(spec('companies'), companies, 0).isOk()).toBe(true);
    const tooMany = { ...spec('companies'), maxParts: 1 };
    expect(whole.checkFinalList(tooMany, companies, 0).isErr()).toBe(true);
  });

  it('names no key in its failure', () => {
    const failed = whole.checkFinalList(spec('entities'), ['9921005', '7'], 0);
    expect(failed.isErr()).toBe(true);
    expect(failed._unsafeUnwrapErr()).not.toContain('9921005');
    expect(failed._unsafeUnwrapErr()).not.toContain('7');
  });
});
