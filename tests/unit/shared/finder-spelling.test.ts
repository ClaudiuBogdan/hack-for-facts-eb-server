/**
 * A place or an institution is found however its name is typed: with or without
 * accents, in capitals or not. The stored names are in capitals, partly with
 * accents ("MUNICIPIUL FĂGĂRAȘ"), and the database compares only A to Z without
 * regard to case. The statements are compiled, never run: the pattern each one
 * sends is tried on the stored names here.
 */

import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import { describe, expect, it } from 'vitest';

import { makeCatalogReads } from '@/modules/budget/shell/repo/catalog.js';
import { makeBudgetDiscoveryRepo } from '@/modules/budget/shell/repo/discovery-repo.js';
import { makeJudicialCourtRepo } from '@/modules/judicial/shell/repo/courts-repo.js';
import { makePublicEntityRepo } from '@/modules/reference/shell/repo/public-entity-repo.js';
import { makeTerritoryRepo } from '@/modules/shared/shell/repo/territory-repo.js';

import type { ProdDatabase } from '@/modules/shared/index.js';

interface Statement {
  readonly sql: string;
  readonly parameters: readonly unknown[];
}

const recordingDb = (): { db: Kysely<ProdDatabase>; statements: Statement[] } => {
  const statements: Statement[] = [];
  const db = new Kysely<ProdDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log: (event) => {
      if (event.level === 'query')
        statements.push({
          sql: event.query.sql.replace(/\s+/gu, ' '),
          parameters: event.query.parameters,
        });
    },
  });
  return { db, statements };
};

/** The values compared with `~`, as the database would try them on a name. */
const patternsOf = ({ sql, parameters }: Statement): string[] =>
  [...sql.matchAll(/ ~ \$(\d+)/gu)].map(([, n]) => String(parameters[Number(n) - 1]));

/** A finder, the columns it compares, and the call. */
const FINDERS: readonly (readonly [
  string,
  readonly string[],
  (db: Kysely<ProdDatabase>, q: string) => Promise<unknown>,
])[] = [
  ['places', ['name'], (db, q) => makeTerritoryRepo(db).searchUat(q, 5)],
  [
    'places of the budget',
    ['t.name', 't.county_name'],
    (db, q) => makeBudgetDiscoveryRepo(db).resolve('territory', q, 5),
  ],
  ['institutions', ['pe.name'], (db, q) => makePublicEntityRepo(db).resolve(q, 5)],
  ['institutions by name', ['pe.name'], (db, q) => makePublicEntityRepo(db).searchByName(q, 5)],
  [
    'courts',
    ['co.locality', 'co.institution_code'],
    (db, q) => makeJudicialCourtRepo(db).resolveCourt(q, 5),
  ],
];

describe('finders by name read every spelling', () => {
  it.each(FINDERS)('%s', async (_name, columns, find) => {
    for (const typed of ['Făgăraș', 'făgăraş', 'FĂGĂRAȘ', 'Fagaras', ' fagaras ']) {
      const { db, statements } = recordingDb();
      await find(db, typed);
      const patterns = statements.flatMap(patternsOf);
      expect(patterns, typed).toHaveLength(columns.length);
      const asked = statements.map(({ sql }) => sql).join(' ');
      for (const column of columns) expect(asked, typed).toContain(`${column} ~ $`);
      for (const pattern of patterns) {
        const reads = new RegExp(pattern, 'u');
        expect(reads.test('MUNICIPIUL FĂGĂRAȘ'), typed).toBe(true);
        expect(reads.test('FAGARAS'), typed).toBe(true);
        expect(reads.test('MUNICIPIUL FĂLTICENI'), typed).toBe(false);
      }
    }
  });

  it.each(FINDERS)(
    '%s: a text without a letter to compare asks nothing',
    async (_name, _columns, find) => {
      const { db, statements } = recordingDb();
      // Two marks: the budget's finder refuses a single character by itself.
      expect(await find(db, ' ´´ ')).toMatchObject({ value: [] });
      expect(statements.filter(({ sql }) => / (?:~|ilike) \$/u.test(sql))).toEqual([]);
    }
  );
});

describe('funding sources', () => {
  it('keep the asked ids when a text is given too', async () => {
    const { db, statements } = recordingDb();
    await makeCatalogReads({ db } as Parameters<typeof makeCatalogReads>[0]).listFundingSources({
      ids: [-1],
      search: 'buget',
    });
    expect(statements[0]?.sql).toMatch(/ in \(\$\d+\) and \(.* or .*\) order by/u);
  });
});
