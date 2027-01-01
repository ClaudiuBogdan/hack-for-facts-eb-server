import { DATASETS, DATASET_IDS, type Dataset, type DatasetId } from './tool-catalog.js';

export const PACK_SIZE = 5;

export interface Selection {
  readonly initial: readonly string[];
  /** A request can open exactly one of these sets on a later step. */
  readonly expansions: ReadonlyMap<string, readonly string[]>;
}

const ignored = new Set(
  'the for and have has are over which what was who how can show our this all these where in din pentru sau unei unui cum cat care este fost ale sunt mai anul dupa fara despre cel'.split(
    ' '
  )
);
const words = (value: string, adaptiveQuery = false): Set<string> => {
  const normalized = value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  // Ignore only a directly excluded mention. A separate payment request still counts.
  const text = adaptiveQuery
    ? normalized.replace(
        /\b(?:(?:not|excluding)\s+payments?|(?:nu|fara)\s+plat(?:a|i(?:le)?))\b/gu,
        ' '
      )
    : normalized;
  return new Set((text.match(/[a-z]{3,}/g) ?? []).filter((term) => !ignored.has(term)));
};

const core = [
  'search_entities',
  'search_reference_public_entities',
  'get_entity_snapshot',
  'resolve_budget_filter',
  'get_budget_entity_snapshot',
];

// Resolve the requested operation inside its domain. Never rank with the answer key,
// user identifiers, retrieved documents, arguments or untrusted tool output.
const cues: Readonly<Record<string, string>> = {
  search_entities:
    'ambiguous disambiguate candidates names which locality town hall primarie primarii municipiu localitati',
  get_entity_snapshot: 'inbound outbound money funds bani fonduri fluxuri intrari iesiri',
  resolve_entity: 'exact lookup CIF fiscal',
  resolve_reference_filter:
    'council authorities municipality identity consiliului consiliu judetean municipiului autoritatea',
  search_reference_public_entities: 'authority council municipiu municipiului institutie',
  get_reference_territory: 'siruta administrative teritoriu administrativ comuna',
  list_reference_uats: 'list comune toate localities localitati',
  resolve_reference_classification: 'caen classification clasificare',
  resolve_budget_filter: 'municipiu municipiul primariei town detailed detaliata',
  get_budget_entity_snapshot: 'spent spending cheltuit snapshot expenditure detaliata venituri',
  get_budget_timeseries:
    'trend trends annual yearly creditors comparison over time series monthly quarterly quarter trimestru trimestrial lunar lunare evoluat ordonatori ordonatorii anual anuale evolutia compara',
  compare_budget_lines:
    'differences difference changes change growth fall increase increases decrease decreases crestere cresterea scadere scaderea diferenta diferente diferentele cresteri cresterile scaderi scaderile crescut scazut',
  aggregate_budget_by_classification:
    'defalca functionale clasificatii breakdown functional classifications capitole economic economice grupe categorii categories groups transfer transferuri transferurile transfers',
  rank_budget_entities: 'rank ranking top clasament primele primelor',
  benchmark_budget_expenses: 'median mediana ties locul pozitia benchmark peers position',
  get_ngo_registry_coverage: 'coverage completeness import complet importate observatii',
  get_ngo_registry_record: 'observation record historical observatie inregistrarea istorica',
  get_ngo_registry_profile:
    'ambiguous profiles registry number profiluri numar numarul inregistrare',
  get_ngo_profile_overview: 'fiscal ANAF inactivity inactivitate',
  get_ngo_organization_profile:
    'admission admis eligibil income revenue venituri veniturile financial statements bilant bilanturi',
  list_public_enterprise_indicators:
    'indicatori indicators arrears restante restantele plati payments',
  get_public_enterprise_profile: 'ownership control authority autoritate',
  search_public_enterprises: 'enterprises intreprinderi intreprinderilor',
  get_election_result: 'turnout valid votes procent voturi prezenta mandate',
  list_election_result_scopes: 'diaspora places scopes',
  list_election_competitors: 'candidates parties candidati competitori',
  get_pnrr_status: 'availability status release versiune versiunea sursei starea',
  aggregate_pnrr_payments:
    'payments payment cash disbursements componente platite platile plati platilor plata',
  rank_pnrr_contractors:
    'contractors contractor participation participations contractori contractorilor contractanți contractanților participări participările participanți participant participants contractorii contractant contractantul contractat contractata contracted subcontractor subcontractors subcontractori subcontractorii subcontractant subcontractanți',
  get_pnrr_project_history: 'history istoric istoricul progress progres observations observate',
  get_pnrr_project_facets: 'facets counts repartitie distributie',
  list_pnrr_verification_signals: 'signals quality semnale calitate',
  get_pnrr_county: 'county judet judetul',
  get_primarii_entity_transparency: 'published organigrama publicat dovezi evidence',
  aggregate_primarii_transparency: 'comparison aggregate rata proportie coverage',
  get_ins_series:
    'residence resident population inhabitants populatia locuitori domiciliu domicile series seria',
  compare_ins_population:
    'schimbare schimbat variația creștere scădere scăzut hartă județe localități change changed growth decline counties map localities',
  get_ins_territory_snapshot: 'summary profil snapshot latest implicit implicite defaults',
  get_budget_approved_series: 'evolution trend evolutie series approvals aprobari',
  list_budget_approved_records: 'rows records randuri pozitii',
  get_budget_national_execution_series: 'cumulat deficit lunar monthly',
  get_company_analysis_release:
    'edition release available coverage editie disponibilitate disponibila acoperire',
  aggregate_companies:
    'turnover filers firms county counties headcounts angajati afaceri judet judete judetele',
  aggregate_procurement:
    'supplier suppliers furnizor furnizori furnizorii ranking ranked lider lideri condus led clasament',
  aggregate_procurement_totals:
    'totals totaluri cumparatorii cumparatori buyers ceilings plafoane modifications modificari',
  aggregate_procurement_da_totals:
    'amount counted total totals VAT basis purchases value inclus totalul tva valoare calcul',
  get_procurement_da_purchase:
    'record detail details code purchase achizitie detalii detaliile codul',
  list_procurement_da_purchases: 'listing items list lista achizitie exemplu example',
  get_procurement_contract_award_summary: 'buyer total count cate cumparatorul',
  get_procurement_contract_award_winner_summary: 'supplier winner furnizor castigator',
  list_procurement_contract_awards_by_winner: 'won lista castigate',
  get_company_registry: 'publication withdrawn registru retrasa',
  get_company_main_activity_history: 'history main activity istoric principala',
  company_county_profile: 'county judet judete',
  get_legal_act: 'act statute law id lege legea legii actului',
  get_legal_act_links: 'amendment amend cites modificat legaturi',
  get_legal_node: 'article text articol articolul art textul',
  get_legal_act_timeline: 'timeline cronologie',
  get_legal_recent_changes: 'recent changes modificari recente',
  count_legal_acts: 'count counts cate grouped grupate subject subjects domain domains domenii',
  query_legal_analytics: 'analytics analiza',
  get_parliament_law_lineage:
    'vote votes adoption tally voturi votului votul adoptare amendment amendament',
  get_parliament_member_activity: 'activity member activitate deputat',
  get_parliament_vote:
    'division rollcall cdep nominal grup grupul grupuri grupurilor group groups amendment amendament',
  rank_parliament_vote_cohesion: 'cohesion coeziune',
  compare_parliament_groups:
    'together opposite alignment agreed disagreed impreuna opus diferit votat',
  get_parliament_speech_context: 'context intervention interventie',
  search_parliament_speeches: 'speech speeches discurs discursuri',
  get_court_caseload: 'caseload count opened categorii deschise volum cate',
  get_case_lineage: 'history lineage traseu',
  get_case_legal_references: 'citations referinte',
  list_cases_citing_act: 'citing invoca',
  get_company_litigation: 'company firma litigii',
  get_judicial_court: 'children subordonate',
  get_judicial_decision_by_source: 'source sursa',
  list_judicial_decision_subject_links: 'topics subjects subiecte',
  list_judicial_issuing_bodies: 'issuers emitenti',
};

const toolWords = new Map(Object.entries(cues).map(([name, value]) => [name, words(value)]));
const hasAny = (query: Set<string>, terms: string) => terms.split(' ').some((t) => query.has(t));

/** Immutable per configured registry. Only names are indexed. */
export function buildToolIndex(names: readonly string[]) {
  const available = new Set(names);
  const packs = new Map<string, string[]>();
  const entries = DATASET_IDS.flatMap((id) => {
    const dataset: Dataset = DATASETS[id];
    const owned = Object.values(dataset.packs)
      .flat()
      .filter((name) => available.has(name));
    if (owned.length === 0) return [];
    for (const [pack, members] of Object.entries(dataset.packs)) {
      const permitted = members.filter((name) => available.has(name));
      if (permitted.length > 0) packs.set(pack, permitted);
    }
    const terms = words([dataset.en, dataset.ro, dataset.terms].join(' '));
    const companions = dataset.companions.filter((name) => available.has(name));
    return [{ id, terms, owned, companions }];
  });
  const weights = new Map<string, number>();
  for (const { terms } of entries)
    for (const term of terms) weights.set(term, (weights.get(term) ?? 0) + 1);
  const datasets = entries.map(({ id }) => ({ id, en: DATASETS[id].en, ro: DATASETS[id].ro }));
  const select = (
    text: string,
    explicit?: DatasetId,
    previous: readonly string[] = []
  ): Selection => {
    const query = words(text, explicit === undefined);
    const vote = hasAny(
      query,
      'vote votes voting tally parliamentary parlamentar voturi votul votului parlamentului'
    );
    const law = hasAny(query, 'law statute act lege legii legea articol art article legislation');
    const ranked = entries
      .filter((d) => explicit === undefined || d.id === explicit)
      .map((d) => {
        let score = 0;
        for (const term of d.terms)
          if (query.has(term)) score += Math.max(1, 6 - (weights.get(term) ?? 0));
        // Explicit source references should survive competing words such as county or payments.
        if (
          (d.id === 'ngo' && hasAny(query, 'ong ngo rnong asociatia fundatia')) ||
          (d.id === 'enterprises' &&
            hasAny(
              query,
              'amepip enterprise enterprises intreprindere intreprinderi intreprinderilor intreprinderii'
            )) ||
          (d.id === 'ins' && hasAny(query, 'ins insse tempo'))
        )
          score += 10;
        if (vote && law && (d.id === 'acts' || d.id === 'parliament')) score += 15;
        if (
          d.id === 'identity' &&
          hasAny(query, 'localities council consiliului consiliu judetean')
        )
          score += 8;
        if (
          d.id === 'execution' &&
          hasAny(
            query,
            'cheltuielile cheltuielilor cheltuieli cheltuit spend spent expenditure spending expenses'
          )
        )
          score += 10;
        return { ...d, score };
      })
      .filter((d) => explicit !== undefined || d.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);
    const candidates = new Set<string>();
    const allowed =
      explicit === undefined
        ? available
        : new Set(ranked.flatMap((d) => [...d.owned, ...d.companions]));
    const add = (name: string) => {
      if (allowed.has(name)) candidates.add(name);
    };
    const relevance = (name: string) => {
      let hits = 0;
      for (const term of toolWords.get(name) ?? []) if (query.has(term)) hits++;
      return hits;
    };
    const byIntent = ranked.map((d) =>
      [...d.owned, ...d.companions].sort((a, b) => relevance(b) - relevance(a))
    );
    // Keep an entry point for each distinct intent. Fill the rest from the
    // strongest matches and their prerequisites before using the fallback.
    for (const names of byIntent) if (names[0] !== undefined) add(names[0]);
    if (explicit === undefined) {
      // A division key names one vote. A supplier or county breakdown needs an
      // aggregate, even when individual acquisitions or statements rank higher.
      if (/\b(?:senat|cdep):[a-z0-9]/iu.test(text)) add('get_parliament_vote');
      if (ranked.some((d) => d.id === 'direct') && relevance('aggregate_procurement') > 0)
        add('aggregate_procurement');
      if (ranked.some((d) => d.id === 'statements') && relevance('aggregate_companies') >= 2)
        add('aggregate_companies');
    }
    if (explicit === undefined && (ranked[0]?.score ?? 0) < 6) previous.slice(0, 2).forEach(add);
    if (
      ranked.some((d) => d.id === 'identity') &&
      hasAny(query, 'council consiliului consiliu judetean municipality municipiului')
    ) {
      // A council election also needs ballot and contest discovery before local results.
      if (!ranked.some((d) => d.id === 'elections')) add('resolve_reference_filter');
      add('search_reference_public_entities');
    }
    const company = hasAny(
      query,
      'firma firmei firme companie compania companiei companii societate societatea societatii societati srl company companies firm business'
    );
    // A fiscal observation and its effective date may live in different NGO groups.
    // Keep an ambiguous organisation lookup open without displacing a named company.
    if (
      !company &&
      (ranked.some((d) => d.id === 'ngo') ||
        hasAny(
          query,
          'organization organisation organizations organisations organizatie organizatii organizatiile'
        )) &&
      hasAny(query, 'fiscal fiscala fiscale fiscali fiscally tax anaf') &&
      hasAny(
        query,
        'inactive inactivity inactiv inactiva inactivi inactivitate inactivitatea inactivitatii'
      )
    )
      add('get_ngo_organization_profile');
    const companyPayments = company && relevance('aggregate_pnrr_payments') > 0;
    // Company and procurement terms can crowd out a named PNRR source.
    if (
      explicit === 'pnrr-money' ||
      (explicit === undefined && hasAny(query, 'pnrr redresare recovery'))
    ) {
      const profile = hasAny(
        query,
        'profile profiles snapshot profil profilul profilului fisa fisei'
      );
      const direct = hasAny(query, 'direct directa directe directly');
      if (direct && hasAny(query, 'seap sicap')) {
        if (explicit === undefined) add('aggregate_procurement_da_totals');
        if (relevance('aggregate_pnrr_payments') > 0) add('aggregate_pnrr_payments');
      }
      const purchases =
        hasAny(
          query,
          'achizitii achizitiile achizitia cumpara cumparat buy buying acquisitions acquisition purchases purchase procurement procurements furnizor furnizori furnizorul furnizorii supplier suppliers'
        ) &&
        !direct &&
        !hasAny(query, 'seap sicap');
      const participant =
        relevance('rank_pnrr_contractors') > 0 ||
        (hasAny(query, 'tert party') && hasAny(query, 'sustinator support')) ||
        (hasAny(query, 'association asociere') && hasAny(query, 'leader lider'));
      if (purchases || participant) {
        if (
          profile ||
          hasAny(query, 'buy buyer buying beneficiary cumpara cumparat beneficiar beneficiarul')
        )
          add('get_pnrr_entity');
        add('rank_pnrr_contractors');
        add('get_pnrr_firm_participation');
        add('resolve_pnrr_filters');
      }
      const compareProfile = companyPayments && profile;
      if (compareProfile) add('aggregate_pnrr_payments');
      if (
        explicit === undefined &&
        company &&
        (compareProfile || relevance('get_entity_snapshot') > 0)
      ) {
        add('get_company_snapshot');
        add('resolve_company_filter');
      }
    }
    for (const dataset of ranked) {
      switch (dataset.id) {
        case 'town-hall':
          // A municipality name alone can also mean the identity registry.
          // Keep the list and the coverage calculation together for disclosures.
          if (
            hasAny(
              query,
              'salarii salariile organigrama transparenta salaries salary payroll staffing transparency disclosures'
            )
          ) {
            add('list_primarii_entities');
            add('aggregate_primarii_transparency');
          }
          break;
        case 'commitments':
          add('get_budget_commitment_dashboard');
          break;
        case 'national-execution':
          add('get_budget_national_catalog');
          break;
        case 'transcripts':
          add('search_parliament_stenogram_sessions');
          add('get_parliament_stenogram_session');
          break;
        case 'execution':
          if (
            hasAny(
              query,
              'municipality municipal city municipiului municipiul town authority autoritatea creditors ordonatori'
            )
          )
            add('search_reference_public_entities');
          add('resolve_budget_filter');
          break;
        case 'pnrr-money':
          add('get_pnrr_status');
          // Beneficiary payments require a CUI, including when a user supplies only a name.
          if (companyPayments) add('resolve_company_filter');
          break;
        case 'elections':
          add('list_election_events');
          add('list_election_contests');
          break;
        case 'ins':
          add('search_ins_datasets');
          add('resolve_ins_territory');
          break;
        case 'acts':
          add('get_legal_act');
          add('search_legal_acts');
          break;
        case 'direct':
          add('aggregate_procurement_da_totals');
          break;
        default:
          break;
      }
    }
    byIntent
      .flat()
      .sort((a, b) => relevance(b) - relevance(a))
      .forEach(add);
    if (explicit === undefined) core.forEach(add);
    const initial = Array.from(candidates).slice(0, PACK_SIZE);
    const expansions = new Map<string, string[]>();
    for (const [id, members] of packs) {
      const remaining = members.filter((n) => allowed.has(n) && !initial.includes(n));
      if (remaining.length > 0) expansions.set(id, remaining);
    }
    return { initial, expansions };
  };
  return { datasets, select };
}
export type ToolIndex = ReturnType<typeof buildToolIndex>;
