/** PNRR — the project and call names of an announcement. Every name is invented. */
import { describe, expect, it } from 'vitest';

import { mapAnnouncement } from '@/modules/pnrr/shell/repo/mappers.js';

const announcement = (project: string | null, call: string | null) =>
  mapAnnouncement({
    announcement_key: 'a1',
    platform_project_id: null,
    applicant_cui: null,
    applicant_name: null,
    project_name: project,
    call_name: call,
    component_code: 'C5',
    budget_value: '100.00',
    status: 'Publicat',
    county_siruta: null,
  });

describe('the names of an announcement', () => {
  it.each([
    'Panouri pentru persoana fizica Testescu Fictiv',
    'Panouri pentru persoana fizică, Testescu Fictiv',
    'PANOURI PENTRU PERSOANA FIZICĂ ȘTESTESCU FICTIV',
    'Panouri, beneficiar persoanei  fizice Testescu',
    'Panouri pentru persoanele fizice Testescu si Fictiv',
    'Panouri pentru persoane fizice Testescu si Fictiv',
    'Panourile persoanelor fizice Ţestescu',
  ])('are null where a person follows: "%s"', (name) => {
    expect(announcement(name, 'Apel 1')).toMatchObject({
      announcementKey: 'a1',
      projectName: null,
      callName: 'Apel 1',
      budgetValue: '100.00',
    });
    expect(announcement('Proiect 1', name)).toMatchObject({
      projectName: 'Proiect 1',
      callName: null,
    });
  });

  it.each([
    'Panouri pentru persoane fizice',
    'Panouri pentru persoanele fizice din comuna Exemplu',
    'Panouri pentru persoane fizice, etapa 2',
    'Panouri pentru persoana juridica Exemplu',
    'Reabilitare scoala Exemplu',
    // The words stand inside others.
    'Panouri nepersoana fizica Exemplu',
    'Panouri persoana fizicala Exemplu',
    'Panouri persoana fizicaExemplu',
    '',
  ])('are served as they are otherwise: "%s"', (name) => {
    expect(announcement(name, name)).toMatchObject({ projectName: name, callName: name });
  });

  it('are read in a time that grows with their length', () => {
    const started = performance.now();
    for (const name of ['persoana fizica' + ' '.repeat(50_000) + 'x', 'persoana '.repeat(6000)])
      expect(announcement(name, null).projectName).toBe(name);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('are null when the source has none', () => {
    expect(announcement(null, null)).toMatchObject({ projectName: null, callName: null });
  });
});
