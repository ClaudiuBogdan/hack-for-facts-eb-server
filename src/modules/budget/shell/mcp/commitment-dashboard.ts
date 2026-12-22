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
});
export const makeCommitmentDashboardTool = (repo: CommitmentDashboardRepo): KernelMcpTool => ({
  name: 'get_budget_commitment_dashboard',
  title: 'Budget commitments and payments',
  description:
    'Entity commitments and payments (angajamente și plăți) are period movements including transfers. Annual figures use the latest year-to-date report. Budget and authority balances are snapshots with sector-specific endpoints and cannot be summed over periods. Missing values remain null. Only detailYear includes classification breakdowns.',
  inputShape: schema.shape,
  async handler(args) {
    const parsed = schema.safeParse(args);
    if (!parsed.success)
      return mcpToolError('commitment_dashboard', invalidInput('Invalid dashboard query'));
    const { mainCreditorCui, currency, inflationAdjusted, ...required } = parsed.data;
    const result = await commitmentDashboard(repo, {
      ...required,
      ...(mainCreditorCui !== undefined ? { mainCreditorCui } : {}),
      ...(currency !== undefined ? { currency } : {}),
      ...(inflationAdjusted !== undefined ? { inflationAdjusted } : {}),
    });
    return result.isErr()
      ? mcpToolError('commitment_dashboard', result.error)
      : { ok: true, kind: 'commitment_dashboard', item: result.value };
  },
});
