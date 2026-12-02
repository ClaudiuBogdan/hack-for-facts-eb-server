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

import { inventedCode } from '../../fixtures/sitemap.js';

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
    const found = await makeSitemapGuards(db, forms).personCodes(all, () => true);
    expect(SITEMAP_GUARD_BATCH).toBe(1_000);
    expect(asked.map((batch) => batch.length)).toEqual([1_000, 1_000, 500]);
    expect(asked.flat()).toEqual(all);
    expect([...found._unsafeUnwrap()].sort()).toEqual([...picked].sort());
  });

  it('returns its error, and asks no further batch', async () => {
    let calls = 0;
    const forms: NaturalPersonFormRepo = {
      naturalPersonCodes: async () => {
        calls += 1;
        return err(serviceUnavailable('the registry forms could not be read'));
      },
    };
    const found = await makeSitemapGuards(db, forms).personCodes(codes(2_500), () => true);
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
    const guards = makeSitemapGuards(db, {
      naturalPersonCodes: async (cuis) => {
        const answer = await forms.naturalPersonCodes(cuis);
        live = false;
        return answer;
      },
    });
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
    const found = await makeSitemapGuards(db, forms).personCodes([], () => true);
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
    const guards = makeSitemapGuards(answering([row(a, true, true), row(b, true, false)]), NOBODY);
    const allowed = await guards.directoryAllowed(spec('entities'), [a, b], () => true);
    expect([...allowed._unsafeUnwrap()]).toEqual([a]);
  });

  it('refuses an answer that names a code twice in place of another', async () => {
    const guards = makeSitemapGuards(answering([row(a, true, true), row(a, true, false)]), NOBODY);
    const allowed = await guards.directoryAllowed(spec('entities'), [a, b], () => true);
    expect(allowed.isErr()).toBe(true);
  });

  it('asks about a code given twice once', async () => {
    const guards = makeSitemapGuards(answering([row(a, true, true)]), NOBODY);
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
      NOBODY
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
      NOBODY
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
      const marked = await makeSitemapGuards(database, NOBODY).nameMarked([a, b], () => true);
      expect(marked.isErr(), why).toBe(true);
    }
  });

  it('refuses a failed directory read too', async () => {
    const allowed = await makeSitemapGuards(failing(), NOBODY).directoryAllowed(
      spec('entities'),
      [a],
      () => true
    );
    expect(allowed.isErr()).toBe(true);
  });
});
