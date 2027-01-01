import type { DatasetId } from '@/modules/agent/core/tool-catalog.js';

/** Independent availability expectations. The dataset is the primary one for a scoped run.
 * Dependencies describe the worked example, not mandatory calls or answers. */
export const promptPlans = [
  { name: 'choose-locality', dataset: 'identity', needs: ['search_entities'] },
  {
    name: 'compare-spending',
    dataset: 'execution',
    needs: [
      'search_reference_public_entities',
      'get_budget_entity_snapshot',
      'get_budget_timeseries',
    ],
  },
  {
    name: 'compare-bulletin-selections',
    dataset: 'national-execution',
    needs: ['get_budget_execution_releases', 'list_budget_execution_observations'],
  },
  {
    name: 'trace-purchase',
    dataset: 'direct',
    needs: [
      'aggregate_procurement_da_totals',
      'list_procurement_da_purchases',
      'get_procurement_da_purchase',
    ],
  },
  {
    name: 'check-runoff',
    dataset: 'elections',
    needs: ['list_election_events', 'list_election_contests', 'get_election_result'],
  },
  {
    name: 'company-year',
    dataset: 'statements',
    needs: ['resolve_company_filter', 'get_company_financials'],
  },
  {
    name: 'ins-population',
    dataset: 'ins',
    needs: ['search_ins_datasets', 'resolve_ins_territory', 'get_ins_series'],
  },
  {
    name: 'law-evidence',
    dataset: 'acts',
    needs: [
      'get_legal_act',
      'search_legal_acts',
      'get_legal_node',
      'get_legal_act_links',
      'find_act_publications',
      'get_parliament_law_lineage',
    ],
  },
] satisfies { name: string; dataset: DatasetId; needs: string[] }[];
