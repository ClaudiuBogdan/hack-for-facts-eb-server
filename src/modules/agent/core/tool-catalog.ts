/**
 * Agent-only discovery metadata. These names grant no access. Each pack is
 * intersected with this agent's registered handlers before it can be offered.
 * The catalog parity eval checks ownership, actual names and the five-tool cap.
 */
export interface Dataset {
  readonly ro: string;
  readonly en: string;
  readonly terms: string;
  readonly packs: Readonly<Record<string, readonly string[]>>;
  readonly companions: readonly string[];
}
export const DATASETS = {
  identity: {
    ro: 'Entități și fluxuri',
    en: 'Entities and flows',
    terms:
      'entitate fluxuri intrări ieșiri instituție primărie localitate județ CUI surse instituții autoritate municipality identity local authority localities town hall funds money bani fonduri ambiguous inbound outbound municipiu municipiului municipiul consiliului consiliu județean council primariei cuiul primariilor municipal city authorities CUIs CIF',
    packs: {
      identity: ['search_entities', 'get_entity_snapshot', 'resolve_entity'],
    },
    companions: ['resolve_reference_filter', 'search_reference_public_entities'],
  },
  ngo: {
    ro: 'Registrul ONG',
    en: 'NGO registry',
    terms:
      'ong asociație fundație înregistrare registrul național fără CUI radiere charity nonprofit registration NGO registry RNONG ONG-uri asociații asociația asociației fundații fundația fundației observații associations observations charities nonprofits',
    packs: {
      // A name can require registry lookup and then statements by CUI in one expansion.
      ngo: [
        'get_ngo_registry_profile',
        'list_ngo_registry_records',
        'get_ngo_organization_profile',
        'get_ngo_registry_coverage',
        'get_ngo_registry_record',
      ],
      'ngo-fiscal': ['get_ngo_profile_overview'],
    },
    companions: [],
  },
  enterprises: {
    ro: 'Întreprinderi publice',
    en: 'Public enterprises',
    terms:
      'întreprindere de stat întreprinderi publice indicatori control autoritate tutelară state owned enterprise ownership indicators AMEPIP întreprinderilor întreprinderii arrears restanțe restanțele',
    packs: {
      enterprises: [
        'search_public_enterprises',
        'get_public_enterprise_profile',
        'list_public_enterprise_indicators',
      ],
    },
    companions: [],
  },
  elections: {
    ro: 'Rezultate electorale',
    en: 'Election results',
    terms:
      'alegeri turul al doilea prezidențiale voturi valabil exprimate procente mandate prezență presidential runoff votes turnout valid ballot share election electoral electorale alegerile scrutin circumscripții candidat candidați elections ballots parties contests',
    packs: {
      elections: [
        'list_election_events',
        'list_election_contests',
        'get_election_result',
        'get_election_event',
      ],
      'election-places': ['list_election_result_scopes', 'list_election_competitors'],
    },
    companions: [],
  },
  'pnrr-projects': {
    ro: 'Proiecte PNRR',
    en: 'Recovery projects',
    terms:
      'pnrr proiecte stadiu progres jaloane implementare livrare finanțare recovery projects progress milestones implementation MIPE',
    packs: {
      'pnrr-projects': [
        'get_pnrr_status',
        'list_pnrr_projects',
        'get_pnrr_project',
        'get_pnrr_project_facets',
        'get_pnrr_project_history',
      ],
      'pnrr-sources': [
        'get_pnrr_overview',
        'list_pnrr_source_records',
        'list_pnrr_counties',
        'get_pnrr_county',
        'list_pnrr_verification_signals',
      ],
    },
    companions: [],
  },
  'pnrr-money': {
    ro: 'Plăți și contractori PNRR',
    en: 'PNRR payments and contractors',
    terms:
      'plăți încasări pnrr beneficiar componentă măsură PNRR recovery disbursements cash payments beneficiary component plăților plățile plătit plătite plata componente plătiți beneficiarului payment paid payouts',
    packs: {
      'pnrr-money': [
        'aggregate_pnrr_payments',
        'resolve_pnrr_filters',
        'get_pnrr_entity',
        'rank_pnrr_contractors',
        'get_pnrr_firm_participation',
      ],
    },
    companions: ['get_pnrr_status'],
  },
  reference: {
    ro: 'Teritorii și coduri',
    en: 'Territories and codes',
    terms:
      'unitate administrativ teritorială teritoriu cod localitate județ UAT SIRUTA CAEN territory administrative unit code municipality county SIRUTĂ UAT-uri coduri clasificare nomenclator localități comune territories classifications',
    packs: {
      reference: [
        'get_reference_territory',
        'resolve_reference_filter',
        'search_reference_public_entities',
        'get_reference_public_entity',
        'list_reference_uats',
      ],
      classification: ['resolve_reference_classification'],
    },
    companions: [],
  },
  'town-hall': {
    ro: 'Transparența primăriilor',
    en: 'Municipal disclosure',
    terms:
      'transparență primării organigramă salarii posturi personal publicare primărie staffing salary publication city hall transparency headcount halls disclosures charts organigrame transparența transparenței salariile funcționari payroll salaries',
    packs: {
      'town-hall': [
        'resolve_primarii_filters',
        'get_primarii_entity_transparency',
        'list_primarii_entities',
        'aggregate_primarii_transparency',
      ],
    },
    companions: [],
  },
  ins: {
    ro: 'Serii statistice',
    en: 'Statistical series',
    terms:
      'INS TEMPO matrice statistici populație rezidentă domiciliu locuitori indicator serii statistice population residence domicile inhabitants statistics statistica datasets matrix populația locuitorilor insse populației indicatori demographic residents dataset statistical',
    packs: {
      ins: [
        'search_ins_datasets',
        'resolve_ins_territory',
        'get_ins_series',
        'get_ins_territory_snapshot',
        'compare_ins_population',
      ],
    },
    companions: [],
  },
  eurostat: {
    ro: 'Eurostat',
    en: 'Eurostat',
    // The source name only: a topic word shared with INS would lower the INS scores.
    terms: 'eurostat eurostatul eurostatului',
    packs: {
      eurostat: [
        'search_eurostat_datasets',
        'describe_eurostat_dataset',
        'list_eurostat_dimension_values',
        'get_eurostat_series',
        'compare_eurostat_series',
      ],
    },
    companions: [],
  },
  commitments: {
    ro: 'Angajamente bugetare',
    en: 'Commitments',
    terms:
      'angajamente credite plăți tabloul tablouri trezorerie sold sector commitments treasury balances intervals dashboard dashboards commitment angajament',
    packs: {
      commitments: ['get_budget_commitment_periods', 'get_budget_commitment_dashboard'],
    },
    companions: [],
  },
  execution: {
    ro: 'Execuție locală',
    en: 'Municipal spending',
    terms:
      'cheltuit cheltuieli buget primăria execuție bugetară proprie detaliată venituri subordonate ordonator spend spent expenses municipality expenditure execution spending annual budget detailed cheltuielile cheltuielilor cheltuiește cheltuiala execuția bugetului încasat ordonatorii municipii clasificații expenditures revenue revenues trend spender outlays bugetar funcțională',
    packs: {
      execution: [
        'resolve_budget_filter',
        'get_budget_entity_snapshot',
        'get_budget_timeseries',
        'rank_budget_entities',
        'aggregate_budget_by_classification',
      ],
      'budget-comparison': ['compare_budget_lines', 'benchmark_budget_expenses'],
    },
    companions: ['search_reference_public_entities'],
  },
  appropriations: {
    ro: 'Bugetul de stat aprobat',
    en: 'National appropriations',
    terms:
      'legea bugetului de stat aprobat venituri alocări mii lei anexa national approved state budget law revenue appropriations thousands',
    packs: {
      appropriations: [
        'get_budget_national_catalog',
        'get_budget_approved_totals',
        'get_budget_approved_series',
        'list_budget_approved_records',
      ],
    },
    companions: [],
  },
  'national-execution': {
    ro: 'Execuția bugetului general consolidat',
    en: 'National execution',
    terms:
      'buget general consolidat BGC execuție națională buletin deficit lunar cumulat national consolidated bulletin execution YTD',
    packs: {
      'national-execution': [
        'get_budget_execution_releases',
        'get_budget_national_execution_series',
        'list_budget_execution_observations',
      ],
    },
    companions: ['get_budget_national_catalog'],
  },
  analysis: {
    ro: 'Analiza achizițiilor',
    en: 'Procurement analysis',
    terms:
      'concentrați furnizorii ofertanți concentrat concentrated analiză achiziții concentrare furnizori piață CPV atribuit estimat procurement supplier concentration analytics top share ranking market achizițiilor achizițiile SEAP achizitii suppliers',
    packs: {
      analysis: [
        'aggregate_procurement',
        'resolve_procurement_filter',
        'aggregate_procurement_totals',
      ],
    },
    companions: [],
  },
  direct: {
    ro: 'Achiziții directe',
    en: 'Direct acquisitions',
    terms:
      'achiziții directe cumpărat direct cumpărări finalizate fără TVA valoare inclusă public purchases finalized acquisitions procurement excluding VAT counted achiziție cumpărătorului achizițiile achizițiilor cumpărările cumpărărilor finalizarea cumpărare achiziția directă purchase acquisition',
    packs: {
      direct: [
        'aggregate_procurement_da_totals',
        'list_procurement_da_purchases',
        'get_procurement_da_purchase',
        'search_procurement_direct_acquisitions',
      ],
    },
    companions: [],
  },
  awards: {
    ro: 'Contracte atribuite',
    en: 'Contract awards',
    terms:
      'contracte atribuite câștigători ofertant loturi licitații atribuire buyer awarded contracts winner lots contract awards atribuiri atribuirile câștigător câștigătorii contractelor winners tender',
    packs: {
      awards: [
        'list_procurement_contract_awards',
        'get_procurement_contract_award',
        'get_procurement_contract_award_summary',
        'get_procurement_contract_award_winner_summary',
        'list_procurement_contract_awards_by_winner',
      ],
      'legacy-contracts': ['search_procurement_contracts'],
    },
    companions: [],
  },
  companies: {
    ro: 'Registrul firmelor',
    en: 'Company registry',
    terms:
      'firmă societate companie registru statut sediu activitate CAEN ONRC înregistrare company registry status registered activity firmei firme companii societăți firm registration',
    packs: {
      companies: [
        'resolve_company_filter',
        'get_company_snapshot',
        'get_company_registry',
        'list_companies',
        'get_company_main_activity_history',
      ],
      'company-directory': ['company_county_profile', 'company_hub_stats'],
    },
    companions: [],
  },
  statements: {
    ro: 'Bilanțuri',
    en: 'Annual filings',
    terms:
      'cifră de afaceri profit net angajați firmă bilanț situații financiare depuse turnover revenue employees statement statements financial filings bilanțul cifra afacerilor bilanțuri salariați accounts profits profitabilitate',
    packs: {
      statements: ['get_company_financials'],
    },
    companions: [],
  },
  'company-analysis': {
    ro: 'Statistici despre firme',
    en: 'Company aggregates',
    terms:
      'agregate firme distribuția cifrei de afaceri pe județe bilanțuri raportate cohortă companies analytics by counties breakdown filers aggregated filings headcounts raportori efectivelor',
    packs: {
      'company-analysis': ['get_company_analysis_release', 'aggregate_companies'],
    },
    companions: [],
  },
  acts: {
    ro: 'Acte normative',
    en: 'Legislation',
    terms:
      'lege legea articol articolul act legislativ modificări text versiune legislație law article provision amendment legislation acte actului legii legile articolului normative normativele legislativă legislatie legi legal statute laws provisions',
    packs: {
      acts: [
        'get_legal_act',
        'search_legal_acts',
        'get_legal_node',
        'get_legal_act_links',
        'resolve_legal_filters',
      ],
      'legal-changes': [
        'get_legal_act_timeline',
        'count_legal_acts',
        'get_legal_recent_changes',
        'query_legal_analytics',
      ],
    },
    companions: ['get_parliament_law_lineage'],
  },
  gazette: {
    ro: 'Monitorul Oficial',
    en: 'Official Gazette',
    terms:
      'monitorul oficial publicare număr parte fascicul gazeta unde publicată Official Gazette publication issue part number published monitor monitorului apariții publicații gazette',
    packs: {
      gazette: [
        'find_act_publications',
        'resolve_mo_filter',
        'get_act_gazette_timeline',
        'browse_mo_issues',
        'count_mo_publications_by_issuer',
      ],
    },
    companions: ['get_legal_act'],
  },
  parliament: {
    ro: 'Parcurs parlamentar',
    en: 'Parliamentary lineage',
    terms:
      'parlament proiect lege inițiativă voturi finale adoptare deputat senat cameră traseu parliament bills lineage final votes adoption chamber deputy cdep rollcall division cohesion coeziune parlamentar parlamentare deputați parlamentului votul vot senatului parlamentarilor parliamentary bill legislative passage ballot',
    packs: {
      parliament: [
        'get_parliament_law_lineage',
        'resolve_parliament_filters',
        'get_parliament_member_activity',
      ],
      'parliament-votes': [
        'rank_parliament_vote_cohesion',
        'get_parliament_vote',
        'compare_parliament_groups',
      ],
    },
    companions: [],
  },
  transcripts: {
    ro: 'Stenograme parlamentare',
    en: 'Parliamentary transcripts',
    terms:
      'stenogramă ședință dezbatere discurs intervenție stenograme transcript sitting speech debate contribution chamber stenogramele stenogramei discursuri ședința intervenții cuvântări speeches transcripts sessions',
    packs: {
      transcripts: [
        'search_parliament_stenogram_sessions',
        'get_parliament_stenogram_session',
        'search_parliament_speeches',
        'get_parliament_speech_context',
      ],
    },
    companions: [],
  },
  cases: {
    ro: 'Dosare în instanță',
    en: 'Court cases',
    terms:
      'instanță tribunal dosare cauze număr litigii încărcare judecătorie court cases litigation caseload instanței instanțe dosarul dosar instanțelor portal just courts lawsuit docket',
    packs: {
      cases: [
        'resolve_judicial_filters',
        'get_court_caseload',
        'get_judicial_case',
        'list_judicial_cases',
        'get_case_lineage',
      ],
      courts: ['list_judicial_courts', 'get_judicial_court'],
      litigation: [
        'get_company_litigation',
        'list_company_litigation_cases',
        'get_case_legal_references',
        'list_cases_citing_act',
      ],
    },
    companions: [],
  },
  decisions: {
    ro: 'Hotărâri judecătorești',
    en: 'Judicial decisions',
    terms:
      'decizii hotărâri judecătorești soluții publice emitent ECLI judgments judicial decisions issuing body rulings decizie hotărâre hotărârile rejust courts ruling judgement decision',
    packs: {
      decisions: [
        'resolve_judicial_decision_filters',
        'list_judicial_decisions',
        'get_judicial_decision',
        'get_judicial_decision_by_source',
      ],
      'decision-topics': ['list_judicial_issuing_bodies', 'list_judicial_decision_subject_links'],
    },
    companions: [],
  },
} as const satisfies Record<string, Dataset>;

export type DatasetId = keyof typeof DATASETS;
export const DATASET_IDS = Object.keys(DATASETS) as DatasetId[];
