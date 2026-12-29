import { z } from 'zod';

import { mcpToolError, type KernelMcpTool } from '@/modules/shared/index.js';

import { nominalTotals, reportedInputError } from './reported-scope.js';
import { listCommitmentPeriods, type BudgetPeriodRepo } from '../../core/commitment-periods.js';
import { COMMITMENT_REPORT_TYPES } from '../../core/constants.js';

const querySchema = z.strictObject({
  cui: z.string().regex(/^[0-9]{1,10}$/u),
  year: z.number().int().min(1).max(9999),
  reportType: z.enum(COMMITMENT_REPORT_TYPES),
  startMonth: z.number().int().min(1).max(12).default(1),
  endMonth: z.number().int().min(1).max(12).default(12),
  page: z.number().int().min(1).max(10000).default(1),
  pageSize: z.number().int().min(1).max(100).default(25),
  ...nominalTotals,
});

export const makeCommitmentPeriodTool = (repo: BudgetPeriodRepo): KernelMcpTool => ({
  name: 'get_budget_commitment_periods',
  title: 'Commitment reporting periods',
  description:
    'Source intervals for commitments (perioade de raportare) and sector coverage for an institution, year and report type. Month filters select endpoints without clipping amounts. Transfers are included in nominal RON. Overlapping intervals are nonadditive. Empty sources differ from zero, and published metadata alone cannot establish full-year coverage.',
  strictInput: true,
  inputShape: querySchema.shape,
  async handler(args) {
    const parsed = querySchema.safeParse(args);
    if (!parsed.success) return reportedInputError('commitment_periods', parsed.error);
    const { cui, year, reportType, startMonth, endMonth, page, pageSize } = parsed.data;
    const result = await listCommitmentPeriods(repo, {
      cui,
      year,
      reportType,
      startMonth,
      endMonth,
      page,
      pageSize,
    });
    return result.isErr()
      ? mcpToolError('commitment_periods', result.error)
      : { ok: true, kind: 'commitment_periods', item: result.value };
  },
});
