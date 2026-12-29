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
  it.each([
    'CUI 913551. Ce înseamnă numărul de plăți PNRR din profilul firmei față de numărul din registrul beneficiarilor?',
    'Compare the PNRR payment count in the company profile with the beneficiary ledger for 2025.',
    'În fișa firmei scrie 1.100,10 lei. Apare de două ori o plată PNRR?',
    'Does the company snapshot agree with its PNRR payments? Can I add them?',
  ])('offers the company profile beside the ledger for %s', (text) => {
    const profile = 'get_company_snapshot';
    const { initial } = registry.select(text);
    expect(initial).toEqual(expect.arrayContaining([profile, cash]));
    expect(initial.length).toBeLessThanOrEqual(PACK_SIZE);
    for (const scoped of [
      registry.select(text, 'pnrr-money'),
      buildToolIndex(names.filter((n) => n !== profile)).select(text),
    ]) {
      expect([...scoped.initial, ...[...scoped.expansions.values()].flat()]).not.toContain(profile);
    }
  });
  it.each([
    'Profilul unei primării și plățile sale PNRR.',
    'Compare PNRR payments with the beneficiary NGO profile.',
  ])('does not assume every beneficiary has a company profile for %s', (text) => {
    expect(registry.select(text).initial).not.toContain('get_company_snapshot');
  });
  it.each([
    'La câte achiziții PNRR apare firma cu CUI 812345? Câte participări are?',
    'How many different PNRR purchases involve company 812345?',
  ])('offers a known firm and the ranking, even when other domains score higher for %s', (text) => {
    const one = 'get_pnrr_firm_participation';
    const rank = 'rank_pnrr_contractors';
    for (const selected of [registry.select(text), registry.select(text, 'pnrr-money')]) {
      expect(selected.initial).toEqual(expect.arrayContaining([one, rank]));
      expect(selected.initial.length).toBeLessThanOrEqual(PACK_SIZE);
    }
    for (const s of [
      registry.select(text, 'direct'),
      buildToolIndex(names.filter((n) => n !== one)).select(text),
    ]) {
      expect([...s.initial, ...[...s.expansions.values()].flat()]).not.toContain(one);
    }
  });

  it.each([
    'Caută în PNRR firma Delta Exemplu ca subcontractant și numără achizițiile distincte.',
    'Find PNRR supplier Delta Exemplu by name and count its distinct purchases as a subcontractor.',
  ])('keeps contractor identification beside role-specific counts for %s', (text) => {
    expect(registry.select(text).initial).toEqual(
      expect.arrayContaining(['resolve_pnrr_filters', 'rank_pnrr_contractors'])
    );
  });

  it.each([
    'Câte achiziții a făcut primăria ca beneficiar PNRR?',
    'How many PNRR procurements did the authority run as a buyer?',
  ])('retains the buyer profile for %s', (text) => {
    expect(registry.select(text).initial).toContain('get_pnrr_entity');
  });

  it.each([
    'Achiziții directe în SEAP și, separat, plățile primite prin PNRR.',
    'Show direct SEAP purchases and separate PNRR beneficiary payments.',
  ])('preserves both direct procurement and beneficiary payments for %s', (text) => {
    const { initial } = registry.select(text);
    expect(initial).toEqual(expect.arrayContaining(['aggregate_procurement_da_totals', cash]));
    expect(initial).not.toContain('get_pnrr_firm_participation');
  });

  it.each([
    'Achiziții directe în SEAP și plățile primite prin PNRR.',
    'Profilul firmei și plățile PNRR.',
    'Direct SEAP purchases and separate PNRR beneficiary payments.',
    'Company profile, PNRR supplier participations and payments.',
  ])('keeps every expansion inside the selected PNRR dataset for %s', (text) => {
    const dataset = DATASETS['pnrr-money'];
    const allowed = new Set<string>([
      ...Object.values(dataset.packs).flat(),
      ...dataset.companions,
    ]);
    const { initial, expansions } = registry.select(text, 'pnrr-money', [
      'get_company_snapshot',
      'aggregate_procurement_da_totals',
    ]);
    const offered = [...initial, ...[...expansions.values()].flat()];
    expect(offered).toContain(cash);
    expect(offered.filter((name) => !allowed.has(name))).toEqual([]);
  });

  it('does not infer a payment request from a directly excluded singular mention', () => {
    const request = 'Fișa firmei dintr-un proiect PNRR';
    expect(registry.select(request + ', fără plată').initial).toEqual(
      registry.select(request).initial
    );
  });
  it.each([
    'Ce bani publici apar pentru firma Orizont și cât vine din planul de redresare?',
    'Compare the public money for Orizont SRL with the recovery plan payments.',
  ])('reaches the name, company and ledger together in at most one expansion for %s', (text) => {
    const { initial, expansions } = registry.select(text);
    const packs = [initial, ...Array.from(expansions.values(), (next) => [...initial, ...next])];
    expect(
      packs.some((pack) => [lookup, 'get_company_snapshot', cash].every((id) => pack.includes(id)))
    ).toBe(true);
  });

  it('keeps beneficiary totals available when the registry operation is absent', () => {
    const limited = buildToolIndex(names.filter((name) => name !== lookup)).select(
      'PNRR payments for a company'
    );
    expect(limited.initial).toContain(cash);
  });
});
