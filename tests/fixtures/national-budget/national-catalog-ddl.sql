-- National budget catalog reads (national-budget-cache-20261211): the REAL serving-DB DDL of the
-- relations budgetNationalCatalog and the approved-lane roots touch, for
-- tests/e2e/budget-national-cache.test.ts.
--
-- Produced by applying the data repo's prod-migrations (origin/main fb179261a, 2026-12-11) that create or alter
-- them, in order, to a scratch postgres:18-alpine with a stub etl.load_runs / etl.sync_policy:
--   20260921T030000__mfin_execution_releases, 20260921T040000__mfin_national_budget_series,
--   20260924T090000__mfin_historical_contract, 20260924T090002__mfin_bulletin_family_contract,
--   20260925T160000__budget_approved_budget_lines, 20260926T100000__budget_approved_lines_editions,
--   20261124T110000__mfin_national_budget_catalog_v2;
--   add 20261227T193000__budget_inventory_index for the approved snapshot probe.
-- then `pg_dump --schema-only --no-owner --no-privileges --no-comments` of budget.approved_budget_lines,
-- budget.execution_release_selections, budget.execution_bgc_item_catalog_v1 and _v2.
-- Edits, nothing else: the dump's session preamble is removed; budget.execution_digest is added verbatim
-- (pg_get_functiondef) because the selections table's generated column calls it; dropped as pointing
-- outside this set (their functions or tables are not here, and no read depends on them):
--   TRIGGER execution_release_selections b_selection
--   TRIGGER execution_release_selections committed_receipt
--   TRIGGER execution_release_selections immutable_rows
--   TRIGGER execution_release_selections immutable_truncate
--   FK CONSTRAINT approved_budget_lines approved_budget_lines_run_id_fkey
--   FK CONSTRAINT execution_release_selections execution_release_selections_load_run_id_fkey
--   FK CONSTRAINT execution_release_selections execution_release_selections_release_id_period_end_fkey
--   FK CONSTRAINT execution_release_selections execution_release_selections_release_id_seal_sha256_fkey
-- Regenerate the same way when the data side changes these relations.

CREATE SCHEMA IF NOT EXISTS budget;

CREATE FUNCTION budget.execution_digest(value jsonb)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE STRICT
AS $function$
      select encode(sha256(convert_to(value::text,'UTF8')),'hex') $function$;

--
-- Name: approved_budget_lines; Type: TABLE; Schema: budget; Owner: -
--

CREATE TABLE budget.approved_budget_lines (
    interpretation_id text NOT NULL,
    record_index integer NOT NULL,
    field text NOT NULL,
    budget_year integer NOT NULL,
    publication text NOT NULL,
    fund text NOT NULL,
    form text NOT NULL,
    annex text NOT NULL,
    authority_code text NOT NULL,
    authority_name text NOT NULL,
    report_title text NOT NULL,
    capitol text NOT NULL,
    subcapitol text NOT NULL,
    paragraf text NOT NULL,
    grupa text,
    titlu text,
    articol text NOT NULL,
    alineat text NOT NULL,
    label text NOT NULL,
    row_role text NOT NULL,
    credit_type text,
    context_record_index integer,
    context_label text,
    measure text NOT NULL,
    measure_year integer NOT NULL,
    token text NOT NULL,
    amount numeric NOT NULL,
    unit text NOT NULL,
    source_file_id text NOT NULL,
    content_sha256 text NOT NULL,
    object_key text NOT NULL,
    object_version_id text NOT NULL,
    run_id bigint,
    loaded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT approved_budget_lines_check CHECK (((row_role = 'credit'::text) = (credit_type IS NOT NULL))),
    CONSTRAINT approved_budget_lines_check1 CHECK (((row_role = 'credit'::text) = ((context_record_index IS NOT NULL) AND (context_label IS NOT NULL)))),
    CONSTRAINT approved_budget_lines_check2 CHECK (((grupa IS NULL) <> (titlu IS NULL))),
    CONSTRAINT approved_budget_lines_check3 CHECK (((measure = 'approved'::text) = (measure_year = budget_year))),
    CONSTRAINT approved_budget_lines_credit_type_check CHECK ((credit_type = ANY (ARRAY['commitment_credits'::text, 'budget_credits'::text]))),
    CONSTRAINT approved_budget_lines_field_year_check CHECK (((field =
CASE
    WHEN (measure = 'approved'::text) THEN ('PROGRAM_'::text || (measure_year)::text)
    ELSE ('ESTIMARI'::text || (measure_year)::text)
END) AND ((measure_year >= budget_year) AND (measure_year <= (budget_year + 3))))),
    CONSTRAINT approved_budget_lines_measure_check CHECK ((measure = ANY (ARRAY['approved'::text, 'forecast'::text]))),
    CONSTRAINT approved_budget_lines_record_index_check CHECK ((record_index >= 0)),
    CONSTRAINT approved_budget_lines_row_role_check CHECK ((row_role = ANY (ARRAY['descriptor'::text, 'credit'::text]))),
    CONSTRAINT approved_budget_lines_unit_check CHECK ((unit = 'thousand_lei'::text))
);

--
-- Name: execution_bgc_item_catalog_v1; Type: VIEW; Schema: budget; Owner: -
--

CREATE VIEW budget.execution_bgc_item_catalog_v1 AS
 SELECT 'bgc-item-map-v1'::text AS mapping_version,
    item_id,
    section,
    source_label,
    related_scope_item_id,
    'https://mfinante.gov.ro/domenii/bugetul-de-stat/informatii-executie-bugetara'::text AS source_url
   FROM ( VALUES ('mfin.bgc.revenue.total'::text,'revenue'::text,'venituri totale'::text,NULL::text), ('mfin.bgc.revenue.current'::text,'revenue'::text,'venituri curente'::text,NULL::text), ('mfin.bgc.revenue.tax'::text,'revenue'::text,'venituri fiscale'::text,NULL::text), ('mfin.bgc.revenue.income_profit_capital_tax'::text,'revenue'::text,'impozitul pe profit, salarii, venit si castiguri din capital'::text,NULL::text), ('mfin.bgc.revenue.profit_tax'::text,'revenue'::text,'impozitul pe profit'::text,NULL::text), ('mfin.bgc.revenue.salary_income_tax'::text,'revenue'::text,'impozitul pe salarii si venit'::text,NULL::text), ('mfin.bgc.revenue.other_income_profit_capital_tax'::text,'revenue'::text,'alte impozite pe venit, profit si castiguri din capital'::text,NULL::text), ('mfin.bgc.revenue.property_tax'::text,'revenue'::text,'impozite si taxe pe proprietate'::text,NULL::text), ('mfin.bgc.revenue.goods_services_tax'::text,'revenue'::text,'impozite si taxe pe bunuri si servicii'::text,NULL::text), ('mfin.bgc.revenue.vat'::text,'revenue'::text,'tva'::text,NULL::text), ('mfin.bgc.revenue.excise'::text,'revenue'::text,'accize'::text,NULL::text), ('mfin.bgc.revenue.other_goods_services_tax'::text,'revenue'::text,'alte impozite si taxe pe bunuri si servicii'::text,NULL::text), ('mfin.bgc.revenue.use_authorisation_activity_tax'::text,'revenue'::text,'taxe pe utilizarea bunurilor, autorizarea utilizarii bunurilor sau pe desfasurarea de activitati'::text,NULL::text), ('mfin.bgc.revenue.customs'::text,'revenue'::text,'impozit pe comertul exterior si tranzactiile internationale (taxe vamale)'::text,NULL::text), ('mfin.bgc.revenue.other_tax'::text,'revenue'::text,'alte impozite si taxe fiscale'::text,NULL::text), ('mfin.bgc.revenue.social_contributions'::text,'revenue'::text,'contributii de asigurari'::text,NULL::text), ('mfin.bgc.revenue.non_tax'::text,'revenue'::text,'venituri nefiscale'::text,NULL::text), ('mfin.bgc.revenue.subsidies'::text,'revenue'::text,'subventii'::text,NULL::text), ('mfin.bgc.revenue.capital'::text,'revenue'::text,'venituri din capital'::text,NULL::text), ('mfin.bgc.revenue.donations'::text,'revenue'::text,'donatii'::text,NULL::text), ('mfin.bgc.revenue.eu_other_donor_receipts'::text,'revenue'::text,'sume primite de la ue/alti donatori in contul platilor efectuate si prefinantari'::text,NULL::text), ('mfin.bgc.revenue.financial_operations'::text,'revenue'::text,'operatiuni financiare'::text,NULL::text), ('mfin.bgc.revenue.pending_distribution'::text,'revenue'::text,'sume in curs de distribuire'::text,NULL::text), ('mfin.bgc.revenue.other_eu_receipts'::text,'revenue'::text,'alte sume primite de la ue'::text,NULL::text), ('mfin.bgc.revenue.eu_2014_2020_receipts'::text,'revenue'::text,'sume primite de la ue/alti donatori in contul platilor efectuate si prefinantari aferente cadrului financiar 2014-2020'::text,NULL::text), ('mfin.bgc.revenue.digitalisation_additional'::text,'revenue'::text,'venituri suplimentare incasate din digitalizare'::text,NULL::text), ('mfin.bgc.revenue.pnrr_grants'::text,'revenue'::text,'sume aferente asistentei financiare nerambursabile alocate pentru pnrr'::text,NULL::text), ('mfin.bgc.expenditure.total'::text,'expenditure'::text,'cheltuieli totale'::text,NULL::text), ('mfin.bgc.expenditure.current'::text,'expenditure'::text,'cheltuieli curente'::text,NULL::text), ('mfin.bgc.expenditure.personnel'::text,'expenditure'::text,'cheltuieli de personal'::text,NULL::text), ('mfin.bgc.expenditure.goods_services'::text,'expenditure'::text,'bunuri si servicii'::text,NULL::text), ('mfin.bgc.expenditure.interest'::text,'expenditure'::text,'dobanzi'::text,NULL::text), ('mfin.bgc.expenditure.subsidies'::text,'expenditure'::text,'subventii'::text,NULL::text), ('mfin.bgc.expenditure.transfers_total'::text,'expenditure'::text,'transferuri - total'::text,NULL::text), ('mfin.bgc.expenditure.public_unit_transfers'::text,'expenditure'::text,'transferuri intre unitati ale administratiei publice'::text,NULL::text), ('mfin.bgc.expenditure.other_transfers'::text,'expenditure'::text,'alte transferuri'::text,NULL::text), ('mfin.bgc.expenditure.external_grant_projects'::text,'expenditure'::text,'proiecte cu finantare din fonduri externe nerambursabile'::text,NULL::text), ('mfin.bgc.expenditure.social_assistance'::text,'expenditure'::text,'asistenta sociala'::text,NULL::text), ('mfin.bgc.expenditure.eu_2014_2020_projects'::text,'expenditure'::text,'proiecte cu finantare din fonduri externe nerambursabile aferente cadrului financiar 2014-2020'::text,'mfin.bgc.expenditure.eu_2014_2020_modernisation_projects'::text), ('mfin.bgc.expenditure.other'::text,'expenditure'::text,'alte cheltuieli'::text,NULL::text), ('mfin.bgc.expenditure.repayable_programmes'::text,'expenditure'::text,'cheltuieli aferente programelor cu finantare rambursabila'::text,NULL::text), ('mfin.bgc.expenditure.capital'::text,'expenditure'::text,'cheltuieli de capital'::text,NULL::text), ('mfin.bgc.expenditure.nonfinancial_assets'::text,'expenditure'::text,'active nefinanciare'::text,NULL::text), ('mfin.bgc.expenditure.financial_assets'::text,'expenditure'::text,'active financiare'::text,NULL::text), ('mfin.bgc.expenditure.financial_operations'::text,'expenditure'::text,'operatiuni financiare'::text,NULL::text), ('mfin.bgc.expenditure.loans'::text,'expenditure'::text,'imprumuturi'::text,NULL::text), ('mfin.bgc.expenditure.loan_repayments'::text,'expenditure'::text,'rambursari de credite'::text,NULL::text), ('mfin.bgc.expenditure.prior_year_recovered_payments'::text,'expenditure'::text,'plati efectuate in anii precedenti si recuperate in anul curent'::text,NULL::text), ('mfin.bgc.expenditure.pnrr_grant_projects'::text,'expenditure'::text,'proiecte cu finantare din sumele reprezentand asistenta financiara nerambursabila aferenta pnrr'::text,NULL::text), ('mfin.bgc.expenditure.pnrr_loan_projects'::text,'expenditure'::text,'proiecte cu finantare din sumele aferente componentei de imprumut a pnrr'::text,NULL::text), ('mfin.bgc.expenditure.eu_2014_2020_modernisation_projects'::text,'expenditure'::text,'proiecte cu finantare din fonduri externe nerambursabile aferente cadrului financiar 2014-2020 si din fondul de modernizare'::text,'mfin.bgc.expenditure.eu_2014_2020_projects'::text), ('mfin.bgc.balance.surplus_deficit'::text,'balance'::text,'excedent(+) / deficit(-)'::text,NULL::text)) items(item_id, section, source_label, related_scope_item_id);

--
-- Name: execution_release_selections; Type: TABLE; Schema: budget; Owner: -
--

CREATE TABLE budget.execution_release_selections (
    selection_id uuid NOT NULL,
    period_end date NOT NULL,
    release_id uuid NOT NULL,
    seal_sha256 text NOT NULL,
    previous_selection_id uuid,
    load_run_id bigint NOT NULL,
    reason text NOT NULL,
    gate_artifact jsonb NOT NULL,
    gate_sha256 text GENERATED ALWAYS AS (budget.execution_digest(gate_artifact)) STORED,
    selected_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT execution_release_selections_check CHECK ((previous_selection_id IS DISTINCT FROM selection_id)),
    CONSTRAINT execution_release_selections_gate_artifact_check CHECK ((jsonb_typeof(gate_artifact) = 'object'::text)),
    CONSTRAINT execution_release_selections_reason_check CHECK ((length(btrim(reason)) > 0))
);

--
-- Name: execution_bgc_item_catalog_v2; Type: VIEW; Schema: budget; Owner: -
--

CREATE VIEW budget.execution_bgc_item_catalog_v2 AS
 SELECT execution_bgc_item_catalog_v1.mapping_version,
    execution_bgc_item_catalog_v1.item_id,
    execution_bgc_item_catalog_v1.section,
    execution_bgc_item_catalog_v1.source_label,
    execution_bgc_item_catalog_v1.related_scope_item_id,
    execution_bgc_item_catalog_v1.source_url
   FROM budget.execution_bgc_item_catalog_v1
UNION ALL
 SELECT items.mapping_version,
    items.item_id,
    items.section,
    items.source_label,
    items.related_scope_item_id,
    'https://mfinante.gov.ro/domenii/bugetul-de-stat/informatii-executie-bugetara'::text AS source_url
   FROM ( VALUES ('bgc-item-map-v2'::text,'mfin.bgc.expenditure.safe_programme'::text,'expenditure'::text,'cheltuieli aferente planului safe'::text,NULL::text)) items(mapping_version, item_id, section, source_label, related_scope_item_id);

--
-- Name: approved_budget_lines approved_budget_lines_pkey; Type: CONSTRAINT; Schema: budget; Owner: -
--

ALTER TABLE ONLY budget.approved_budget_lines
    ADD CONSTRAINT approved_budget_lines_pkey PRIMARY KEY (interpretation_id, record_index, field);

--
-- Name: execution_release_selections execution_release_selections_load_run_id_key; Type: CONSTRAINT; Schema: budget; Owner: -
--

ALTER TABLE ONLY budget.execution_release_selections
    ADD CONSTRAINT execution_release_selections_load_run_id_key UNIQUE (load_run_id);

--
-- Name: execution_release_selections execution_release_selections_period_end_previous_selection__key; Type: CONSTRAINT; Schema: budget; Owner: -
--

ALTER TABLE ONLY budget.execution_release_selections
    ADD CONSTRAINT execution_release_selections_period_end_previous_selection__key UNIQUE NULLS NOT DISTINCT (period_end, previous_selection_id);

--
-- Name: execution_release_selections execution_release_selections_period_end_selection_id_key; Type: CONSTRAINT; Schema: budget; Owner: -
--

ALTER TABLE ONLY budget.execution_release_selections
    ADD CONSTRAINT execution_release_selections_period_end_selection_id_key UNIQUE (period_end, selection_id);

--
-- Name: execution_release_selections execution_release_selections_pkey; Type: CONSTRAINT; Schema: budget; Owner: -
--

ALTER TABLE ONLY budget.execution_release_selections
    ADD CONSTRAINT execution_release_selections_pkey PRIMARY KEY (selection_id);

--
-- Name: approved_budget_lines_scope_idx; Type: INDEX; Schema: budget; Owner: -
--

CREATE INDEX approved_budget_lines_scope_idx ON budget.approved_budget_lines USING btree (budget_year, fund, form, authority_code);

--
-- Name: execution_release_selections execution_release_selections_period_end_previous_selection_fkey; Type: FK CONSTRAINT; Schema: budget; Owner: -
--

ALTER TABLE ONLY budget.execution_release_selections
    ADD CONSTRAINT execution_release_selections_period_end_previous_selection_fkey FOREIGN KEY (period_end, previous_selection_id) REFERENCES budget.execution_release_selections(period_end, selection_id);

-- 20261227T193000: covering key for the snapshot inventory (no column changes).
CREATE INDEX approved_budget_lines_inventory_idx ON budget.approved_budget_lines
  (budget_year, publication, fund, form, interpretation_id, field, measure, measure_year);
