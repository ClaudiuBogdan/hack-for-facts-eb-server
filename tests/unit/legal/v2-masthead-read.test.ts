/**
 * The legal_v2 masthead read on the pool (LEG-1FP4): the first characters of each first chunk are
 * read; a chunk they do not decide is cast once, and only a jsonb input error reruns the batch with the validity check. The transaction branch (savepoint)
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

/**
 * A pool whose first statement, the read of the first characters, answers with `first` for one form; the
 * others fail, in order, with the given SQLSTATEs (null: succeed with no rows).
 */
const failingPool = (
  codes: readonly (string | null)[],
  first = '{"blocks":['
): { db: Kysely<ProdDatabase>; sql: string[] } => {
  const sent: string[] = [];
  class FailingDriver extends DummyDriver {
    override acquireConnection(): Promise<DatabaseConnection> {
      return Promise.resolve({
        executeQuery: <R>(query: CompiledQuery): Promise<QueryResult<R>> => {
          const code = codes[sent.length - 1] ?? null;
          sent.push(query.sql);
          if (sent.length === 1) {
            return Promise.resolve({ rows: [{ act_id: '7', form_id: '1', lead: first } as R] });
          }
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
  it('unpacks no body when the first characters decide', async () => {
    const block = (kind: string) => ({ kind, span: [0, 1], content: [] });
    const { db, sql } = failingPool(
      [],
      JSON.stringify({ blocks: ['titlu_act', 'emitent', 'articol'].map(block) })
    );
    const forms = (await read(db))?._unsafeUnwrap().get('7');
    expect([...(forms?.keys() ?? [])]).toEqual(['f1']);
    expect(sql).toHaveLength(1);
    expect(sql[0]).toContain('substring(ur.body for 16384)');
    expect(sql[0]).not.toContain('jsonb');
  });

  it('parses each first chunk once when every body casts', async () => {
    const { db, sql } = failingPool([null]);
    expect((await read(db))?.isOk()).toBe(true);
    expect(sql).toHaveLength(2);
    expect(sql[1]).toContain('ur.body::jsonb as j offset 0');
    // only the leading masthead blocks leave the database, never a fixed first 8
    expect(sql[1]).toContain("jsonb_extract_path_text(doc.j, 'blocks', i::text, 'kind')");
    expect(sql[1]).not.toContain('[0 to 7]');
    expect(sql[1]).not.toContain('pg_input_is_valid');
  });

  it.each(['22P02', '22P05', '22003', '54000'])(
    'rereads the whole batch with the validity check after a %s cast error',
    async (code) => {
      const { db, sql } = failingPool([code, null]);
      expect((await read(db))?.isOk()).toBe(true);
      expect(sql).toHaveLength(3);
      expect(sql[1]).not.toContain('pg_input_is_valid');
      expect(sql[2]).toContain("pg_input_is_valid(ur.body, 'jsonb')");
    }
  );

  it('fails closed when the checked reread fails too', async () => {
    const { db, sql } = failingPool(['22P02', '22P02']);
    expect((await read(db))?.isErr()).toBe(true);
    expect(sql).toHaveLength(3);
  });

  it('never rereads on any other failure, such as a statement timeout', async () => {
    const { db, sql } = failingPool(['57014']);
    expect((await read(db))?.isErr()).toBe(true);
    expect(sql).toHaveLength(2);
  });
});
