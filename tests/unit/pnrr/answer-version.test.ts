/**
 * PNRR — a sample of what the answers show, pinned to their version. When it fails, a rule shows
 * something else for the same release: raise `ANSWER_VERSION`, then write the new answers here.
 * Names and codes are invented (the codes fail the check digit).
 */
import { ok } from 'neverthrow';
import { expect, it } from 'vitest';

import { maskedPnrrRepo } from '@/modules/pnrr/core/served-names.js';
import { mapAnnouncement } from '@/modules/pnrr/shell/repo/mappers.js';
import { ANSWER_VERSION } from '@/modules/pnrr/shell/repo/mipe-release-binding.js';

import type { PnrrRepository } from '@/modules/pnrr/core/ports.js';

const PERSON = '9921001';
const COMPANY = '9921004';

const row = (
  beneficiaryCui: string | null,
  beneficiaryName: string | null,
  beneficiaryType: string | null,
  contractTitle: string | null
) => ({
  beneficiaryCui,
  beneficiaryName,
  beneficiaryType,
  contractTitle,
  contractTitleWithheld: null,
});

it('shows what its version says', async () => {
  const rows = [
    row(null, 'Testescu Fictiv', 'PF', 'Panouri pentru o locuință'),
    row(null, 'Testescu Fictiv', null, null),
    row(null, 'Asociatia Exemplu', null, 'Panouri pentru Asociatia Exemplu'),
    row(null, 'COMUNA EXEMPLU', 'UAT', 'Reabilitare scoala'),
    row(null, 'Testescu Fictiv\nAsociatia Exemplu', 'ASOCIATIE COMPOSESORALA', 'Panouri'),
    row(null, 'COMUNA EXEMPLU', 'UAT', 'Panouri pentru persoana fizica Testescu Fictiv'),
    row(PERSON, 'TESTESCU FICTIV PFA', 'PFA', 'Lucrari pentru Testescu Fictiv'),
    row(PERSON, 'CMI Testescu Fictiv', null, 'Dotare CMI Testescu Fictiv'),
    row(COMPANY, 'ALFA TEST SRL', 'SRL', 'Lucrari pentru ALFA TEST SRL'),
  ];
  const repo = maskedPnrrRepo(
    { listProjects: async () => ok({ items: rows, next: null }) } as unknown as PnrrRepository,
    { naturalPersonCodes: async () => ok(new Set([PERSON])) }
  );
  const items = (await repo.listProjects({}, { first: 10 }))._unsafeUnwrap().items;
  const announcement = mapAnnouncement({
    announcement_key: 'a1',
    platform_project_id: null,
    applicant_cui: null,
    applicant_name: null,
    project_name: 'Panouri pentru persoana fizica Testescu Fictiv',
    call_name: 'Panouri pentru persoane fizice',
    component_code: null,
    budget_value: null,
    status: null,
    county_siruta: null,
  });
  expect({
    version: ANSWER_VERSION,
    rows: items.map((item) => [
      item.beneficiaryName,
      item.beneficiaryType,
      item.contractTitle,
      item.contractTitleWithheld,
    ]),
    announcement: [announcement.projectName, announcement.callName],
  }).toEqual({
    version: '.a3',
    rows: [
      ['Te*****u Fi***v', 'PF', null, 'privacy'],
      ['Te*****u Fi***v', null, null, null],
      ['Asociatia Exemplu', null, 'Panouri pentru Asociatia Exemplu', null],
      ['COMUNA EXEMPLU', 'UAT', 'Reabilitare scoala', null],
      ['Te*****u Fi***v\nAsociatia Exemplu', 'ASOCIATIE COMPOSESORALA', null, 'privacy'],
      ['COMUNA EXEMPLU', 'UAT', null, 'privacy'],
      ['TE*****U FI***V PFA', 'PFA', 'Lucrari pentru Te*****u Fi***v', null],
      ['CMI Te*****u Fi***v', null, 'Dotare CMI Te*****u Fi***v', null],
      ['ALFA TEST SRL', 'SRL', 'Lucrari pentru ALFA TEST SRL', null],
    ],
    announcement: [null, 'Panouri pentru persoane fizice'],
  });
});
