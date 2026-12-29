import { describe, expect, it } from 'vitest';

import { buildToolIndex, PACK_SIZE } from '@/modules/agent/core/select-tools.js';
import { DATASETS, DATASET_IDS, type Dataset } from '@/modules/agent/core/tool-catalog.js';

const names = DATASET_IDS.flatMap((id) => Object.values((DATASETS[id] as Dataset).packs).flat());
const index = buildToolIndex(names);
const list = 'list_procurement_da_purchases';
const payments = 'aggregate_pnrr_payments';
const en = 'List direct acquisitions for supplier CUI 91234001 in 2023';
const ro = 'Listează achizițiile directe pentru furnizorul cu CUI 91234001 în 2023';

describe('adaptive selection for supplier purchases', () => {
  it.each([
    en,
    ro,
    en + ', not payments.',
    ro + ', nu plățile.',
    en + ', excluding payments.',
    ro + ', fără plăți.',
    'Which direct purchases did public institutions make from the company with CUI 91234001 in 2023, not payments?',
    'Ce achiziții directe au făcut instituțiile publice de la firma cu CUI 91234001 în 2023, nu plăți?',
  ])('keeps the first pack focused on purchases for %s', (question) => {
    const { initial } = index.select(question);
    expect(initial.length).toBeLessThanOrEqual(PACK_SIZE);
    expect(initial).toContain(list);
    expect(
      initial.filter((name) => name.includes('_pnrr_') || name.includes('_contract_award'))
    ).toEqual([]);
  });

  it.each([
    [en, ', not payments.'],
    [ro, ', nu plățile.'],
    [en, ', EXCLUDING PAYMENTS.'],
    [ro, ', fără plăți.'],
  ])('matches the plain request and preserves access for %s%s', (question, qualifier) => {
    const qualified = question + qualifier;
    const selection = index.select(qualified);
    expect(selection.initial).toEqual(index.select(question).initial);
    expect(selection.expansions.get('pnrr-money')).toContain(payments);
    expect(index.select(qualified, 'pnrr-money').initial).toContain(payments);
  });

  it.each(['List PNRR payments by component.', 'Arată plățile PNRR pe componente.'])(
    'keeps affirmative payment requests for %s',
    (question) => {
      expect(index.select(question).initial).toContain(payments);
    }
  );

  it.each([
    'List contract awards won by supplier CUI 91234001.',
    'Lista contractelor atribuite câștigate de furnizorul cu CUI 91234001.',
  ])('distinguishes awards from payments for %s', (question) => {
    const { initial } = index.select(question);
    expect(initial).toContain('list_procurement_contract_awards_by_winner');
    expect(initial).not.toContain(payments);
  });

  it.each([
    en + ', not payments. Separately show PNRR payments.',
    ro + ', nu plăți. Separat, arată plățile PNRR.',
    'Show supplier CUI 91234001’s direct acquisitions and PNRR payments.',
    'Arată achizițiile directe și plățile PNRR pentru furnizorul cu CUI 91234001.',
  ])('retains both requested datasets for %s', (question) => {
    const { initial } = index.select(question);
    expect(initial).toContain(payments);
    expect(initial.some((name) => name.includes('_procurement_da_'))).toBe(true);
  });
});

describe('procurement totals within the selected dataset', () => {
  it.each([
    'Compară valorile atribuite în achiziții pentru doi cumpărători în aceeași ediție.',
    'What are the procurement totals for buyers with CUIs 91234001 and 91234002?',
  ])('offers the comparison tool only when registered for %s', (query) => {
    const totals = 'aggregate_procurement_totals';
    expect(index.select(query).initial).toContain(totals);
    const limited = buildToolIndex(names.filter((name) => name !== totals)).select(query);
    expect(limited.initial).not.toContain(totals);
    expect([...limited.expansions.values()].flat()).not.toContain(totals);
  });
  it('does not make appropriations or local budgets procurement just because a ceiling is mentioned', () => {
    const query = 'Compară execuția primăriei între doi ani, cu plafoane diferite.';
    const view = index.select(query);
    expect(view.initial).toContain('get_budget_timeseries');
    expect(view.initial).not.toContain('aggregate_procurement_totals');
  });
});
