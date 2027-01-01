-- The parliament tables beside the lists' own DDL, with the columns that are read here.
create table parliament.votes (
  vote_key text primary key, chamber text not null, vote_date date, title text,
  pentru int, impotriva int, abtinere int, nu_a_votat int, present int, outcome text,
  division_number int, bill_key text, law_reference text, source_url text,
  resolution_status text, resolution_method text, resolved_display_bill_key text,
  privacy_class text not null default 'public', attrs jsonb not null default '{}');
create table parliament.bill_act_links (
  bill_key text not null, target_act_id bigint, resolution_status text not null,
  relationship_kind text, target_act_type text, target_act_number text, target_act_year int,
  target_mo_act_key text, target_issuer_slug text, confidence_label text, primary_method text);
create table parliament.bill_step_links (
  bill_key text not null, link_kind text not null, target_key text,
  resolution_status text not null, step_position int, source_href text, source_text text,
  match_method text);
create table parliament.bill_events (
  bill_key text not null, position int not null, event_date date, event_date_text text,
  description text, chamber_code text, committee text, vote_idv text, docs jsonb,
  primary key (bill_key, position));
create table parliament.bill_procedure_steps (
  bill_key text not null, position int not null, row_kind text, parent_position int,
  step_kind text, actor_kind text, primary key (bill_key, position));
create table parliament.bill_documents (
  bill_key text not null, url text not null, label text, kind text, position int,
  primary key (bill_key, url));
create table parliament.control_items (
  item_key text primary key, mandate_key text, control_type text, title text, recipient text,
  item_date date, source_url text, privacy_class text not null default 'public');
create table parliament.committee_documents (
  committee_document_key text primary key, committee_key text, doc_type text, doc_date date,
  title text, document_url text, source_url text not null default 'https://example.invalid/d',
  privacy_class text not null default 'public');
create table parliament.committee_bill_links (
  committee_document_key text not null, bill_key text, resolution_status text not null,
  privacy_class text not null default 'public');
create table parliament.bill_vote_links (
  vote_key text not null, bill_key text, role text not null, resolution_status text not null,
  confidence_label text);
create table parliament.vote_observations (
  observation_key text primary key, vote_key text not null, source_row_index int not null default 0,
  member_name text, group_name text, match_method text, privacy_class text not null default 'public');
create table parliament.vote_positions (
  position_key text primary key, vote_key text not null, representative_observation_key text not null,
  mandate_key text, effective_choice text, position_status text not null default 'confirmed',
  observation_count int not null default 1, observed_choices jsonb not null default '[]',
  group_name_variant_count int not null default 1, is_current boolean not null default true,
  privacy_class text not null default 'public');
create table parliament.member_initiatives (
  initiative_key text primary key, mandate_key text not null, bill_key text, title text, status text,
  promulgated_law_number text, promulgated_law_year int, registration_date_text text,
  privacy_class text not null default 'public');
create table parliament.persons (
  person_id bigint primary key, canonical_name text not null, normalized_name text not null,
  birth_date date, confidence text not null default 'high', source_url text,
  privacy_class text not null default 'public');
create table parliament.group_membership_intervals (
  mandate_key text not null, group_id text not null, valid_from date not null, valid_to date,
  source text not null default 'invented', vote_count int);
create table parliament.committee_memberships (
  membership_key text primary key, membership_source text not null, committee_key text,
  mandate_key text, senate_parlamentar_id text, role text, joined_date date, left_date date,
  is_bureau boolean, source_url text not null default 'https://example.invalid/m');
create table parliament.parliamentary_groups (
  group_id text primary key, chamber text not null, name text not null);
create table parliament.member_declarations (
  declaration_id bigint primary key, mandate_key text not null, declaration_type text not null,
  declaration_date date, label text, file_url text not null default 'https://example.invalid/f',
  privacy_class text not null default 'public');
create table parliament.bill_sitting_links (
  bill_key text not null, sitting_key text not null, agenda_item_key text not null,
  agenda_key text not null, relationship_kind text not null, resolution_status text not null,
  privacy_class text not null default 'public');
