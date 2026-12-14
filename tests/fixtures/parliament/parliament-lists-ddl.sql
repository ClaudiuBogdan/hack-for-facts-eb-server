-- Parliament list pages (server PR 1, 2026-12-09): the REAL serving-DB DDL of the
-- tables these reads touch, for tests/e2e/parliament-lists-pr1.test.ts.
--
-- Produced by applying the data repo's 56 parliament prod-migrations (origin/main
-- 2d1ae537f, 2026-12-09) in order to a scratch postgres:16-alpine, then
-- `pg_dump --schema-only --no-owner --no-privileges --no-comments` of the 12 tables
-- below. Three foreign keys to tables outside this set (persons,
-- parliamentary_groups, speeches) are dropped; nothing else is edited.
-- Regenerate the same way when the data side changes these tables.
--
-- Tables: members, bills, bill_lifecycle_current, bill_initiative_kind,
-- stenogram_sessions, stenogram_segments, committees, sittings, sitting_agendas,
-- sitting_agenda_sittings, sitting_agenda_items, sitting_agenda_item_documents.

CREATE TABLE parliament.bill_initiative_kind (
    bill_key text NOT NULL,
    initiative_kind text NOT NULL,
    raw_value text,
    classification_method text NOT NULL,
    classification_version text NOT NULL,
    review_required boolean NOT NULL,
    issue_flags jsonb DEFAULT '[]'::jsonb NOT NULL,
    evidence jsonb DEFAULT '{}'::jsonb NOT NULL,
    source_url text NOT NULL,
    privacy_class text DEFAULT 'public'::text NOT NULL,
    source_updated_at timestamp with time zone,
    built_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT bill_initiative_kind_initiative_kind_check CHECK ((initiative_kind = ANY (ARRAY['government'::text, 'parliamentary'::text, 'unknown'::text])))
);

CREATE TABLE parliament.bill_lifecycle_current (
    bill_key text NOT NULL,
    lifecycle_phase text NOT NULL,
    lifecycle_status text NOT NULL,
    raw_status_text text,
    classification_method text NOT NULL,
    classification_version text NOT NULL,
    review_required boolean NOT NULL,
    issue_flags jsonb DEFAULT '[]'::jsonb NOT NULL,
    evidence jsonb DEFAULT '{}'::jsonb NOT NULL,
    source_url text NOT NULL,
    privacy_class text DEFAULT 'public'::text NOT NULL,
    source_updated_at timestamp with time zone,
    built_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT bill_lifecycle_current_lifecycle_phase_check CHECK ((lifecycle_phase = ANY (ARRAY['active'::text, 'terminal'::text]))),
    CONSTRAINT bill_lifecycle_current_lifecycle_status_check CHECK ((lifecycle_status = ANY (ARRAY['enacted'::text, 'rejected'::text, 'withdrawn'::text, 'lapsed'::text, 'in_progress'::text])))
);

CREATE TABLE parliament.bills (
    bill_key text NOT NULL,
    plx_number text,
    plx_year integer,
    senate_number text,
    senate_year integer,
    title text,
    final_law_number text,
    final_law_year integer,
    attrs jsonb DEFAULT '{}'::jsonb NOT NULL,
    source_updated_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    privacy_class text DEFAULT 'public'::text NOT NULL,
    is_canonical boolean DEFAULT true NOT NULL,
    dup_group_id text,
    canonical_bill_key text,
    canonical_match_method text,
    canonical_match_evidence jsonb DEFAULT '{}'::jsonb NOT NULL,
    dup_review text,
    decision_chamber text,
    CONSTRAINT bills_canonical_consistency_check CHECK (((is_canonical AND (canonical_bill_key IS NULL)) OR ((NOT is_canonical) AND (canonical_bill_key IS NOT NULL) AND (dup_group_id IS NOT NULL)))),
    CONSTRAINT bills_canonical_match_method_check CHECK (((canonical_match_method IS NULL) OR (canonical_match_method = ANY (ARRAY['senate_cdep_project_url'::text, 'cdep_senate_fisa_url'::text])))),
    CONSTRAINT bills_dup_review_check CHECK (((dup_review IS NULL) OR (dup_review = ANY (ARRAY['multi_senate'::text, 'law_inconsistent'::text])))),
    CONSTRAINT bills_privacy_class_check CHECK ((privacy_class = ANY (ARRAY['public'::text, 'restricted'::text])))
);

CREATE TABLE parliament.committees (
    committee_key text NOT NULL,
    chamber text NOT NULL,
    native_id text,
    legislature text,
    source_scope text,
    committee_type text,
    name text NOT NULL,
    meeting_tip text,
    source_url text NOT NULL,
    source_request_key text,
    response_id bigint,
    privacy_class text DEFAULT 'public'::text NOT NULL,
    attrs jsonb DEFAULT '{}'::jsonb NOT NULL,
    source_updated_at timestamp with time zone,
    loaded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT committees_chamber_check CHECK ((chamber = ANY (ARRAY['cdep'::text, 'senate'::text]))),
    CONSTRAINT committees_privacy_class_check CHECK ((privacy_class = ANY (ARRAY['public'::text, 'restricted'::text])))
);

CREATE TABLE parliament.members (
    mandate_key text NOT NULL,
    chamber text,
    legislature text,
    full_name text,
    normalized_name text,
    group_name text,
    group_id text,
    constituency_name text,
    birth_date date,
    birth_date_text text,
    birth_date_parse_method text,
    attrs jsonb DEFAULT '{}'::jsonb NOT NULL,
    source_updated_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    person_id bigint,
    is_current boolean DEFAULT false NOT NULL,
    mandate_end_date date,
    mandate_end_reason text,
    mandate_end_text text,
    privacy_class text DEFAULT 'public'::text NOT NULL,
    CONSTRAINT members_privacy_class_check CHECK ((privacy_class = ANY (ARRAY['public'::text, 'restricted'::text])))
);

CREATE TABLE parliament.sitting_agenda_item_documents (
    agenda_item_document_key text NOT NULL,
    agenda_item_key text,
    bill_key text,
    source_bill_idp text,
    ozitm text NOT NULL,
    document_url text NOT NULL,
    label text,
    document_date date,
    document_date_text text,
    manifest_side text NOT NULL,
    attrs jsonb DEFAULT '{}'::jsonb NOT NULL,
    source_updated_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    privacy_class text DEFAULT 'public'::text NOT NULL,
    is_current boolean DEFAULT true NOT NULL,
    CONSTRAINT sitting_agenda_item_documents_manifest_side_check CHECK ((manifest_side = ANY (ARRAY['project_file'::text, 'caseta_scan'::text, 'unknown'::text]))),
    CONSTRAINT sitting_agenda_item_documents_privacy_class_check CHECK ((privacy_class = ANY (ARRAY['public'::text, 'restricted'::text])))
);

CREATE TABLE parliament.sitting_agenda_items (
    agenda_item_key text NOT NULL,
    agenda_key text NOT NULL,
    row_index integer NOT NULL,
    anchor text,
    item_number_text text,
    item_kind text NOT NULL,
    bill_key text,
    source_bill_idp text,
    bill_label text,
    bill_family text,
    title_text text,
    description_text text,
    description_html text,
    ozitm text,
    law_category text,
    senate_disposition text,
    senate_disposition_date date,
    committee_rapporteurs text[] DEFAULT '{}'::text[] NOT NULL,
    procedure_urgency boolean DEFAULT false NOT NULL,
    decisional_chamber boolean DEFAULT false NOT NULL,
    debate_reservation boolean DEFAULT false NOT NULL,
    resolution_status text NOT NULL,
    attrs jsonb DEFAULT '{}'::jsonb NOT NULL,
    source_updated_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    privacy_class text DEFAULT 'public'::text NOT NULL,
    is_current boolean DEFAULT true NOT NULL,
    CONSTRAINT sitting_agenda_items_item_kind_check CHECK ((item_kind = ANY (ARRAY['administrative'::text, 'debate'::text, 'unknown'::text]))),
    CONSTRAINT sitting_agenda_items_privacy_class_check CHECK ((privacy_class = ANY (ARRAY['public'::text, 'restricted'::text]))),
    CONSTRAINT sitting_agenda_items_resolution_status_check CHECK ((resolution_status = ANY (ARRAY['linked'::text, 'unresolved'::text, 'not_applicable'::text])))
);

CREATE TABLE parliament.sitting_agenda_sittings (
    agenda_key text NOT NULL,
    sitting_key text NOT NULL,
    sitting_date date,
    resolution_status text NOT NULL,
    match_method text NOT NULL,
    evidence jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    privacy_class text DEFAULT 'public'::text NOT NULL,
    CONSTRAINT sitting_agenda_sittings_privacy_class_check CHECK ((privacy_class = ANY (ARRAY['public'::text, 'restricted'::text]))),
    CONSTRAINT sitting_agenda_sittings_resolution_status_check CHECK ((resolution_status = ANY (ARRAY['exact'::text, 'candidate'::text])))
);

CREATE TABLE parliament.sitting_agendas (
    agenda_key text NOT NULL,
    oid text NOT NULL,
    chamber text DEFAULT 'camera_deputatilor'::text NOT NULL,
    title text,
    approved_date date,
    approved_date_text text,
    pdf_url text,
    attrs jsonb DEFAULT '{}'::jsonb NOT NULL,
    source_updated_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    privacy_class text DEFAULT 'public'::text NOT NULL,
    CONSTRAINT sitting_agendas_privacy_class_check CHECK ((privacy_class = ANY (ARRAY['public'::text, 'restricted'::text])))
);

CREATE TABLE parliament.sittings (
    sitting_key text NOT NULL,
    chamber text NOT NULL,
    sitting_date date,
    sitting_date_source text NOT NULL,
    title text,
    source_system text DEFAULT 'cdep_agenda'::text NOT NULL,
    stenogram_ids text,
    attrs jsonb DEFAULT '{}'::jsonb NOT NULL,
    source_updated_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    privacy_class text DEFAULT 'public'::text NOT NULL,
    CONSTRAINT sittings_privacy_class_check CHECK ((privacy_class = ANY (ARRAY['public'::text, 'restricted'::text]))),
    CONSTRAINT sittings_sitting_date_source_check CHECK ((sitting_date_source = ANY (ARRAY['weekly_agenda'::text, 'ordinezi_title'::text, 'stenogram_title'::text, 'stenogram_session'::text, 'none'::text])))
);

CREATE TABLE parliament.stenogram_segments (
    segment_key text NOT NULL,
    session_key text NOT NULL,
    "position" integer NOT NULL,
    segment_kind text NOT NULL,
    text text NOT NULL,
    text_chars integer NOT NULL,
    speaker_name text,
    speaker_ref text,
    mandate_key text,
    speech_key text,
    agenda_ref text,
    source_url text NOT NULL,
    source_url_kind text NOT NULL,
    source_ref jsonb DEFAULT '{}'::jsonb NOT NULL,
    attrs jsonb DEFAULT '{}'::jsonb NOT NULL,
    privacy_class text DEFAULT 'public'::text NOT NULL,
    loaded_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    person_id bigint,
    speaker_resolution text DEFAULT 'not_applicable'::text NOT NULL,
    speaker_method text,
    speaker_confidence text,
    speaker_source_mandate text,
    speaker_candidates jsonb,
    CONSTRAINT parliament_stenogram_segments_kind_check CHECK ((segment_kind = ANY (ARRAY['SPEECH'::text, 'AGENDA_HEADING'::text, 'VOTE_RESULT'::text, 'CONTEXT'::text]))),
    CONSTRAINT parliament_stenogram_segments_position_check CHECK (("position" >= 0)),
    CONSTRAINT parliament_stenogram_segments_privacy_check CHECK ((privacy_class = ANY (ARRAY['public'::text, 'restricted'::text]))),
    CONSTRAINT parliament_stenogram_segments_resolved_mandate_check CHECK ((((speaker_resolution = 'resolved'::text) = (mandate_key IS NOT NULL)) AND ((person_id IS NULL) OR (mandate_key IS NOT NULL)) AND ((speaker_confidence IS NOT NULL) = (speaker_resolution = ANY (ARRAY['resolved'::text, 'non_member_capacity'::text]))) AND ((speaker_candidates IS NULL) OR (speaker_resolution = ANY (ARRAY['ambiguous'::text, 'unresolved'::text]))))),
    CONSTRAINT parliament_stenogram_segments_source_url_check CHECK ((source_url ~~ 'https://%'::text)),
    CONSTRAINT parliament_stenogram_segments_source_url_kind_check CHECK ((source_url_kind = ANY (ARRAY['exact'::text, 'lossy_root'::text, 'raw_response'::text]))),
    CONSTRAINT parliament_stenogram_segments_speaker_confidence_check CHECK ((speaker_confidence = ANY (ARRAY['exact'::text, 'high'::text, 'medium'::text, 'low'::text]))),
    CONSTRAINT parliament_stenogram_segments_speaker_identity_check CHECK ((((segment_kind = 'SPEECH'::text) AND (speaker_resolution <> 'not_applicable'::text) AND (speaker_method IS NOT NULL)) OR ((segment_kind <> 'SPEECH'::text) AND (speaker_resolution = 'not_applicable'::text) AND (speaker_method IS NULL) AND (speaker_confidence IS NULL) AND (speaker_source_mandate IS NULL) AND (speaker_candidates IS NULL) AND (person_id IS NULL)))),
    CONSTRAINT parliament_stenogram_segments_speaker_resolution_check CHECK ((speaker_resolution = ANY (ARRAY['resolved'::text, 'non_member_capacity'::text, 'ambiguous'::text, 'unresolved'::text, 'not_applicable'::text]))),
    CONSTRAINT parliament_stenogram_segments_speech_only_check CHECK ((((segment_kind = 'SPEECH'::text) AND (speech_key IS NOT NULL)) OR ((segment_kind <> 'SPEECH'::text) AND (speech_key IS NULL) AND (mandate_key IS NULL) AND (speaker_ref IS NULL)))),
    CONSTRAINT parliament_stenogram_segments_text_chars_check CHECK ((text_chars = length(text))),
    CONSTRAINT parliament_stenogram_segments_text_check CHECK ((length(text) > 0))
);

CREATE TABLE parliament.stenogram_sessions (
    session_key text NOT NULL,
    chamber text NOT NULL,
    session_date date,
    session_date_source text DEFAULT 'none'::text NOT NULL,
    title text,
    source_system text NOT NULL,
    availability text NOT NULL,
    source_url text NOT NULL,
    source_url_kind text NOT NULL,
    source_ref jsonb DEFAULT '{}'::jsonb NOT NULL,
    sitting_key text,
    presiding_text text,
    start_time_text text,
    end_time_text text,
    segment_count integer DEFAULT 0 NOT NULL,
    speech_count integer DEFAULT 0 NOT NULL,
    speaker_count integer DEFAULT 0 NOT NULL,
    capture_digest text,
    canonical_digest text NOT NULL,
    attrs jsonb DEFAULT '{}'::jsonb NOT NULL,
    privacy_class text DEFAULT 'public'::text NOT NULL,
    source_updated_at timestamp with time zone,
    loaded_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    duplicate_group_key text,
    is_preferred_capture boolean,
    CONSTRAINT parliament_stenogram_sessions_availability_check CHECK ((availability = ANY (ARRAY['COMPLETE'::text, 'PARTIAL'::text, 'SOURCE_ONLY'::text]))),
    CONSTRAINT parliament_stenogram_sessions_availability_semantics_check CHECK ((((availability = 'SOURCE_ONLY'::text) AND (segment_count = 0)) OR ((availability = 'PARTIAL'::text) AND (segment_count > 0) AND (speech_count = 0)) OR ((availability = 'COMPLETE'::text) AND (speech_count > 0)))),
    CONSTRAINT parliament_stenogram_sessions_chamber_check CHECK ((chamber = ANY (ARRAY['camera_deputatilor'::text, 'senat'::text, 'comun'::text]))),
    CONSTRAINT parliament_stenogram_sessions_date_source_check CHECK ((session_date_source = ANY (ARRAY['stenogram_title'::text, 'session_date'::text, 'session_result_date'::text, 'none'::text]))),
    CONSTRAINT parliament_stenogram_sessions_duplicate_group_check CHECK (((is_preferred_capture IS NULL) OR (duplicate_group_key IS NOT NULL))),
    CONSTRAINT parliament_stenogram_sessions_privacy_check CHECK ((privacy_class = ANY (ARRAY['public'::text, 'restricted'::text]))),
    CONSTRAINT parliament_stenogram_sessions_segment_count_check CHECK ((segment_count >= 0)),
    CONSTRAINT parliament_stenogram_sessions_source_system_check CHECK ((source_system = ANY (ARRAY['cdep_stenogram'::text, 'senat_stenogram'::text]))),
    CONSTRAINT parliament_stenogram_sessions_source_url_check CHECK ((source_url ~~ 'https://%'::text)),
    CONSTRAINT parliament_stenogram_sessions_source_url_kind_check CHECK ((source_url_kind = ANY (ARRAY['exact'::text, 'lossy_root'::text, 'raw_response'::text]))),
    CONSTRAINT parliament_stenogram_sessions_speaker_count_check CHECK (((speaker_count >= 0) AND (speaker_count <= speech_count))),
    CONSTRAINT parliament_stenogram_sessions_speech_count_check CHECK (((speech_count >= 0) AND (speech_count <= segment_count)))
);

ALTER TABLE ONLY parliament.bill_initiative_kind
    ADD CONSTRAINT bill_initiative_kind_pkey PRIMARY KEY (bill_key);

ALTER TABLE ONLY parliament.bill_lifecycle_current
    ADD CONSTRAINT bill_lifecycle_current_pkey PRIMARY KEY (bill_key);

ALTER TABLE ONLY parliament.bills
    ADD CONSTRAINT bills_pkey PRIMARY KEY (bill_key);

ALTER TABLE ONLY parliament.committees
    ADD CONSTRAINT committees_pkey PRIMARY KEY (committee_key);

ALTER TABLE ONLY parliament.members
    ADD CONSTRAINT members_pkey PRIMARY KEY (mandate_key);

ALTER TABLE ONLY parliament.sitting_agenda_item_documents
    ADD CONSTRAINT sitting_agenda_item_documents_pkey PRIMARY KEY (agenda_item_document_key);

ALTER TABLE ONLY parliament.sitting_agenda_items
    ADD CONSTRAINT sitting_agenda_items_pkey PRIMARY KEY (agenda_item_key);

ALTER TABLE ONLY parliament.sitting_agenda_sittings
    ADD CONSTRAINT sitting_agenda_sittings_pkey PRIMARY KEY (agenda_key, sitting_key);

ALTER TABLE ONLY parliament.sitting_agendas
    ADD CONSTRAINT sitting_agendas_oid_key UNIQUE (oid);

ALTER TABLE ONLY parliament.sitting_agendas
    ADD CONSTRAINT sitting_agendas_pkey PRIMARY KEY (agenda_key);

ALTER TABLE ONLY parliament.sittings
    ADD CONSTRAINT sittings_pkey PRIMARY KEY (sitting_key);

ALTER TABLE ONLY parliament.stenogram_segments
    ADD CONSTRAINT stenogram_segments_pkey PRIMARY KEY (segment_key);

ALTER TABLE ONLY parliament.stenogram_sessions
    ADD CONSTRAINT stenogram_sessions_pkey PRIMARY KEY (session_key);

CREATE INDEX members_person_idx ON parliament.members USING btree (person_id);

CREATE INDEX parliament_bills_canonical_bill_key_idx ON parliament.bills USING btree (canonical_bill_key) WHERE (canonical_bill_key IS NOT NULL);

CREATE UNIQUE INDEX parliament_bills_dup_group_canonical_uq ON parliament.bills USING btree (dup_group_id) WHERE ((dup_group_id IS NOT NULL) AND is_canonical AND (dup_review IS NULL));

CREATE INDEX parliament_bills_dup_group_idx ON parliament.bills USING btree (dup_group_id) WHERE (dup_group_id IS NOT NULL);

CREATE UNIQUE INDEX parliament_committees_source_uq ON parliament.committees USING btree (chamber, native_id, COALESCE(legislature, ''::text), COALESCE(source_scope, ''::text));

CREATE UNIQUE INDEX parliament_members_mandate_person_uq ON parliament.members USING btree (mandate_key, person_id);

CREATE INDEX parliament_sitting_agenda_docs_bill_idx ON parliament.sitting_agenda_item_documents USING btree (bill_key);

CREATE INDEX parliament_sitting_agenda_docs_current_item_idx ON parliament.sitting_agenda_item_documents USING btree (agenda_item_key) WHERE is_current;

CREATE UNIQUE INDEX parliament_sitting_agenda_docs_item_url_idx ON parliament.sitting_agenda_item_documents USING btree (COALESCE(agenda_item_key, ''::text), document_url);

CREATE UNIQUE INDEX parliament_sitting_agenda_items_agenda_ozitm_idx ON parliament.sitting_agenda_items USING btree (agenda_key, ozitm) WHERE ((ozitm IS NOT NULL) AND COALESCE(((attrs ->> 'is_current'::text))::boolean, true));

CREATE INDEX parliament_sitting_agenda_items_agenda_row_idx ON parliament.sitting_agenda_items USING btree (agenda_key, row_index);

CREATE INDEX parliament_sitting_agenda_items_bill_idx ON parliament.sitting_agenda_items USING btree (bill_key);

CREATE UNIQUE INDEX parliament_sitting_agenda_items_col_agenda_ozitm_idx ON parliament.sitting_agenda_items USING btree (agenda_key, ozitm) WHERE ((ozitm IS NOT NULL) AND is_current);

CREATE UNIQUE INDEX parliament_sitting_agenda_items_current_agenda_row_idx ON parliament.sitting_agenda_items USING btree (agenda_key, row_index) WHERE COALESCE(((attrs ->> 'is_current'::text))::boolean, true);

CREATE UNIQUE INDEX parliament_sitting_agenda_items_current_col_agenda_row_idx ON parliament.sitting_agenda_items USING btree (agenda_key, row_index) WHERE is_current;

CREATE INDEX parliament_sitting_agenda_sittings_sitting_idx ON parliament.sitting_agenda_sittings USING btree (sitting_key);

CREATE INDEX parliament_sittings_date_idx ON parliament.sittings USING btree (sitting_date);

CREATE INDEX parliament_stenogram_segments_person_idx ON parliament.stenogram_segments USING btree (person_id) WHERE (person_id IS NOT NULL);

CREATE INDEX parliament_stenogram_segments_resolution_idx ON parliament.stenogram_segments USING btree (speaker_resolution) WHERE (segment_kind = 'SPEECH'::text);

CREATE UNIQUE INDEX parliament_stenogram_segments_session_position_idx ON parliament.stenogram_segments USING btree (session_key, "position");

CREATE UNIQUE INDEX parliament_stenogram_segments_speech_key_idx ON parliament.stenogram_segments USING btree (speech_key) WHERE (speech_key IS NOT NULL);

CREATE INDEX parliament_stenogram_sessions_date_idx ON parliament.stenogram_sessions USING btree (session_date DESC);

CREATE INDEX parliament_stenogram_sessions_duplicate_group_idx ON parliament.stenogram_sessions USING btree (duplicate_group_key) WHERE (duplicate_group_key IS NOT NULL);

CREATE UNIQUE INDEX parliament_stenogram_sessions_preferred_capture_uq ON parliament.stenogram_sessions USING btree (duplicate_group_key) WHERE ((duplicate_group_key IS NOT NULL) AND is_preferred_capture);

CREATE INDEX parliament_stenogram_sessions_sitting_idx ON parliament.stenogram_sessions USING btree (sitting_key) WHERE (sitting_key IS NOT NULL);

ALTER TABLE ONLY parliament.bill_initiative_kind
    ADD CONSTRAINT bill_initiative_kind_bill_key_fkey FOREIGN KEY (bill_key) REFERENCES parliament.bills(bill_key);

ALTER TABLE ONLY parliament.bill_lifecycle_current
    ADD CONSTRAINT bill_lifecycle_current_bill_key_fkey FOREIGN KEY (bill_key) REFERENCES parliament.bills(bill_key);

ALTER TABLE ONLY parliament.bills
    ADD CONSTRAINT bills_canonical_bill_key_fkey FOREIGN KEY (canonical_bill_key) REFERENCES parliament.bills(bill_key);

ALTER TABLE ONLY parliament.stenogram_segments
    ADD CONSTRAINT parliament_stenogram_segments_person_mandate_fk FOREIGN KEY (mandate_key, person_id) REFERENCES parliament.members(mandate_key, person_id) ON UPDATE CASCADE;

ALTER TABLE ONLY parliament.sitting_agenda_item_documents
    ADD CONSTRAINT sitting_agenda_item_documents_agenda_item_key_fkey FOREIGN KEY (agenda_item_key) REFERENCES parliament.sitting_agenda_items(agenda_item_key);

ALTER TABLE ONLY parliament.sitting_agenda_item_documents
    ADD CONSTRAINT sitting_agenda_item_documents_bill_key_fkey FOREIGN KEY (bill_key) REFERENCES parliament.bills(bill_key);

ALTER TABLE ONLY parliament.sitting_agenda_items
    ADD CONSTRAINT sitting_agenda_items_agenda_key_fkey FOREIGN KEY (agenda_key) REFERENCES parliament.sitting_agendas(agenda_key);

ALTER TABLE ONLY parliament.sitting_agenda_items
    ADD CONSTRAINT sitting_agenda_items_bill_key_fkey FOREIGN KEY (bill_key) REFERENCES parliament.bills(bill_key);

ALTER TABLE ONLY parliament.sitting_agenda_sittings
    ADD CONSTRAINT sitting_agenda_sittings_agenda_key_fkey FOREIGN KEY (agenda_key) REFERENCES parliament.sitting_agendas(agenda_key);

ALTER TABLE ONLY parliament.sitting_agenda_sittings
    ADD CONSTRAINT sitting_agenda_sittings_sitting_key_fkey FOREIGN KEY (sitting_key) REFERENCES parliament.sittings(sitting_key);

ALTER TABLE ONLY parliament.stenogram_segments
    ADD CONSTRAINT stenogram_segments_mandate_key_fkey FOREIGN KEY (mandate_key) REFERENCES parliament.members(mandate_key);

ALTER TABLE ONLY parliament.stenogram_segments
    ADD CONSTRAINT stenogram_segments_session_key_fkey FOREIGN KEY (session_key) REFERENCES parliament.stenogram_sessions(session_key) ON DELETE CASCADE;

ALTER TABLE ONLY parliament.stenogram_sessions
    ADD CONSTRAINT stenogram_sessions_sitting_key_fkey FOREIGN KEY (sitting_key) REFERENCES parliament.sittings(sitting_key);

-- Minimal test-only projections for speech searches, separate from the dump above.
CREATE TABLE parliament.speeches (
    speech_key text PRIMARY KEY,
    mandate_key text,
    speaker_name text,
    chamber text,
    spoken_at date,
    title text,
    summary text,
    source_url text,
    source_url_kind text,
    privacy_class text NOT NULL,
    quarantined boolean NOT NULL DEFAULT false,
    person_id bigint,
    is_canonical boolean NOT NULL DEFAULT true,
    stenogram_session_key text,
    stenogram_segment_key text
);

CREATE TABLE parliament.speech_texts (
    speech_key text PRIMARY KEY REFERENCES parliament.speeches,
    full_text text,
    privacy_class text NOT NULL
);

CREATE TABLE parliament.speech_redirects (
    legacy_speech_key text PRIMARY KEY,
    session_key text,
    privacy_class text NOT NULL
);
