import {
  createQueryId,
  PostgresQueryCompiler,
  type PostgresPool,
  type PostgresPoolClient,
  type PostgresCursor,
  type RawBuilder,
} from 'kysely';
import pg from 'pg';

type StatementName =
  | 'supplier_code'
  | 'supplier_codes'
  | 'supplier_name'
  | 'supplier_names'
  | 'da_opening'
  | 'purchases_opening';

const names = new Map<string, StatementName>();

/** Register fixed SQL at module initialization. Only the compiled text is retained. */
export const registerPreparedStatement = (
  name: StatementName,
  query: RawBuilder<unknown>
): void => {
  const { sql } = new PostgresQueryCompiler().compileQuery(
    query.toOperationNode(),
    createQueryId()
  );
  if (names.get(sql) === name) return;
  if (names.has(sql) || [...names.values()].includes(name)) {
    throw new Error(`Conflicting prepared statement: ${name}`);
  }
  names.set(sql, name);
};

// Kysely passes (text, parameters) to pg. Only exact matches use pg's named query form.
export const withPreparedStatements = (pool: pg.Pool): PostgresPool => ({
  options: pool.options,
  Client: pg.Client,
  end: () => pool.end(),
  async connect() {
    const client = await pool.connect();
    const base: PostgresPoolClient = client;
    let discard = false;
    const query = (text: string | PostgresCursor<unknown>, values: unknown[]) => {
      if (typeof text !== 'string') return base.query(text);
      const name = names.get(text);
      if (name === undefined) return base.query(text, values);
      return client.query({ name, text, values }).catch((error: unknown) => {
        // A changed result type (0A000) invalidates this session's prepared statement.
        // Let the transaction finish its rollback before pg closes the connection.
        if (error instanceof Error && 'code' in error && error.code === '0A000') discard = true;
        throw error;
      });
    };
    return {
      ...(base.processID !== undefined && { processID: base.processID }),
      query: query as PostgresPoolClient['query'],
      release: () => {
        client.release(discard);
      },
    };
  },
});
