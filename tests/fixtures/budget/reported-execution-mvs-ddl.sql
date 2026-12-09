-- Budget asOf (server, 2026-12-09): the REAL DDL of the two reported-execution summaries the budget
-- repository's asOf reads, for tests/e2e/public-money-one-read.test.ts.
--
-- Produced by applying the data repo's prod-migration 20261113T214000
-- budget_reported_execution_summaries (origin/main 701966b88, 2026-12-09) to a scratch postgres:16-alpine over the
-- stand-in source table below, then `pg_dump --schema-only --no-owner --no-privileges --no-comments` of the
-- two materialized views. The views and their indexes are as the migration creates them.
--
-- The source table is a STAND-IN: budget.execution_line_items has many more columns and is partitioned by
-- reporting_year (data repo 20260612T110200 budget_facts). This one carries only the columns the views read,
-- with the same types, so the tests can seed rows and refresh the views.

create table budget.execution_line_items (
  reporting_year integer not null,
  reporting_month integer not null,
  quarter integer check (quarter between 1 and 4),
  entity_cui text not null,
  main_creditor_cui text,
  report_type text not null,
  account_category text not null,
  ytd_amount numeric(18,2) not null,
  monthly_amount numeric(18,2) not null default 0,
  quarterly_amount numeric(18,2),
  is_monthly boolean not null default false,
  is_quarterly boolean not null default false,
  is_yearly boolean not null default false
);

CREATE MATERIALIZED VIEW budget.mv_execution_reported_annual AS
 SELECT reporting_year AS year,
    entity_cui,
    main_creditor_cui,
    report_type,
    sum(
        CASE
            WHEN (account_category = 'vn'::text) THEN COALESCE(ytd_amount, (0)::numeric)
            ELSE (0)::numeric
        END) AS total_income,
    sum(
        CASE
            WHEN (account_category = 'ch'::text) THEN COALESCE(ytd_amount, (0)::numeric)
            ELSE (0)::numeric
        END) AS total_expense,
    (sum(
        CASE
            WHEN (account_category = 'vn'::text) THEN COALESCE(ytd_amount, (0)::numeric)
            ELSE (0)::numeric
        END) - sum(
        CASE
            WHEN (account_category = 'ch'::text) THEN COALESCE(ytd_amount, (0)::numeric)
            ELSE (0)::numeric
        END)) AS budget_balance
   FROM budget.execution_line_items
  WHERE (is_yearly AND (account_category = ANY (ARRAY['vn'::text, 'ch'::text])))
  GROUP BY reporting_year, entity_cui, main_creditor_cui, report_type
  WITH NO DATA;

CREATE MATERIALIZED VIEW budget.mv_execution_reported_monthly AS
 SELECT reporting_year AS year,
    reporting_month AS month,
    entity_cui,
    main_creditor_cui,
    report_type,
    sum(
        CASE
            WHEN (account_category = 'vn'::text) THEN COALESCE(monthly_amount, (0)::numeric)
            ELSE (0)::numeric
        END) AS total_income,
    sum(
        CASE
            WHEN (account_category = 'ch'::text) THEN COALESCE(monthly_amount, (0)::numeric)
            ELSE (0)::numeric
        END) AS total_expense,
    (sum(
        CASE
            WHEN (account_category = 'vn'::text) THEN COALESCE(monthly_amount, (0)::numeric)
            ELSE (0)::numeric
        END) - sum(
        CASE
            WHEN (account_category = 'ch'::text) THEN COALESCE(monthly_amount, (0)::numeric)
            ELSE (0)::numeric
        END)) AS budget_balance
   FROM budget.execution_line_items
  WHERE (is_monthly AND (account_category = ANY (ARRAY['vn'::text, 'ch'::text])))
  GROUP BY reporting_year, reporting_month, entity_cui, main_creditor_cui, report_type
  WITH NO DATA;

CREATE INDEX mv_execution_reported_annual_balance ON budget.mv_execution_reported_annual USING btree (year, budget_balance DESC);

CREATE INDEX mv_execution_reported_annual_entity ON budget.mv_execution_reported_annual USING btree (entity_cui, report_type, year, main_creditor_cui);

CREATE UNIQUE INDEX mv_execution_reported_annual_key ON budget.mv_execution_reported_annual USING btree (year, entity_cui, report_type, main_creditor_cui) NULLS NOT DISTINCT;

CREATE INDEX mv_execution_reported_monthly_entity ON budget.mv_execution_reported_monthly USING btree (entity_cui, report_type, year, month, main_creditor_cui);

CREATE UNIQUE INDEX mv_execution_reported_monthly_key ON budget.mv_execution_reported_monthly USING btree (year, month, entity_cui, report_type, main_creditor_cui) NULLS NOT DISTINCT;
