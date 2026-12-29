/**
 * E2E — the national budget cache over a REAL Postgres carrying the serving
 * DB's REAL DDL (`tests/fixtures/national-budget/national-catalog-ddl.sql`,
 * dumped from the data repo's own migrations), with the synthetic rows of
 * `catalog-seed.ts` (national-budget-cache-20261211):
 *
 * - the approved lane token read from the slots statement is the token the
 *   forms statement gives, and the token the server answered before this
 *   change (pinned values, computed by the unchanged readers at e59b7b7d), on
 *   varied data: an unrecognised group and two groups differing only by fund;
 * - a read whose lane snapshot is unchanged is answered from the response
 *   cached for that snapshot after the live check (slots + leaves only);
 * - a mismatching `expectedSnapshot` still fails; the probe path stays stale
 *   for at most 30 s; a republish of either lane is seen after it;
 * - when the two token derivations disagree the read fails closed and nothing
 *   is cached.
 *
 * PostgreSQL 18 (the port reads `transaction_timeout`). Docker-guarded: skips
 * when no container runtime is reachable (fails under TEST_E2E_REQUIRED=1).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Kysely, PostgresDialect, type QueryResult, type RawBuilder } from 'kysely';
import { err, ok } from 'neverthrow';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it as vitestIt } from 'vitest';

import {
  approvedLaneToken,
  executionLaneToken,
  type ApprovedInventoryKey,
} from '@/modules/budget/core/national/snapshot.js';
import {
  budgetApprovedRecords,
  budgetNationalCatalog,
  type NationalUsecaseDeps,
} from '@/modules/budget/core/national/usecases.js';
import { makeNationalApprovedReader } from '@/modules/budget/shell/repo/national-approved-repo.js';
import { makeNationalExecutionReader } from '@/modules/budget/shell/repo/national-execution-repo.js';
import {
  makeNationalReadPort,
  makeNationalResponseCache,
  type NationalRun,
} from '@/modules/budget/shell/repo/national-read-port.js';

import { dockerCliUp, teardownDisposablePostgres } from './disposable-postgres.js';
import {
  APPROVED_GROUPS,
  APPROVED_REPUBLISH,
  approvedLinesSql,
  E2025,
  SELECTION_REPUBLISH_SQL,
  SELECTIONS_SQL,
} from '../fixtures/national-budget/catalog-seed.js';

import type { NationalReadPort } from '@/modules/budget/core/national/ports.js';
import type { ProdDatabase } from '@/modules/shared/index.js';

const DDL = readFileSync(
  path.resolve(__dirname, '../fixtures/national-budget/national-catalog-ddl.sql'),
  'utf8'
);

/** The tokens the unchanged readers (e59b7b7d) answered for these rows. */
const TODAY = {
  seed: {
    approved: 'a1.ed2246c60847eeafd56d9d9f52a59cce',
    execution: 'e2.1d5f56f3b1a642c02f5c8fd3722699f8',
  },
  republished: {
    approved: 'a1.7dea66c97c45d06d02d18b880e27bd23',
    execution: 'e2.0677e8b871ad7554735ce6ad70239b32',
  },
} as const;

let container: StartedPostgreSqlContainer | undefined;
let admin: pg.Pool | undefined;
let db: Kysely<ProdDatabase> | undefined;
let port: NationalReadPort | undefined;

/** Statements run per tag, and transactions opened, since the last reset. */
const counts = new Map<string, number>();
let reads = 0;
/** When set, rewrites the slots statement's rows (drift between the two derivations). */
let slotDrift: ((rows: readonly unknown[]) => unknown[]) | null = null;

const count = (tag: string): number => counts.get(tag) ?? 0;

const it = (name: string, test: () => unknown): void => {
  vitestIt(name, async ({ skip }) => {
    if (port === undefined) {
      if (process.env['TEST_E2E_REQUIRED'] === '1') throw new Error('container runtime required');
      skip();
    }
    await test();
  });
};

const required = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`${what} is not ready`);
  return value;
};

const counting =
  (run: NationalRun): NationalRun =>
  async <R>(statement: RawBuilder<R>): Promise<QueryResult<R>> => {
    const sql = statement.compile(required(db, 'db')).sql;
    const tag = /budget\.national:([a-z_]+)/u.exec(sql)?.[1] ?? 'untagged';
    counts.set(tag, count(tag) + 1);
    const result = await run(statement);
    if (tag !== 'approved_inventory_slots' || slotDrift === null) return result;
    return { ...result, rows: slotDrift(result.rows) as R[] };
  };

beforeAll(async () => {
  if (!dockerCliUp()) return;
  try {
    container = await new PostgreSqlContainer('postgres:18-alpine')
      .withDatabase('national_cache')
      .start();
  } catch (error) {
    console.warn(
      `Testcontainers runtime unavailable: ${error instanceof Error ? error.message : String(error)}`
    );
    return;
  }
  admin = new pg.Pool({ connectionString: container.getConnectionUri() });
  await admin.query(DDL);
  db = new Kysely<ProdDatabase>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: container.getConnectionUri() }),
    }),
  });
  const real = makeNationalReadPort(db, (run) => ({
    approved: makeNationalApprovedReader(counting(run)),
    execution: makeNationalExecutionReader(counting(run)),
  }));
  port = {
    read: (work, options) => {
      reads += 1;
      return real.read(work, options);
    },
  };
}, 120_000);

afterAll(async () => {
  await teardownDisposablePostgres(
    container,
    () => db?.destroy(),
    () => admin?.end()
  );
});

/** Back to the seed rows, a fresh cache on a controllable clock, counters at zero. */
const reseed = async () => {
  const pool = required(admin, 'admin');
  await pool.query('truncate budget.approved_budget_lines, budget.execution_release_selections');
  await pool.query(approvedLinesSql(APPROVED_GROUPS));
  await pool.query(SELECTIONS_SQL);
  counts.clear();
  reads = 0;
  slotDrift = null;
  let now = 1_000_000;
  const deps: NationalUsecaseDeps = {
    port: required(port, 'port'),
    cache: makeNationalResponseCache({ clock: () => now }),
  };
  return {
    deps,
    advance: (ms: number) => {
      now += ms;
    },
  };
};

const byKey = (rows: readonly ApprovedInventoryKey[]) =>
  [...rows].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));

/** Both approved derivations and the execution token, read in one transaction. */
const laneTokens = async () =>
  (
    await required(port, 'port').read(
      async (tx) => {
        const state = await tx.approved.laneState();
        if (state.isErr()) return err(state.error);
        const inventory = await state.value.inventory();
        if (inventory.isErr()) return err(inventory.error);
        const leaves = await tx.execution.currentLeaves();
        if (leaves.isErr()) return err(leaves.error);
        return ok({
          slotRows: state.value.snapshotRows,
          formRows: inventory.value.snapshotRows,
          fromSlots: approvedLaneToken(state.value.snapshotRows)._unsafeUnwrap(),
          fromForms: approvedLaneToken(inventory.value.snapshotRows)._unsafeUnwrap(),
          execution: executionLaneToken(leaves.value)._unsafeUnwrap(),
        });
      },
      { deadlineMs: 5_000, operation: 'e2e lane tokens' }
    )
  )._unsafeUnwrap();

const RECORDS = {
  input: { source: { edition: { editionId: E2025, form: 'STATE_BUDGET_SYNTHESIS' } } },
  first: 5,
};

describe('the approved lane token (proof obligation)', () => {
  it('is the same from the slots statement, from the forms statement and as today', async () => {
    await reseed();
    const seed = await laneTokens();
    expect(seed.fromSlots).toBe(TODAY.seed.approved);
    expect(seed.fromForms).toBe(TODAY.seed.approved);
    expect(seed.execution).toBe(TODAY.seed.execution);
    expect(byKey(seed.slotRows)).toEqual(byKey(seed.formRows));
    // The unrecognised group is counted; the fund split stays two rows.
    expect(seed.slotRows.filter((row) => row.form === 'local_budget_synthesis')).toHaveLength(1);
    expect(
      seed.slotRows
        .filter((row) => row.interpretationId === 'e2e:2024-uis')
        .map((row) => row.lineCount)
        .sort((a, b) => a - b)
    ).toEqual([16, 47]);

    const pool = required(admin, 'admin');
    await pool.query(approvedLinesSql(APPROVED_REPUBLISH));
    await pool.query(SELECTION_REPUBLISH_SQL);
    const republished = await laneTokens();
    expect(republished.fromSlots).toBe(TODAY.republished.approved);
    expect(republished.fromForms).toBe(TODAY.republished.approved);
    expect(republished.execution).toBe(TODAY.republished.execution);
  });

  it('resolves the same editions, interpretations and dense slots without full form metadata', async () => {
    await reseed();
    const result = await required(port, 'port').read(
      async (tx) => {
        const state = await tx.approved.laneState();
        if (state.isErr()) return err(state.error);
        const full = await state.value.inventory();
        if (full.isErr()) return err(full.error);
        const compact = await state.value.recordEditions();
        if (compact.isErr()) return err(compact.error);
        return ok({
          expected: full.value.editions.map(({ edition, slots, forms }) => ({
            edition,
            slots,
            forms: forms.map(({ form, interpretationIds }) => ({ form, interpretationIds })),
          })),
          actual: compact.value,
        });
      },
      { deadlineMs: 5_000, operation: 'compare budget record inputs' }
    );
    const { expected, actual } = result._unsafeUnwrap();
    expect(expected.length).toBeGreaterThan(1);
    expect(actual).toEqual(expected);
  });

  it('filters lower-level rows before pagination and isolates cached chapter pages', async () => {
    const { deps } = await reseed();
    const pool = required(admin, 'admin');
    await pool.query(`
      update budget.approved_budget_lines set subcapitol = case when record_index = 0 and measure_year = 2025 then '01' else '  ' end,
        paragraf = '', articol = '', alineat = '',
        grupa = case when record_index % 2 = 0 then '' end,
        titlu = case when record_index = 1 then '10' when record_index % 2 = 1 then ' ' end
      where interpretation_id = 'e2e:2025-sbad'
    `);
    const source = { edition: { editionId: E2025, form: 'STATE_BUDGET_AUTHORITY_DETAIL' } };
    const before = (
      await budgetApprovedRecords(deps, { input: { source }, first: 1 })
    )._unsafeUnwrap();
    expect(before.edges[0]?.node.recordIndex).toBe(0);
    const input = { source, chapterLevelOnly: true };
    const page = (await budgetApprovedRecords(deps, { input, first: 1 }))._unsafeUnwrap();
    expect(page.edges[0]?.node.recordIndex).toBe(2);
    expect(
      (
        await budgetApprovedRecords(deps, { input, first: 1, after: before.pageInfo.endCursor })
      ).isErr()
    ).toBe(true);
    expect(
      (
        await budgetApprovedRecords(deps, { input: { source, chapterLevelOnly: false }, first: 1 })
      )._unsafeUnwrap()
    ).toEqual(before);
  });

  it('detects an altered fund even if the public snapshot fields are unchanged', async () => {
    const h = await reseed();
    slotDrift = (rows) => rows.map((row) => ({ ...(row as object), fund: 'unexpected_fund' }));
    const answer = await budgetApprovedRecords(h.deps, RECORDS);
    expect(answer._unsafeUnwrapErr()).toMatchObject({ type: 'ServiceUnavailable' });
    expect(count('approved_records_page')).toBe(0);
  });

  it('counts each printed record once even when a slot has distinct metadata', async () => {
    const { deps } = await reseed();
    const pool = required(admin, 'admin');
    const changed = await pool.query(`
      update budget.approved_budget_lines
         set source_file_id = 'e2e:alternate-file', authority_code = '77'
       where interpretation_id = 'e2e:2025-sbad'
         and record_index = 12 and measure_year = 2026
    `);
    expect(changed.rowCount).toBe(1);
    const catalog = (await budgetNationalCatalog(deps))._unsafeUnwrap();
    const form = catalog.approved.editions
      .find((edition) => edition.id === E2025)
      ?.forms.find((entry) => entry.form === 'STATE_BUDGET_AUTHORITY_DETAIL');
    // 40 cycles of 4, 1 and 2 slots. Changing one slot adds a source and an
    // authority, but neither a record nor a credit type.
    expect(form).toMatchObject({
      recordCount: 120,
      lineCount: 280,
      authorityCount: 3, // 01, 02, 77. Code 999 holds revenue.
      creditTypes: ['BUDGET_CREDITS', 'COMMITMENT_CREDITS'],
    });
    expect(form?.sources.map((source) => source.sourceFileId).sort()).toEqual([
      'e2e-source:e2e:2025-sbad:0',
      'e2e-source:e2e:2025-sbad:1',
      'e2e:alternate-file',
    ]);
    expect(catalog.snapshots).toEqual(TODAY.seed);
  });

  it('is what the catalog answers', async () => {
    const { deps } = await reseed();
    const catalog = (await budgetNationalCatalog(deps))._unsafeUnwrap();
    expect(catalog.snapshots).toEqual(TODAY.seed);
  });
});

describe('the response cache, keyed by the live snapshot', () => {
  it('runs one inventory for simultaneous requests to an empty catalog cache', async () => {
    const { deps } = await reseed();
    const results = await Promise.all(Array.from({ length: 8 }, () => budgetNationalCatalog(deps)));
    for (const result of results) expect(result._unsafeUnwrap().snapshots).toEqual(TODAY.seed);
    expect(reads).toBe(1);
    expect(count('approved_inventory_slots')).toBe(1);
    expect(count('approved_inventory_forms')).toBe(1);
    expect(count('execution_current_leaves')).toBe(1);
  });

  it('answers the catalog after the probe window from the slots statement and the leaves only', async () => {
    const h = await reseed();
    const first = (await budgetNationalCatalog(h.deps))._unsafeUnwrap();
    expect([reads, count('approved_inventory_forms'), count('execution_catalog_items')]).toEqual([
      1, 1, 1,
    ]);
    h.advance(10_000);
    expect((await budgetNationalCatalog(h.deps))._unsafeUnwrap()).toEqual(first);
    expect(reads).toBe(1); // the probe path, as before

    h.advance(31_000);
    expect((await budgetNationalCatalog(h.deps))._unsafeUnwrap()).toEqual(first);
    expect(reads).toBe(2);
    expect(count('approved_inventory_slots')).toBe(2);
    expect(count('execution_current_leaves')).toBe(2);
    expect(count('approved_inventory_forms')).toBe(1);
    expect(count('execution_catalog_items')).toBe(1);
  });

  it('answers a pinned read for the same snapshot from its entry after the live check', async () => {
    const h = await reseed();
    const page = (await budgetApprovedRecords(h.deps, RECORDS))._unsafeUnwrap();
    expect(page.edges).toHaveLength(5);
    const pinned = (
      await budgetApprovedRecords(h.deps, { ...RECORDS, expectedSnapshot: page.snapshot })
    )._unsafeUnwrap();
    expect(pinned).toEqual(page);
    expect(reads).toBe(2);
    expect(count('approved_inventory_slots')).toBe(2);
    expect(count('approved_record_groups')).toBe(1);
    expect(count('approved_inventory_forms')).toBe(0);
    expect(count('approved_records_page')).toBe(1);
  });

  it('still fails a mismatch, stays stale at most 30 s, and sees an approved republish after it', async () => {
    const h = await reseed();
    const before = (await budgetApprovedRecords(h.deps, RECORDS))._unsafeUnwrap();
    await required(admin, 'admin').query(approvedLinesSql(APPROVED_REPUBLISH));

    const mismatch = await budgetApprovedRecords(h.deps, {
      ...RECORDS,
      expectedSnapshot: before.snapshot,
    });
    expect(mismatch._unsafeUnwrapErr()).toMatchObject({
      type: 'InvalidInput',
      field: 'expectedSnapshot',
      reason: 'SNAPSHOT_CHANGED',
      currentSnapshot: TODAY.republished.approved,
    });

    h.advance(10_000);
    const stale = (await budgetApprovedRecords(h.deps, RECORDS))._unsafeUnwrap();
    expect(stale.snapshot).toBe(before.snapshot);

    h.advance(31_000);
    const fresh = (await budgetApprovedRecords(h.deps, RECORDS))._unsafeUnwrap();
    expect(fresh.snapshot).toBe(TODAY.republished.approved);
    const groups = count('approved_record_groups');
    const pinned = (
      await budgetApprovedRecords(h.deps, { ...RECORDS, expectedSnapshot: fresh.snapshot })
    )._unsafeUnwrap();
    expect(pinned).toEqual(fresh);
    expect(count('approved_record_groups')).toBe(groups);
    expect(count('approved_inventory_forms')).toBe(0);
  });

  it('sees an execution republish in the catalog after the probe window', async () => {
    const h = await reseed();
    const first = (await budgetNationalCatalog(h.deps))._unsafeUnwrap();
    await required(admin, 'admin').query(SELECTION_REPUBLISH_SQL);
    h.advance(10_000);
    expect((await budgetNationalCatalog(h.deps))._unsafeUnwrap()).toEqual(first);
    h.advance(31_000);
    const moved = (await budgetNationalCatalog(h.deps))._unsafeUnwrap();
    expect(moved.snapshots).toEqual({
      approved: TODAY.seed.approved,
      execution: TODAY.republished.execution,
    });
    expect(count('approved_inventory_forms')).toBe(2);
  });

  it('fails closed when the two token derivations disagree, and caches nothing', async () => {
    const h = await reseed();
    // One slot row lost (one field of one group): that group's slot sum, and so
    // the slots token, no longer match the forms statement.
    slotDrift = (rows) => rows.slice(1);
    const catalog = await budgetNationalCatalog(h.deps);
    expect(catalog._unsafeUnwrapErr()).toMatchObject({ type: 'ServiceUnavailable' });
    const records = await budgetApprovedRecords(h.deps, RECORDS);
    expect(records._unsafeUnwrapErr()).toMatchObject({ type: 'ServiceUnavailable' });

    slotDrift = null;
    const healthy = (await budgetNationalCatalog(h.deps))._unsafeUnwrap();
    expect(healthy.snapshots).toEqual(TODAY.seed);
    expect(count('approved_inventory_forms')).toBe(2);
    expect(count('approved_record_groups')).toBe(1);
    expect(count('approved_records_page')).toBe(0);
  });
});
