-- Company.publicMoney (server, 2026-12-09): the REAL serving-DB DDL of the two tables the kernel flows
-- repository's payee money read touches, for tests/e2e/public-money-one-read.test.ts.
--
-- Produced by applying the data repo's prod-migrations that create or change these tables (origin/main
-- 701966b88, 2026-12-09: 20260611T220000 companies_domain, 20260614T090000 procurement_domain, 20260616T120000
-- procurement_flow_staleness_indexes, 20260628T100000 core_entity_names, 20260629T100000
-- core_org_display_name_and_mint, 20260630T140000 companies_v2_core_privacy, 20260811T161000
-- core_privacy_class_invariants, 20261114T090000 core_fiscal_code_classifier) in order to a scratch
-- postgres:16-alpine, then `pg_dump --schema-only --no-owner --no-privileges --no-comments` of the two
-- tables. 20260617T231000 ngo_domain was left out: it needs tables outside this set and adds only views
-- and an index on core.organizations (cui) that organizations_cui_uq below already covers. Nothing is
-- edited. Regenerate the same way when the data side changes these tables.
--
-- Tables: core.organizations, flows.money_flows.

CREATE TABLE core.organizations (
    org_id bigint NOT NULL,
    cui text,
    registration_number text,
    kind text DEFAULT 'unknown'::text NOT NULL,
    name text NOT NULL,
    normalized_name text,
    county_name text,
    locality_name text,
    siruta_code integer,
    first_seen_source text NOT NULL,
    attrs jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    name_source text,
    name_synced_at timestamp with time zone,
    names_by_source jsonb DEFAULT '{}'::jsonb NOT NULL,
    display_name text,
    privacy_class text DEFAULT 'public'::text NOT NULL,
    CONSTRAINT organizations_kind_check CHECK ((kind = ANY (ARRAY['company'::text, 'public_entity'::text, 'ngo'::text, 'foreign'::text, 'person'::text, 'unknown'::text]))),
    CONSTRAINT organizations_privacy_class_check CHECK ((privacy_class = ANY (ARRAY['public'::text, 'personal_moderate'::text, 'restricted'::text])))
);

ALTER TABLE core.organizations ALTER COLUMN org_id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME core.organizations_org_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE flows.money_flows (
    flow_id bigint NOT NULL,
    flow_type text NOT NULL,
    source_id text NOT NULL,
    source_ref text NOT NULL,
    payer_cui text,
    payer_name text,
    payer_org_id bigint,
    payee_cui text,
    payee_name text,
    payee_org_id bigint,
    amount_ron numeric(18,2),
    amount_eur numeric(18,2),
    currency text,
    flow_date date,
    flow_year integer,
    title text,
    classification_system text,
    classification_code text,
    county_name text,
    attrs jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT money_flows_type_check CHECK ((flow_type = ANY (ARRAY['procurement_contract'::text, 'direct_acquisition'::text, 'pnrr_payment'::text, 'pnrr_commitment'::text, 'pnrr_subcontract'::text, 'budget_execution'::text, 'other'::text])))
);

ALTER TABLE flows.money_flows ALTER COLUMN flow_id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME flows.money_flows_flow_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

ALTER TABLE ONLY core.organizations
    ADD CONSTRAINT organizations_pkey PRIMARY KEY (org_id);

ALTER TABLE core.organizations
    ADD CONSTRAINT organizations_public_class_short_cui_check CHECK (((privacy_class <> 'public'::text) OR (length(NULLIF(regexp_replace(upper(TRIM(BOTH FROM cui)), '^RO|[^0-9]'::text, ''::text, 'g'::text), ''::text)) <= 10) OR (NULLIF(regexp_replace(upper(TRIM(BOTH FROM cui)), '^RO|[^0-9]'::text, ''::text, 'g'::text), ''::text) IS NULL))) NOT VALID;

ALTER TABLE ONLY flows.money_flows
    ADD CONSTRAINT money_flows_pkey PRIMARY KEY (flow_id);

ALTER TABLE ONLY flows.money_flows
    ADD CONSTRAINT money_flows_source_id_source_ref_key UNIQUE (source_id, source_ref);

CREATE UNIQUE INDEX organizations_cui_uq ON core.organizations USING btree (cui) WHERE (cui IS NOT NULL);

CREATE INDEX money_flows_flow_year_idx ON flows.money_flows USING btree (flow_year);

CREATE INDEX money_flows_payee_cui_idx ON flows.money_flows USING btree (payee_cui);

CREATE INDEX money_flows_payer_cui_idx ON flows.money_flows USING btree (payer_cui);
