/** Derive equivalent omissions from the actual planner over synthetic law editions. */
import { isDeepStrictEqual } from 'node:util';

import { validateApprovedTotalsInput } from '../../src/modules/budget/core/national/approved-inputs.js';
import { planTotals } from '../../src/modules/budget/core/national/approved-plan.js';
import confirmation from '../../tests/fixtures/mcp-eval/arguments-confirm.json' with { type: 'json' };
import development from '../../tests/fixtures/mcp-eval/arguments.json' with { type: 'json' };
import { editionRef, inventoryEdition } from '../../tests/fixtures/national-budget/inventory.js';

const inventory = [2024, 2025].map((year) =>
  inventoryEdition(year, { edition: editionRef(year, 'law') })
);
function selection(input: object) {
  const query = validateApprovedTotalsInput(input);
  if (query.isErr()) return null;
  const plan = planTotals(query.value, inventory);
  return plan.isErr() ? null : { unit: query.value.unit, plan: plan.value };
}

export const approvedVariants = (confirm: boolean) =>
  (confirm ? confirmation : development).get_budget_approved_totals.map(({ args }) => {
    const reference = selection(args.input);
    if (reference?.plan.cells.length !== 1 || reference.plan.cells[0]?.formLoaded !== true) {
      throw new Error('Expected one loaded target slot');
    }
    const slot = reference.plan.cells[0].slot;
    for (const patch of [
      { measureYears: [slot.measureYear + 1] },
      { measures: [slot.measure === 'APPROVED' ? 'FORECAST' : 'APPROVED'] },
      { unit: reference.unit === 'RON' ? 'THOUSAND_LEI' : 'RON' },
      ...(reference.plan.cells[0].creditType === null
        ? [{ funds: ['HEALTH_INSURANCE'] }]
        : [
            {
              creditTypes: [
                reference.plan.cells[0].creditType === 'BUDGET_CREDITS'
                  ? 'COMMITMENT_CREDITS'
                  : 'BUDGET_CREDITS',
              ],
            },
          ]),
    ]) {
      if (isDeepStrictEqual(reference, selection({ ...args.input, ...patch })))
        throw new Error('Plan ignored a material change');
    }
    const matches: object[] = [];
    for (const fields of [
      ['measures'],
      ['measureYears'],
      ['funds'],
      ['funds', 'measures'],
      ['funds', 'measureYears'],
      ['measures', 'measureYears'],
      ['funds', 'measures', 'measureYears'],
    ]) {
      const input = Object.fromEntries(
        Object.entries(args.input).filter(([key]) => !fields.includes(key))
      );
      if (isDeepStrictEqual(reference, selection(input))) matches.push({ input });
    }
    return matches;
  });
if (import.meta.main)
  process.stdout.write(JSON.stringify(approvedVariants(process.argv.includes('--confirm'))));
