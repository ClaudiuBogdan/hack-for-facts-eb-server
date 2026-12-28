-- Direct purchases among the money flows (server, 2026-12-25): the relations of the purchase release the
-- kernel reads, for tests/e2e/direct-purchases.test.ts.
--
-- The monthly sums are the data platform's definitions, constraints included. The purchases are cut to
-- the columns read and their partial index. The classification has no check of a code's control digit
-- (the fixture's codes are invented). The names view stands on a table here; the real one is read in
-- tests/integration/shared/sitemap-lists.pg.test.ts, on the whole migration chain.

create schema procurement_v3;

create table procurement_v3.da_purchases (
  purchase_id text primary key,
  source_name text not null,
  finalization_day date,
  counted boolean not null
);
create index da_purchases_counted_day_idx on procurement_v3.da_purchases (finalization_day) where counted;

create table procurement_v3.da_release (data_as_of timestamptz not null);

create table procurement_v3.supplier_privacy (
  fiscal_code_clean text primary key,
  supplier_id bigint generated always as identity constraint supplier_privacy_supplier_id_key unique,
  supplier_kind text not null
    constraint supplier_privacy_supplier_kind_check
    check (supplier_kind in ('company', 'sole_trader', 'natural_person', 'unverified')),
  public boolean not null,
  constraint supplier_privacy_public_check check (not public or supplier_kind = 'company')
);
create view procurement_v3.supplier_disclosure with (security_barrier = true) as
  select sp.fiscal_code_clean, sp.supplier_id
  from procurement_v3.supplier_privacy sp
  where sp.public and sp.supplier_kind = 'company';

create table procurement_v3.supplier_name_rows (fiscal_code_clean text, code_shown boolean);
create view procurement_v3.supplier_names_public with (security_barrier = true) as
  select fiscal_code_clean, code_shown from procurement_v3.supplier_name_rows;

create table procurement_v3.da_rollup_supplier_month (
  supplier_ref bigint constraint da_rollup_supplier_month_supplier_ref_check check (supplier_ref >= 0),
  month date,
  purchases bigint not null,
  counted_purchases bigint not null,
  counted_value numeric(20, 2) not null,
  symbolic_purchases bigint not null,
  constraint da_rollup_supplier_month_key unique nulls not distinct (supplier_ref, month),
  constraint da_rollup_supplier_month_month_check check (month = date_trunc('month', month)::date),
  constraint da_rollup_supplier_month_measures_check check (
    counted_purchases between 0 and purchases and symbolic_purchases between 0 and purchases
    and (counted_purchases > 0 or counted_value = 0))
);

create table procurement_v3.da_rollup_authority_month (
  authority_cui text,
  month date,
  purchases bigint not null,
  counted_purchases bigint not null,
  counted_value numeric(20, 2) not null,
  symbolic_purchases bigint not null,
  constraint da_rollup_authority_month_key unique nulls not distinct (authority_cui, month),
  constraint da_rollup_authority_month_month_check check (month = date_trunc('month', month)::date),
  constraint da_rollup_authority_month_measures_check check (
    counted_purchases between 0 and purchases and symbolic_purchases between 0 and purchases
    and (counted_purchases > 0 or counted_value = 0))
);

create table procurement_v3.da_rollup_authority_supplier_month (
  supplier_ref bigint
    constraint da_rollup_authority_supplier_month_supplier_ref_check check (supplier_ref >= 0),
  authority_cui text,
  month date,
  county_code text,
  region text,
  purchases bigint not null,
  counted_purchases bigint not null,
  counted_value numeric(20, 2) not null,
  symbolic_purchases bigint not null,
  constraint da_rollup_authority_supplier_month_key
    unique nulls not distinct (supplier_ref, authority_cui, month),
  constraint da_rollup_authority_supplier_month_month_check check (month = date_trunc('month', month)::date),
  constraint da_rollup_authority_supplier_month_measures_check check (
    counted_purchases between 0 and purchases and symbolic_purchases between 0 and purchases
    and (counted_purchases > 0 or counted_value = 0))
);
create index da_rollup_authority_supplier_month_authority_idx
  on procurement_v3.da_rollup_authority_supplier_month (authority_cui, month);
