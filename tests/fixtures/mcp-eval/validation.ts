import metadata from './metadata.json' with { type: 'json' };

import type { Question } from './questions.js';

// The editing control has no expected data tool. Its absence of calls is
// evaluated on the host. A selector alone cannot show whether a call is made.
const metadataPlans: Record<string, Pick<Question, 'dataset' | 'plan'>> = {
  domains: { dataset: 'acts', plan: ['count_legal_acts'] },
  article: { dataset: 'acts', plan: ['get_legal_node'] },
  missing: { dataset: 'town-hall', plan: ['list_primarii_entities'] },
  coverage: { dataset: 'town-hall', plan: ['aggregate_primarii_transparency'] },
};

function addPlans(rows: typeof metadata.questions): readonly Question[] {
  return rows
    .filter((q) => q.id !== 'edit')
    .map((q) => {
      const plan = metadataPlans[q.id];
      if (plan === undefined) throw new Error('Missing metadata plan');
      return { ...q, ...plan };
    });
}

export const metadataQuestions = addPlans(metadata.questions);
export const metadataConfirmation = addPlans(metadata.confirmation);
export const previousLabels = new Map(Object.entries(metadata.before));

/** Additional scenarios written after the first tuning pass. Keep failure cases in the denominator. */
export const validation: readonly Question[] = [
  {
    id: 'county-pair',
    dataset: 'identity',
    plan: ['search_reference_public_entities'],
    ro: 'Nu vreau sa confund primaria cu consiliul judetean. Ce CUI are fiecare la Valea Luncii?',
    en: 'Separate the local authority and the county council for Valea Luncii. What are their tax IDs?',
  },
  {
    id: 'own-cost',
    dataset: 'execution',
    plan: ['get_budget_entity_snapshot'],
    ro: 'Pentru instituția 7001 vreau cheltuielile din execuția proprie pe 2022, fără cele ale subordonatelor.',
    en: 'For institution 7001 show 2022 spending in its own accounts, excluding those of subordinate units.',
  },
  {
    id: 'release-cash',
    dataset: 'pnrr-money',
    plan: ['get_pnrr_status', 'aggregate_pnrr_payments'],
    ro: 'Inainte de a aduna platile PNRR din 2021 verifică dacă sursa poate fi folosită.',
    en: 'Is the PNRR cash feed usable for a 2021 payments total? Check it first.',
  },
  {
    id: 'purchases',
    dataset: 'direct',
    plan: ['aggregate_procurement_da_totals'],
    ro: 'Cumpărări directe ale UAT încheiate în iunie. Care e totalul net de TVA?',
    en: 'Give the total before VAT of municipal direct acquisitions closed in June.',
  },
  {
    id: 'filings',
    dataset: 'statements',
    plan: ['get_company_financials'],
    ro: 'Din bilantul depus pe 2023 al firmei 7002, câți angajați și ce profit net apar?',
    en: 'From the 2023 financial statement of firm 7002, what are net profit and employees?',
  },
  {
    id: 'official-issue',
    dataset: 'gazette',
    plan: ['find_act_publications'],
    ro: 'Pentru legea 77/2019 vreau numărul Monitorului Oficial.',
    en: 'Which issue of the Official Gazette contains law 77/2019?',
  },
  {
    id: 'law-and-vote',
    dataset: 'acts',
    plan: ['get_legal_act', 'get_parliament_law_lineage'],
    ro: 'Legea 9/2020. Găsește actul și votul de adoptare în Parlament.',
    en: 'Locate statute 9/2020 and the parliamentary vote for its passage.',
  },
  {
    id: 'place-name',
    dataset: 'ins',
    plan: ['search_ins_datasets', 'get_ins_series'],
    ro: 'Caut o serie TEMPO despre populația rezidentă la începutul anului.',
    en: 'Find a TEMPO series on the resident population at the start of the year.',
  },
  {
    id: 'case-flow',
    dataset: 'cases',
    plan: ['get_court_caseload'],
    ro: 'Cum măsor volumul de dosare nou intrate la o judecătorie?',
    en: 'Show the incoming caseload of a district court.',
  },
  {
    id: 'grants',
    dataset: 'ngo',
    plan: ['get_ngo_registry_profile'],
    ro: 'Cu același număr în RNONG am două fundații. Ce profiluri găsești?',
    en: 'Two charities use a single NGO registry number. Which profiles match?',
  },
  {
    id: 'national',
    dataset: 'national-execution',
    plan: ['get_budget_national_execution_series'],
    ro: 'Seria de deficit lunar pentru bugetul general consolidat, vă rog.',
    en: 'Plot the monthly deficit from consolidated budget execution.',
  },
  {
    id: 'municipal',
    dataset: 'town-hall',
    plan: ['get_primarii_entity_transparency'],
    ro: 'Primaria a facut publice salariile si organigrama?',
    en: 'Does the city hall publish salaries and staffing information?',
  },
];
