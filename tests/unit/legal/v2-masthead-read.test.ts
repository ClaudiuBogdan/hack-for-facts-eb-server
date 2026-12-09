/**
 * The legal_v2 masthead read on the pool (LEG-1FP4): each first chunk is cast once, and only a
 * jsonb input error reruns the batch with the validity check. The transaction branch (savepoint)
 * is proven on real DDL in tests/integration/legal/legal-v2.pg.test.ts; this pins the branch
 * production runs, through a driver that executes nothing and fails on demand.
 */

import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type QueryResult,
} from 'kysely';
import { describe, expect, it } from 'vitest';

import { makeLegalRenderRepoV2 } from '@/modules/legal/shell/repo/v2/render-v2.js';

import type { ProdDatabase } from '@/modules/shared/index.js';

/** A pool whose statements fail, in order, with the given SQLSTATEs (null: succeed with no rows). */
const failingPool = (
  codes: readonly (string | null)[]
): { db: Kysely<ProdDatabase>; sql: string[] } => {
  const sent: string[] = [];
  class FailingDriver extends DummyDriver {
    override acquireConnection(): Promise<DatabaseConnection> {
      return Promise.resolve({
        executeQuery: <R>(query: CompiledQuery): Promise<QueryResult<R>> => {
          const code = codes[sent.length] ?? null;
          sent.push(query.sql);
          if (code !== null) {
            return Promise.reject(Object.assign(new Error(`failed ${code}`), { code }));
          }
          return Promise.resolve({ rows: [] });
        },
        streamQuery: () => {
          throw new Error('not streamed');
        },
      });
    }
  }
  const db = new Kysely<ProdDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new FailingDriver(),
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { db, sql: sent };
};

const read = (db: Kysely<ProdDatabase>) => makeLegalRenderRepoV2(db).mastheadsForActs?.(['7']);

describe('legal_v2 masthead read on the pool (LEG-1FP4)', () => {
  it('parses each first chunk once when every body casts', async () => {
    const { db, sql } = failingPool([null]);
    expect((await read(db))?.isOk()).toBe(true);
    expect(sql).toHaveLength(1);
    expect(sql[0]).toContain('ur.body::jsonb as j offset 0');
    // only the leading masthead blocks leave the database, never a fixed first 8
    expect(sql[0]).toContain("jsonb_extract_path_text(doc.j, 'blocks', i::text, 'kind')");
    expect(sql[0]).not.toContain('[0 to 7]');
    expect(sql[0]).not.toContain('pg_input_is_valid');
  });

  it.each(['22P02', '22P05', '22003', '54000'])(
    'rereads the whole batch with the validity check after a %s cast error',
    async (code) => {
      const { db, sql } = failingPool([code, null]);
      expect((await read(db))?.isOk()).toBe(true);
      expect(sql).toHaveLength(2);
      expect(sql[0]).not.toContain('pg_input_is_valid');
      expect(sql[1]).toContain("pg_input_is_valid(ur.body, 'jsonb')");
    }
  );

  it('fails closed when the checked reread fails too', async () => {
    const { db, sql } = failingPool(['22P02', '22P02']);
    expect((await read(db))?.isErr()).toBe(true);
    expect(sql).toHaveLength(2);
  });

  it('never rereads on any other failure, such as a statement timeout', async () => {
    const { db, sql } = failingPool(['57014']);
    expect((await read(db))?.isErr()).toBe(true);
    expect(sql).toHaveLength(1);
  });
});
