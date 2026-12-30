/**
 * Budget module MCP App widget resources (SEP-1865) — generated bundles from
 * `widgets/src/budget-*` (rebuild: `pnpm widgets:build`). Contributed to the
 * kernel MCP server via `makeBudgetModule().mcpResources`.
 */

import { widgetMetadata, type KernelMcpResource } from '@/modules/shared/index.js';

import { budgetBreakdownWidgetHtml, budgetBreakdownWidgetUri } from './budget-breakdown.gen.js';
import { budgetComparisonWidgetHtml, budgetComparisonWidgetUri } from './budget-comparison.gen.js';
import { budgetRankingWidgetHtml, budgetRankingWidgetUri } from './budget-ranking.gen.js';
import { budgetTimeseriesWidgetHtml, budgetTimeseriesWidgetUri } from './budget-timeseries.gen.js';

export const BUDGET_RANKING_WIDGET_URI = budgetRankingWidgetUri;
export const BUDGET_TIMESERIES_WIDGET_URI = budgetTimeseriesWidgetUri;
export const BUDGET_COMPARISON_WIDGET_URI = budgetComparisonWidgetUri;
export const BUDGET_BREAKDOWN_WIDGET_URI = budgetBreakdownWidgetUri;

export const makeBudgetMcpResources = (
  clientBaseUrl = 'https://transparenta.eu'
): readonly KernelMcpResource[] => [
  {
    name: 'budget-ranking-widget',
    uri: BUDGET_RANKING_WIDGET_URI,
    previousUris: [
      'ui://transparenta/budget-ranking.33b248baa9e6.html',
      'ui://transparenta/budget-ranking.a7e9d5e91923.html',
      'ui://transparenta/budget-ranking.2f622c695905.html',
      'ui://transparenta/budget-ranking.36223f112e30.html',
    ],
    title: 'Clasament bugetar — Transparenta.eu',
    description: 'Top-N table for the rank_budget_entities tool.',
    meta: widgetMetadata(
      'Shows ranked entities, their amounts and the selected units.',
      clientBaseUrl
    ),
    text: budgetRankingWidgetHtml,
  },
  {
    name: 'budget-timeseries-widget',
    uri: BUDGET_TIMESERIES_WIDGET_URI,
    previousUris: [
      'ui://transparenta/budget-timeseries.8656194e51a4.html',
      'ui://transparenta/budget-timeseries.4ba45cd1d206.html',
      'ui://transparenta/budget-timeseries.47d0f23a85bb.html',
    ],
    title: 'Evoluție bugetară — Transparenta.eu',
    description: 'Line chart for the get_budget_timeseries tool.',
    meta: widgetMetadata(
      'Plots budget amounts by period and provides the same values in a table.',
      clientBaseUrl
    ),
    text: budgetTimeseriesWidgetHtml,
  },
  {
    name: 'budget-breakdown-widget',
    uri: BUDGET_BREAKDOWN_WIDGET_URI,
    previousUris: [
      'ui://transparenta/budget-breakdown.0eeecdb04b0f.html',
      'ui://transparenta/budget-breakdown.f675b435669f.html',
      'ui://transparenta/budget-breakdown.5e97181ff011.html',
      'ui://transparenta/budget-breakdown.e189160f0140.html',
      'ui://transparenta/budget-breakdown.1121219b45d7.html',
      'ui://transparenta/budget-breakdown.3ec08503ed43.html',
    ],
    title: 'Structură pe clasificații — Transparenta.eu',
    description: 'Breakdown of reported values by classification.',
    meta: widgetMetadata(
      'Shows the returned classification buckets and their amounts.',
      clientBaseUrl
    ),
    text: budgetBreakdownWidgetHtml,
  },
  {
    name: 'budget-comparison-widget',
    uri: BUDGET_COMPARISON_WIDGET_URI,
    title: 'Variații bugetare — Transparenta.eu',
    description: 'Comparison of execution amounts and changes by classification code.',
    meta: widgetMetadata(
      'Compares aligned codes, keeping one-sided and incompatible groups separate.',
      clientBaseUrl
    ),
    text: budgetComparisonWidgetHtml,
  },
];
