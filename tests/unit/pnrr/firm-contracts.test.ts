/** PNRR — the tie of a purchase to a project: by the buyer's code and the same title, one project only. */
import { describe, expect, it } from 'vitest';

import {
  comparableTitle,
  projectKeyOf,
  type BuyerProject,
} from '@/modules/pnrr/core/firm-contracts.js';

const BUYER = '9921004';
const project = (projectKey: string, contractTitle: string | null, cui = BUYER): BuyerProject => ({
  beneficiaryCui: cui,
  projectKey,
  contractTitle,
});

describe('comparableTitle', () => {
  it('ignores accents, case, spaces and signs', () => {
    expect(comparableTitle('  Digitalizarea „Fabricii de Pâine” – etapa a II-a ')).toBe(
      'DIGITALIZAREAFABRICIIDEPAINEETAPAAIIA'
    );
    expect(comparableTitle(null)).toBe('');
  });
});

describe('projectKeyOf', () => {
  const title = 'Digitalizarea fabricii de pâine';

  it('gives the one project of the buyer with the same title', () => {
    const projects = [
      project('p-1', 'DIGITALIZAREA FABRICII DE PAINE'),
      project('p-2', 'Alt proiect al fabricii'),
    ];
    expect(projectKeyOf(BUYER, title, projects)).toBe('p-1');
  });

  it('gives one key when the same project comes twice', () => {
    expect(projectKeyOf(BUYER, title, [project('p-1', title), project('p-1', title)])).toBe('p-1');
  });

  it('gives nothing when two projects of the buyer share the title', () => {
    expect(projectKeyOf(BUYER, title, [project('p-1', title), project('p-2', title)])).toBeNull();
  });

  it('gives nothing for another buyer, a missing buyer or no project', () => {
    expect(projectKeyOf(BUYER, title, [project('p-1', title, '9921005')])).toBeNull();
    expect(projectKeyOf(null, title, [project('p-1', title)])).toBeNull();
    expect(projectKeyOf(BUYER, title, [])).toBeNull();
  });

  it('gives nothing for a title too short to tell projects apart', () => {
    expect(projectKeyOf(BUYER, 'Proiect 1', [project('p-1', 'Proiect 1')])).toBeNull();
    expect(projectKeyOf(BUYER, null, [project('p-1', null)])).toBeNull();
  });
});
