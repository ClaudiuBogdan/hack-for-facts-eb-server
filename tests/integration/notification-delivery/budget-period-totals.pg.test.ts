/**
 * Notification delivery — the legacy newsletter's budget totals over the REAL legacy budget schema
 * (`src/infra/database/budget/schema.sql`, applied by this test): every line counted, transfers
 * included (owner decision, 2 Dec 2026). The same seed would give smaller figures under the
 * former summaries, which left transfers out.
 *
 * Runs when `LEGACY_BUDGET_TEST_DATABASE_URL` names a FRESH throwaway database (the schema is
 * applied here; a database that already holds it is refused), reached as a role that may set
 * `session_replication_role` (a superuser): the seed skips the foreign keys to the reports,
 * sectors and sources it does not create. Every code below is invented.
 */
import fs from 'node:fs';
import path from 'node:path';

import { Kysely, PostgresDialect } from 'kysely';
import { Pool, type PoolClient } from 'pg';
import pinoLogger from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  makeBudgetMonthlyYtdTotalsReader,
  makeBudgetPeriodTotalsReader,
} from '@/modules/notification-delivery/shell/data/budget-data-fetcher.js';

import type { BudgetDatabase } from '@/infra/database/budget/types.js';
import type { BudgetDbClient } from '@/infra/database/client.js';

const URL = process.env['LEGACY_BUDGET_TEST_DATABASE_URL'] ?? '';
const d = URL.length > 0 ? describe : describe.skip;

const ENTITY = '9921004';
const OTHER = '9921012';
/** An entity whose year closed in November: its yearly rows are November's. */
const NOVEMBER = '9921020';
const CREDITOR = '9921039';
const DETAILED = 'Executie bugetara detaliata';
const PRINCIPAL = 'Executie bugetara agregata la nivel de ordonator principal';

let pool: Pool;
let db: BudgetDbClient;
/** The seed's own connection: foreign keys are not checked on it (replica role). */
let seed: PoolClient;

/** One line of the seed: its period roles and amounts. */
const line = (row: {
  entity?: string;
  creditor?: string;
  reportType?: string;
  month: number;
  category: 'vn' | 'ch';
  functional: string;
  economic: string | null;
  ytd: string;
  monthly: string;
  quarterly?: string;
  quarter?: number;
  yearly?: boolean;
}) =>
  seed.query(
    `insert into executionlineitems
       (year, month, report_type, report_id, entity_cui, main_creditor_cui, budget_sector_id,
        funding_source_id, functional_code, economic_code, account_category, ytd_amount,
        monthly_amount, is_quarterly, quarter, quarterly_amount, is_yearly)
     values (2025, $1, $2, 'fixture', $3, $13, 1, 1, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      row.month,
      row.reportType ?? DETAILED,
      row.entity ?? ENTITY,
      row.functional,
      row.economic,
      row.category,
      row.ytd,
      row.monthly,
      row.quarter !== undefined,
      row.quarter ?? null,
      row.quarterly ?? null,
      row.yearly ?? false,
      row.creditor ?? null,
    ]
  );

d('the legacy newsletter totals over the real legacy budget schema', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: URL });
    const existing = await pool.query<{ n: string }>(
      `select count(*)::text as n from information_schema.tables where table_name = 'executionlineitems'`
    );
    if (existing.rows[0]?.n !== '0') {
      throw new Error('LEGACY_BUDGET_TEST_DATABASE_URL must be a FRESH throwaway database');
    }
    await pool.query(
      fs.readFileSync(path.join(process.cwd(), 'src/infra/database/budget/schema.sql'), 'utf8')
    );
    db = new Kysely<BudgetDatabase>({ dialect: new PostgresDialect({ pool }) });
    seed = await pool.connect();
    try {
      await seed.query('set session_replication_role = replica');
      // July: an ordinary line and a transfer on each side (income 36.02.05 / 37.02.03 are
      // transfers; expense 51.01 / 51.02 are transfers).
      await line({
        month: 7,
        category: 'vn',
        functional: '04.02.01',
        economic: null,
        ytd: '700',
        monthly: '100',
      });
      await line({
        month: 7,
        category: 'vn',
        functional: '37.02.03',
        economic: null,
        ytd: '70',
        monthly: '10',
      });
      await line({
        month: 7,
        category: 'ch',
        functional: '65.02',
        economic: '20.01.30',
        ytd: '560',
        monthly: '80',
      });
      await line({
        month: 7,
        category: 'ch',
        functional: '65.02',
        economic: '51.01.01',
        creditor: CREDITOR,
        ytd: '35',
        monthly: '5',
      });
      // September closes the third quarter.
      await line({
        month: 9,
        category: 'vn',
        functional: '04.02.01',
        economic: null,
        ytd: '900',
        monthly: '100',
        quarter: 3,
        quarterly: '300',
      });
      await line({
        month: 9,
        category: 'vn',
        functional: '36.02.05',
        economic: null,
        ytd: '90',
        monthly: '10',
        quarter: 3,
        quarterly: '50',
      });
      await line({
        month: 9,
        category: 'ch',
        functional: '65.02',
        economic: '20.01.30',
        ytd: '720',
        monthly: '80',
        quarter: 3,
        quarterly: '200',
      });
      await line({
        month: 9,
        category: 'ch',
        functional: '65.02',
        economic: '51.02.01',
        creditor: CREDITOR,
        ytd: '45',
        monthly: '5',
        quarter: 3,
        quarterly: '40',
      });
      // December closes the year (and the fourth quarter).
      await line({
        month: 12,
        category: 'vn',
        functional: '04.02.01',
        economic: null,
        ytd: '1000',
        monthly: '100',
        quarter: 4,
        quarterly: '300',
        yearly: true,
      });
      await line({
        month: 12,
        category: 'vn',
        functional: '47.02.04',
        economic: null,
        ytd: '200',
        monthly: '20',
        quarter: 4,
        quarterly: '60',
        yearly: true,
      });
      await line({
        month: 12,
        category: 'ch',
        functional: '65.02',
        economic: '20.01.30',
        ytd: '700',
        monthly: '70',
        quarter: 4,
        quarterly: '210',
        yearly: true,
      });
      await line({
        month: 12,
        category: 'ch',
        functional: '65.02',
        economic: '51.01.01',
        creditor: CREDITOR,
        ytd: '150',
        monthly: '15',
        quarter: 4,
        quarterly: '45',
        yearly: true,
      });
      // A year that closed in November (its yearly rows are November's), with a transfer.
      await line({
        entity: NOVEMBER,
        month: 11,
        category: 'vn',
        functional: '04.02.01',
        economic: null,
        ytd: '500',
        monthly: '50',
        quarter: 4,
        quarterly: '150',
        yearly: true,
      });
      await line({
        entity: NOVEMBER,
        creditor: CREDITOR,
        month: 11,
        category: 'ch',
        functional: '65.02',
        economic: '51.02.01',
        ytd: '30',
        monthly: '3',
        quarter: 4,
        quarterly: '9',
        yearly: true,
      });
      // July decoys: another entity on the same report type, the same entity on another.
      await line({
        entity: OTHER,
        month: 7,
        category: 'vn',
        functional: '04.02.01',
        economic: null,
        ytd: '7000',
        monthly: '1000',
      });
      await line({
        reportType: PRINCIPAL,
        month: 7,
        category: 'ch',
        functional: '65.02',
        economic: '20.01.30',
        ytd: '6000',
        monthly: '900',
      });
      // Lines that never count: another report type, another entity.
      await line({
        reportType: PRINCIPAL,
        month: 12,
        category: 'vn',
        functional: '04.02.01',
        economic: null,
        ytd: '9999',
        monthly: '999',
        quarter: 4,
        quarterly: '999',
        yearly: true,
      });
      await line({
        entity: OTHER,
        month: 12,
        category: 'vn',
        functional: '04.02.01',
        economic: null,
        ytd: '8888',
        monthly: '888',
        quarter: 4,
        quarterly: '888',
        yearly: true,
      });
    } finally {
      seed.release();
    }
  }, 120_000);

  afterAll(async () => {
    await db.destroy();
  });

  const logger = pinoLogger({ level: 'silent' });
  const read = async (
    periodType: 'monthly' | 'quarterly' | 'yearly',
    periodKey: string,
    entityCui = ENTITY
  ) => {
    const totals = await makeBudgetPeriodTotalsReader({ budgetDb: db, logger }).getPeriodTotals({
      entityCui,
      periodKey,
      periodType,
      reportType: DETAILED,
    });
    const value = totals._unsafeUnwrap();
    return [value.totalIncome, value.totalExpenses, value.budgetBalance].map((v) => v.toFixed(2));
  };

  it('counts every line of a year, transfers included', async () => {
    // Without the transfers the year was 1000 / 700 / 300.
    expect(await read('yearly', '2025')).toEqual(['1200.00', '850.00', '350.00']);
    // A year that closed in November: its yearly rows, a named creditor's transfer included.
    expect(await read('yearly', '2025', NOVEMBER)).toEqual(['500.00', '30.00', '470.00']);
  });

  it('counts every line of a quarter, transfers included', async () => {
    // Without the transfers the third quarter was 300 / 200 / 100.
    expect(await read('quarterly', '2025-Q3')).toEqual(['350.00', '240.00', '110.00']);
    expect(await read('quarterly', '2025-Q4')).toEqual(['360.00', '255.00', '105.00']);
  });

  it('counts every line of a month, transfers included', async () => {
    // Without the transfers July was 100 / 80 / 20.
    expect(await read('monthly', '2025-07')).toEqual(['110.00', '85.00', '25.00']);
  });

  it('counts every line of the year to date, transfers included', async () => {
    const totals = await makeBudgetMonthlyYtdTotalsReader({
      budgetDb: db,
      logger,
    }).getMonthlyYtdTotals({
      entityCui: ENTITY,
      periodKey: '2025-07',
      reportType: DETAILED,
    });
    const value = totals._unsafeUnwrap();
    // Without the transfers July's year to date was 700 / 560 / 140.
    expect(
      [value.totalIncome, value.totalExpenses, value.budgetBalance].map((v) => v.toFixed(2))
    ).toEqual(['770.00', '595.00', '175.00']);
  });
});
