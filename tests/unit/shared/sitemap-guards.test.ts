/**
 * Shared Kernel — the sitemap guards' call of the name mask's natural-person-form function: in
 * batches of at most 1,000 codes, every code asked once, and its error returned as the guard's.
 * The directory rule's SQL is proven on the real schema (`sitemap-lists.pg.test.ts`).
 *
 * Every code below is invented.
 */
import {
  Kysely,
  DummyDriver,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { serviceUnavailable } from '@/modules/shared/core/errors.js';
import { sitemapType } from '@/modules/shared/core/sitemap.js';
import { makeSitemapGuards, SITEMAP_GUARD_BATCH } from '@/modules/shared/shell/sitemap/guards.js';

import { inventedCode, namingIdentity } from '../../fixtures/sitemap.js';

import type { NaturalPersonFormRepo } from '@/modules/shared/core/ports.js';
import type { ProdDatabase } from '@/modules/shared/index.js';

const db = new Kysely<ProdDatabase>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (d) => new PostgresIntrospector(d),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

const spec = (type: string) => {
  const found = sitemapType(type);
  if (found === null) throw new Error(type);
  return found;
};

const codes = (n: number): string[] =>
  Array.from({ length: n }, (_, i) => inventedCode(9_950_000 + i));

/** The identity read of the page names, for the guards that never ask it. */
const UNUSED_IDENTITY = namingIdentity({});

/** Two codes the fake function gives, on either side of the first batch boundary. */
const picked = [codes(2_500)[999] ?? '', codes(2_500)[2_001] ?? ''] as const;

describe('sitemap guards: the natural-person-form function', () => {
  it('asks it in batches of at most 1,000, each code once, and keeps every code it gives', async () => {
    const asked: string[][] = [];
    const forms: NaturalPersonFormRepo = {
      naturalPersonCodes: async (cuis) => {
        const batch = [...cuis].filter((c): c is string => typeof c === 'string');
        asked.push(batch);
        return ok(new Set(batch.filter((c) => c === picked[0] || c === picked[1])));
      },
    };
    const all = codes(2_500);
    const found = await makeSitemapGuards(db, forms, UNUSED_IDENTITY, { batch: 1_000 }).personCodes(
      all,
      () => true
    );
    expect(asked.map((batch) => batch.length)).toEqual([1_000, 1_000, 500]);
    expect(asked.flat()).toEqual(all);
    expect([...found._unsafeUnwrap()].sort()).toEqual([...picked].sort());
  });

  it('asks 50,000 codes a statement by default: a whole part', async () => {
    const asked: number[] = [];
    const forms: NaturalPersonFormRepo = {
      naturalPersonCodes: async (cuis) => {
        asked.push([...cuis].length);
        return ok(new Set<string>());
      },
    };
    expect(SITEMAP_GUARD_BATCH).toBe(50_000);
    await makeSitemapGuards(db, forms, UNUSED_IDENTITY).personCodes(codes(50_001), () => true);
    expect(asked).toEqual([50_000, 1]);
  });

  it('returns its error, and asks no further batch', async () => {
    let calls = 0;
    const forms: NaturalPersonFormRepo = {
      naturalPersonCodes: async () => {
        calls += 1;
        return err(serviceUnavailable('the registry forms could not be read'));
      },
    };
    const found = await makeSitemapGuards(db, forms, UNUSED_IDENTITY).personCodes(
      codes(2_500),
      () => true
    );
    expect(found.isErr()).toBe(true);
    expect(calls).toBe(1);
  });

  it('stops between batches once the deadline has passed', async () => {
    let calls = 0;
    const forms: NaturalPersonFormRepo = {
      naturalPersonCodes: async () => {
        calls += 1;
        return ok(new Set<string>());
      },
    };
    let live = true;
    const guards = makeSitemapGuards(
      db,
      {
        naturalPersonCodes: async (cuis) => {
          const answer = await forms.naturalPersonCodes(cuis);
          live = false;
          return answer;
        },
      },
      UNUSED_IDENTITY,
      { batch: 1_000 }
    );
    const found = await guards.personCodes(codes(2_500), () => live);
    expect(found.isErr()).toBe(true);
    expect(calls).toBe(1);
  });

  it('asks nothing about an empty list', async () => {
    let calls = 0;
    const forms: NaturalPersonFormRepo = {
      naturalPersonCodes: async () => {
        calls += 1;
        return ok(new Set<string>());
      },
    };
    const found = await makeSitemapGuards(db, forms, UNUSED_IDENTITY).personCodes([], () => true);
    expect([...found._unsafeUnwrap()]).toEqual([]);
    expect(calls).toBe(0);
  });
});

/** A database whose every statement answers `rows`. */
const answering = (rows: readonly Record<string, unknown>[]): Kysely<ProdDatabase> =>
  new Kysely<ProdDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () =>
        new (class extends DummyDriver {
          override acquireConnection() {
            return Promise.resolve({
              executeQuery: () => Promise.resolve({ rows: rows as never[] }),
              streamQuery: async function* () {
                // never streamed
              },
            });
          }
        })(),
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });

const NOBODY: NaturalPersonFormRepo = { naturalPersonCodes: async () => ok(new Set<string>()) };

describe('sitemap guards: the directory rule answer', () => {
  const [a, b] = [inventedCode(992_100), inventedCode(992_101)];
  const row = (cui: string, hasRow: boolean, allPublic: boolean) => ({
    cui,
    has_row: hasRow,
    all_public: allPublic,
    public_entity: false,
  });

  it('takes an answer that names each asked code once', async () => {
    const guards = makeSitemapGuards(
      answering([row(a, true, true), row(b, true, false)]),
      NOBODY,
      UNUSED_IDENTITY
    );
    const allowed = await guards.directoryAllowed(spec('entities'), [a, b], () => true);
    expect([...allowed._unsafeUnwrap()]).toEqual([a]);
  });

  it('refuses an answer that names a code twice in place of another', async () => {
    const guards = makeSitemapGuards(
      answering([row(a, true, true), row(a, true, false)]),
      NOBODY,
      UNUSED_IDENTITY
    );
    const allowed = await guards.directoryAllowed(spec('entities'), [a, b], () => true);
    expect(allowed.isErr()).toBe(true);
  });

  it('asks about a code given twice once', async () => {
    const guards = makeSitemapGuards(answering([row(a, true, true)]), NOBODY, UNUSED_IDENTITY);
    const allowed = await guards.directoryAllowed(spec('entities'), [a, a], () => true);
    expect([...allowed._unsafeUnwrap()]).toEqual([a]);
  });
});

/** A database whose every statement fails. */
const failing = (): Kysely<ProdDatabase> =>
  new Kysely<ProdDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () =>
        new (class extends DummyDriver {
          override acquireConnection() {
            return Promise.resolve({
              executeQuery: () => Promise.reject(new Error('permission denied')),
              streamQuery: async function* () {
                // never streamed
              },
            });
          }
        })(),
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });

describe('sitemap guards: the name markers answer', () => {
  const [a, b, c, d] = [
    inventedCode(992_110),
    inventedCode(992_111),
    inventedCode(992_112),
    inventedCode(992_113),
  ];
  const row = (cui: string, publicEntity: boolean, hasProfile: boolean, names: unknown) => ({
    cui,
    public_entity: publicEntity,
    has_profile: hasProfile,
    names,
  });

  it('gives a code outside the list with no profile and no name to test', async () => {
    const guards = makeSitemapGuards(
      answering([
        row(a, false, false, []),
        // Blank, or showing nothing: no letter and no digit once read.
        row(b, false, false, ['  ', '', '\u200B', '-.-']),
        row(c, true, false, []),
        row(d, false, false, ['\u200B', 'TESTARE ALFA SA']),
      ]),
      NOBODY,
      UNUSED_IDENTITY
    );
    const marked = await guards.nameMarked([a, b, c, d], () => true);
    expect([...marked._unsafeUnwrap()].sort()).toEqual([a, b].sort());
  });

  it('gives only the codes outside the list, with no profile, with a marked name', async () => {
    const guards = makeSitemapGuards(
      answering([
        row(a, false, false, ['TESTARE VASILE II']),
        row(b, true, false, ['TESTARE VASILE PFA']),
        row(c, false, true, ['TESTARE ION PFA']),
        row(d, false, false, ['TESTARE ALFA SA', 'Testare Alfa']),
      ]),
      NOBODY,
      UNUSED_IDENTITY
    );
    const marked = await guards.nameMarked([a, b, c, d], () => true);
    expect([...marked._unsafeUnwrap()]).toEqual([a]);
  });

  it('refuses a failed read, a missing or doubled code, and a name that is not text', async () => {
    const cases: readonly (readonly [string, Kysely<ProdDatabase>])[] = [
      ['a failed read', failing()],
      ['a missing code', answering([row(a, false, false, [])])],
      ['a doubled code', answering([row(a, false, false, []), row(a, false, false, [])])],
      ['a name that is not text', answering([row(a, false, false, [7]), row(b, false, false, [])])],
      [
        'names that are not a list',
        answering([row(a, false, false, 'x'), row(b, false, false, [])]),
      ],
    ];
    for (const [why, database] of cases) {
      const marked = await makeSitemapGuards(database, NOBODY, UNUSED_IDENTITY).nameMarked(
        [a, b],
        () => true
      );
      expect(marked.isErr(), why).toBe(true);
    }
  });

  it('refuses a failed directory read too', async () => {
    const allowed = await makeSitemapGuards(failing(), NOBODY, UNUSED_IDENTITY).directoryAllowed(
      spec('entities'),
      [a],
      () => true
    );
    expect(allowed.isErr()).toBe(true);
  });
});

describe('sitemap guards: the page name of the buyers', () => {
  const [a, b, c, d, e, f, g, h] = [
    992_120, 992_121, 992_122, 992_123, 992_124, 992_125, 992_128, 992_129,
  ].map(inventedCode) as [string, string, string, string, string, string, string, string];

  it('gives the codes the organization label does not name, as the buyer page reads it', async () => {
    const identity = namingIdentity({
      [a]: 'TESTARE ALFA SA',
      // A minted placeholder: the code itself is its name, with spaces or without.
      [b]: b,
      [e]: ` ${e} `,
      // The code with an invisible character the trim keeps: the page shows only the code.
      [g]: `${g}\u2060`,
      // The code within a name is a name.
      [h]: `TESTARE ${h} SA`,
      // Names that show nothing.
      [d]: ' ',
      [f]: '-.-',
      // c has no row.
    });
    const unnamed = await makeSitemapGuards(db, NOBODY, identity).unnamed(
      [a, b, c, d, e, f, g, h],
      () => true
    );
    expect([...unnamed._unsafeUnwrap()].sort()).toEqual([b, c, d, e, f, g].sort());
  });

  it('asks in batches of the bound of the label read, each code once', async () => {
    const all = codes(600);
    // A placeholder at the start of the second batch and at the end of the last.
    const second = all[250] ?? '';
    const last = all[599] ?? '';
    const identity = namingIdentity(
      Object.fromEntries(
        all.map((code) => [code, code === second || code === last ? code : 'TESTARE SA'])
      )
    );
    const unnamed = await makeSitemapGuards(db, NOBODY, identity).unnamed(
      [...all, all[0] ?? ''],
      () => true
    );
    expect([...unnamed._unsafeUnwrap()]).toEqual([second, last]);
    expect(identity.calls.map((call) => call.length)).toEqual([250, 250, 100]);
    expect(identity.calls.flat()).toEqual(all);
  });

  it('fails on a failed read, and stops between batches at the deadline', async () => {
    const failed = await makeSitemapGuards(db, NOBODY, namingIdentity({}, true)).unnamed(
      [a],
      () => true
    );
    expect(failed.isErr()).toBe(true);
    const identity = namingIdentity({});
    let asked = 0;
    const late = await makeSitemapGuards(db, NOBODY, identity).unnamed(codes(600), () => {
      asked += 1;
      return asked === 1;
    });
    expect(late._unsafeUnwrapErr()).toEqual(
      serviceUnavailable('the sitemap build passed its deadline')
    );
    expect(identity.calls).toHaveLength(1);
  });
});
