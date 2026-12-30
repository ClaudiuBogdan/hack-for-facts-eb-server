import { z } from 'zod';

import { mcpToolError, invalidInput, type KernelMcpTool } from '@/modules/shared/index.js';

import {
  commitmentDashboard,
  type CommitmentDashboardRepo,
} from '../../core/commitment-dashboard.js';
import {
  BUDGET_FREQUENCIES,
  BUDGET_NORMALIZATIONS,
  COMMITMENT_REPORT_TYPES,
} from '../../core/constants.js';
import { budgetMoneyPlan } from '../../core/money-options.js';

const schema = z.object({
  cui: z.string(),
  mainCreditorCui: z.string().optional(),
  detailYear: z.number().int(),
  yearFrom: z.number().int(),
  yearTo: z.number().int(),
  frequency: z.enum(BUDGET_FREQUENCIES),
  reportType: z.enum(COMMITMENT_REPORT_TYPES),
  normalization: z.enum(BUDGET_NORMALIZATIONS).default('TOTAL'),
  currency: z.enum(['RON', 'EUR', 'USD']).optional(),
  inflationAdjusted: z.boolean().optional(),
  excludeTransfers: z.literal(false).nullish(),
});
export const makeCommitmentDashboardTool = (repo: CommitmentDashboardRepo): KernelMcpTool => ({
  name: 'get_budget_commitment_dashboard',
  title: 'Budget commitments and payments',
  description:
    'Commitments and payments (angajamente și plăți) include transfers. YEAR uses cumulative sector filings. MONTH and QUARTER show movements that can span periods. Budget and authority are snapshots at each sector’s endpoint and cannot be summed over periods. Only detailYear breaks down codes. Missing amounts stay null. Source filings are in get_budget_commitment_periods.',
  inputShape: schema.shape,
  async handler(args) {
    const parsed = schema.safeParse(args);
    if (!parsed.success)
      return mcpToolError('commitment_dashboard', invalidInput('Invalid dashboard query'));
    const { mainCreditorCui, currency, inflationAdjusted, excludeTransfers, ...required } =
      parsed.data;
    void excludeTransfers;
    const request = {
      ...required,
      includePeriodEvidence: true as const,
      ...(mainCreditorCui !== undefined ? { mainCreditorCui } : {}),
      ...(currency !== undefined ? { currency } : {}),
      ...(inflationAdjusted !== undefined ? { inflationAdjusted } : {}),
    };
    const result = await commitmentDashboard(repo, request);
    if (result.isErr()) return mcpToolError('commitment_dashboard', result.error);
    const { endpointCounts, movementExceptions, ...item } = result.value;
    const plan = budgetMoneyPlan(request.normalization, request);
    const unit =
      plan.mode === 'percent_gdp'
        ? '% of GDP'
        : request.normalization.startsWith('PER_CAPITA')
          ? plan.currency + ' per inhabitant (domicile on 1 January)'
          : plan.currency;
    const meta = {
      ...(movementExceptions !== undefined && {
        movementExceptions,
        movementScope:
          'These payment and commitment intervals differ from the calendar period. A null boundary has no common verified month.',
      }),
      unit,
      inflationAdjusted: plan.inflationAdjusted,
      ...(mainCreditorCui !== undefined && {
        creditorScope: 'Filing creditor. Cumulative amounts may include earlier creditors.',
      }),
    };
    if (required.frequency !== 'YEAR')
      return { ok: true, kind: 'commitment_dashboard', item, meta };
    const observed = new Map(item.rows.map((row) => [row.year, row]));
    const annualCoverage = Array.from(
      { length: required.yearTo - required.yearFrom + 1 },
      (_, i) => {
        const year = required.yearFrom + i;
        const row = observed.get(year);
        const counts = endpointCounts?.find((entry) => entry.year === year);
        const cutoff =
          row === undefined
            ? 'no_rows'
            : row.firstReportMonth === null || row.lastReportMonth === null
              ? 'unknown'
              : row.firstReportMonth !== row.lastReportMonth
                ? 'mixed'
                : row.lastReportMonth === 12
                  ? 'december_observed'
                  : 'before_december';
        return {
          year,
          cutoff,
          knownSectors: counts?.knownSectors ?? null,
          sectorsWithEndpoint: counts?.sectorsWithEndpoint ?? null,
        };
      }
    );
    return {
      ok: true,
      kind: 'commitment_dashboard',
      item,
      meta: {
        ...meta,
        annualCoverage,
        coverageScope:
          'Only sectors seen for this selection are counted. A December filing cannot establish full coverage or usable amounts.',
      },
    };
  },
});
