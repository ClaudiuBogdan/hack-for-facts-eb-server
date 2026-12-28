import { describe, expect, it } from 'vitest';

import { buildToolIndex, PACK_SIZE } from '@/modules/agent/core/select-tools.js';
import { DATASETS, DATASET_IDS, type Dataset } from '@/modules/agent/core/tool-catalog.js';

const names = DATASET_IDS.flatMap((id) => Object.values((DATASETS[id] as Dataset).packs).flat());
const registry = buildToolIndex(names);
const lookup = 'resolve_company_filter';
const cash = 'aggregate_pnrr_payments';
const statements = 'get_company_financials';

describe('company identity and public money in a single turn', () => {
  it.each([
    'Am denumirea unei firme. Cum potrivesc datele din bilanț cu plățile PNRR pentru același beneficiar?',
    'Find the tax ID for this company, then match the financial statements and PNRR payments.',
  ])('offers lookup, statements and beneficiary payments together for %s', (text) => {
    const { initial } = registry.select(text);
    expect(initial).toEqual(expect.arrayContaining([lookup, cash, statements]));
    expect(initial.length).toBeLessThanOrEqual(PACK_SIZE);
    const scoped = registry.select(text, 'pnrr-money');
    expect([...scoped.initial, ...[...scoped.expansions.values()].flat()]).not.toContain(lookup);
    const limited = buildToolIndex(names.filter((name) => name !== lookup)).select(text);
    expect([...limited.initial, ...[...limited.expansions.values()].flat()]).not.toContain(lookup);
  });
  it.each([
    'Ce firme apar cel mai des drept contractori în proiectele PNRR?',
    'Show PNRR contractor participation by company.',
  ])('makes participation available for %s', (text) => {
    expect(registry.select(text).initial).toContain('rank_pnrr_contractors');
  });
  it('keeps beneficiary totals available when the registry operation is absent', () => {
    const limited = buildToolIndex(names.filter((name) => name !== lookup)).select(
      'PNRR payments for a company'
    );
    expect(limited.initial).toContain(cash);
  });
});
