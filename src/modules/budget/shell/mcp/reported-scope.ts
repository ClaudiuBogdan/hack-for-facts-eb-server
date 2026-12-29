import { z } from 'zod';

import { invalidInput, mcpToolError } from '@/modules/shared/index.js';

// Reported views include transfers. Accept explicit defaults without forwarding
// them as new repository options or silently accepting the inverse selection.
export const reportedTransfers = {
  excludeTransfers: z.literal(false).nullish().describe('This reported view includes transfers.'),
  includeTransfers: z.literal(true).nullish(),
};

export const nominalTotals = {
  ...reportedTransfers,
  currency: z.literal('RON').nullish(),
  inflationAdjusted: z.literal(false).nullish(),
  normalization: z.literal('TOTAL').nullish(),
};

// A direct handler has no SDK diagnostic. For these flat schemas the first
// path segment is a declared field. Never copy unrecognized keys or values.
export const reportedInputError = (kind: string, error: z.ZodError) => {
  const field = error.issues[0]?.path[0];
  const message =
    field === 'excludeTransfers' || field === 'includeTransfers'
      ? 'This reported view includes transfers.'
      : typeof field === 'string'
        ? `Invalid budget field ${field}.`
        : 'Unsupported budget selection. Check the available filters.';
  return mcpToolError(kind, invalidInput(message));
};
