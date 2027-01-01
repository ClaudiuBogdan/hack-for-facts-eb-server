/**
 * PNRR — the repository as the module's surfaces get it: a beneficiary, an
 * applicant, a contractor or an entity that is a natural-person form is named
 * masked, whatever read returned it. An in-memory repository stands in for
 * the SQL one; expected values are written by hand. Names and codes are
 * invented (the codes fail the check digit).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { PNRR_NAME_PAIRS, maskedPnrrRepo } from '@/modules/pnrr/core/served-names.js';
import {
  serviceUnavailable,
  type ApiError,
  type NaturalPersonFormRepo,
} from '@/modules/shared/index.js';

import type { PnrrRepository } from '@/modules/pnrr/core/ports.js';

const PERSON = '9921001';
const COMPANY = '9921004';
const NAME = 'TESTESCU FICTIV PFA';
const MASKED = 'T*** F*** PFA';
const COMPANY_NAME = 'ALFA TEST SRL';

const forms = (answer: 'ok' | 'fails' = 'ok') => {
  const asked: string[][] = [];
  const repo: NaturalPersonFormRepo = {
    naturalPersonCodes: async (cuis) => {
      const codes = [...cuis].filter((cui): cui is string => typeof cui === 'string');
      asked.push(codes);
      return answer === 'fails'
        ? err(serviceUnavailable('the registry forms of the served names could not be read'))
        : ok(new Set(codes.filter((cui) => cui === PERSON)));
    },
  };
  return { repo, asked };
};

/** A repository that answers the given reads; the test never calls another. */
const answering = (reads: Record<string, () => Promise<Result<unknown, ApiError>>>) =>
  reads as unknown as PnrrRepository;

const page = <T>(items: T[]) => ({ items, next: 'cursor-1' });
const both = (code: string, name: string) => [
  { [code]: PERSON, [name]: NAME, amount: '1.00' },
  { [code]: COMPANY, [name]: COMPANY_NAME, amount: '2.00' },
  { [code]: null, [name]: 'NO CODE NAME', amount: '3.00' },
];
/** A contract without a code says nothing of who its beneficiary is: its name is masked. */
const CONTRACTS: readonly string[] = ['listCommitments', 'listProjects'];
const servedBoth = (code: string, name: string, method = '') => [
  { [code]: PERSON, [name]: MASKED, amount: '1.00' },
  { [code]: COMPANY, [name]: COMPANY_NAME, amount: '2.00' },
  {
    [code]: null,
    [name]: CONTRACTS.includes(method) ? 'N*** C*** N***' : 'NO CODE NAME',
    amount: '3.00',
  },
];

const NO_PAGE = { first: 10, after: null } as never;
const NO_FILTER = {} as never;

describe('the PNRR repository every surface gets', () => {
  it.each([
    ['listPayments', 'beneficiaryCui', 'beneficiaryName'],
    ['listCommitments', 'beneficiaryCui', 'beneficiaryName'],
    ['listProjects', 'beneficiaryCui', 'beneficiaryName'],
    ['listAcquisitions', 'beneficiaryCui', 'beneficiaryName'],
    ['listFundingApplicationListings', 'applicantCui', 'applicantName'],
    ['listContractors', 'contractorCui', 'contractorName'],
    ['listFirmContracts', 'beneficiaryCui', 'beneficiaryName'],
    ['listEntities', 'cui', 'name'],
  ] as const)('%s: a page with both forms, the cursor kept', async (method, code, name) => {
    const f = forms();
    const repo = maskedPnrrRepo(
      answering({ [method]: async () => ok(page(both(code, name))) }),
      f.repo
    );
    const read = repo[method] as unknown as (
      ...args: unknown[]
    ) => Promise<Result<{ items: unknown[]; next: string | null }, ApiError>>;
    const served = (await read(NO_FILTER, NO_PAGE))._unsafeUnwrap();
    expect(served).toEqual({ items: servedBoth(code, name, method), next: 'cursor-1' });
    expect(f.asked).toEqual([[PERSON, COMPANY]]);
  });

  it('keeps facts and masks a person declared by MIPE even without a fiscal code', async () => {
    const person = {
      projectKey: 'person-project',
      sourceObservationId: 'obs-person',
      beneficiaryCui: null,
      beneficiaryName: 'Șerban Fictiv',
      beneficiaryType: 'Persoană fizică',
      contractTitle: 'Împădurire pentru FICTIV, în cererea lui Serban',
      totalValueRon: '10400.25',
      localityName: 'Localitate',
    };
    const company = {
      ...person,
      projectKey: 'company-project',
      beneficiaryCui: COMPANY,
      beneficiaryName: COMPANY_NAME,
      // MIPE can mislabel an explicitly identified legal body as PF.
      beneficiaryType: 'PF',
      contractTitle: 'Lucrări pentru ALFA TEST SRL',
    };
    const maskedPerson = {
      ...person,
      beneficiaryName: 'Ș*** F***',
      contractTitle: null,
      contractTitleWithheld: 'privacy',
    };
    const f = forms();
    const repo = maskedPnrrRepo(
      answering({
        listProjects: async () => ok(page([person, company])),
        getProject: async () => ok(person),
        getProjectHistory: async () => ok([person]),
        getDashboardSnapshot: async () =>
          ok({ kind: 'snapshot', snapshot: { observations: [person, company] } }),
      }),
      f.repo
    );
    expect((await repo.listProjects(NO_FILTER, NO_PAGE))._unsafeUnwrap()).toEqual(
      page([maskedPerson, company])
    );
    expect((await repo.getProject('person-project'))._unsafeUnwrap()).toEqual(maskedPerson);
    expect((await repo.getProjectHistory('person-project'))._unsafeUnwrap()).toEqual([
      maskedPerson,
    ]);
    expect((await repo.getDashboardSnapshot())._unsafeUnwrap()).toEqual({
      kind: 'snapshot',
      snapshot: {
        observations: [{ ...maskedPerson, beneficiaryGroupKey: 'obs-person' }, company],
      },
    });
    expect(f.asked).toEqual([[COMPANY], [COMPANY]]);
  });

  it('masks a long snapshot a part at a time, as the whole, over one read of the forms', async () => {
    const kinds = [
      { beneficiaryCui: PERSON, beneficiaryName: 'TESTESCU FICTIV' },
      { beneficiaryCui: COMPANY, beneficiaryName: COMPANY_NAME },
      {
        beneficiaryCui: null,
        beneficiaryName: 'Șerban Fictiv',
        beneficiaryType: 'Persoană fizică',
      },
      { beneficiaryCui: null, beneficiaryName: null },
    ];
    const observations = Array.from({ length: 1_702 }, (_, i) => ({
      sourceObservationId: `obs-${String(10_000 - i)}`,
      contractTitle: `Lucrare ${String(i)}`,
      // The person whom only the registry's code tells stands in the later parts alone.
      ...kinds[i % 4 === 0 && i < 900 ? 1 : i % 4],
    }));
    const f = forms();
    let pauses = 0;
    const source = answering({
      getDashboardSnapshot: async () => ok({ kind: 'snapshot', snapshot: { observations } }),
      getProjectHistory: async () => ok(observations),
    });
    const repo = maskedPnrrRepo(source, f.repo, async () => {
      pauses += 1;
    });
    const read = (await repo.getDashboardSnapshot())._unsafeUnwrap();
    if (read.kind !== 'snapshot') throw new Error('no snapshot');
    expect(f.asked).toEqual([[COMPANY, PERSON]]);
    expect(read.snapshot.observations[900]?.beneficiaryName).toBe('TE*****U FI***V');
    expect(pauses).toBe(4);
    // The history masks all its rows at once; the groups of an uncoded name span the parts.
    const whole = (await repo.getProjectHistory('any'))._unsafeUnwrap();
    expect(read.snapshot.observations).toEqual(
      whole.map((row, i) => (i % 4 === 2 ? { ...row, beneficiaryGroupKey: 'obs-8302' } : row))
    );
    const refused = maskedPnrrRepo(source, forms('fails').repo);
    expect((await refused.getDashboardSnapshot()).isErr()).toBe(true);
  });

  /** A row through every read of a project, and what the reads make of it. */
  const servedProject = async (row: Record<string, unknown>) => {
    const source = { sourceObservationId: 'obs-1', ...row };
    const repo = maskedPnrrRepo(
      answering({
        listProjects: async () => ok(page([source])),
        getProject: async () => ok(source),
        getProjectHistory: async () => ok([source]),
        getDashboardSnapshot: async () =>
          ok({ kind: 'snapshot', snapshot: { observations: [source] } }),
      }),
      forms().repo
    );
    const project = (await repo.getProject('project'))._unsafeUnwrap();
    expect((await repo.listProjects(NO_FILTER, NO_PAGE))._unsafeUnwrap()).toEqual(page([project]));
    expect((await repo.getProjectHistory('project'))._unsafeUnwrap()).toEqual([project]);
    const dashboard = (await repo.getDashboardSnapshot())._unsafeUnwrap();
    if (dashboard.kind !== 'snapshot') throw new Error('no snapshot');
    expect(dashboard.snapshot.observations).toEqual([expect.objectContaining({ ...project })]);
    return project;
  };
  const MIXED = 'QARBINESCU QASTOR REGIA NATIONALA A PADURILOR';

  it('masks a name without a code when a person and a body share its cell, in the type too', async () => {
    const served = await servedProject({
      beneficiaryCui: null,
      beneficiaryName: MIXED,
      beneficiaryType: MIXED,
      contractTitle: 'Împădurire pentru Qastor Qarbinescu',
    });
    expect(served?.beneficiaryName).toBe('Q*** Q*** R*** N*** A*** P***');
    expect(served?.beneficiaryType).toBe('Q*** Q*** R*** N*** A*** P***');
    expect(served).toMatchObject({ contractTitle: null, contractTitleWithheld: 'privacy' });
    expect(JSON.stringify(served)).not.toMatch(/qarbinescu|qastor/iu);
  });

  it.each([
    ['no type', null],
    ['an empty type', ''],
    ['a type nobody knows', 'ALTA CATEGORIE'],
    ['a type that only holds a known one', 'UAT SI ALTII'],
  ])('masks a name without a code and with %s', async (_what, beneficiaryType) => {
    const served = await servedProject({
      beneficiaryCui: null,
      beneficiaryName: 'QARBINESCU QASTOR',
      beneficiaryType,
      contractTitle: null,
    });
    expect(served).toMatchObject({ beneficiaryName: 'Q*** Q***', beneficiaryType });
  });

  it.each([
    ['COMUNA EXEMPLU', 'UAT'],
    ['EXEMPLU', 'U.A.T.'],
    ['EXEMPLU ALFA', 'S.R.L.'],
    ['EXEMPLU ALFA', 'srl'],
    ['OBSTEA EXEMPLU', 'ASOCIATIE COMPOSESORALA'],
    ['EXEMPLU DE SUS', 'Asociație composesorală'],
    ['EXEMPLU VERDE', 'COOPERATIVA AGRICOLA'],
    // The name begins with what an organisation is, whatever the type says.
    ['OBSTEA EXEMPLU', null],
    ['COMUNA EXEMPLU', 'ALTA CATEGORIE'],
    ['COMUNA EXEMPLU', 'PF'],
  ])('serves %s in full without a code when its type is %s', async (name, beneficiaryType) => {
    const row = {
      beneficiaryCui: null,
      beneficiaryName: name,
      beneficiaryType,
      contractTitle: `Lucrări pentru ${name}`,
    };
    expect(await servedProject(row)).toMatchObject(row);
  });

  describe('a name of several lines without a code', () => {
    const TYPE = 'ASOCIATIE COMPOSESORALA';

    it.each([
      ['a person first', 'QARBINESCU QASTOR\nOBSTEA EXEMPLU', 'Q*** Q***\nOBSTEA EXEMPLU'],
      ['a person last', 'OBSTEA EXEMPLU\nQARBINESCU QASTOR', 'OBSTEA EXEMPLU\nQ*** Q***'],
      ['empty lines', ' QARBINESCU QASTOR \r\n\r\nOBSTEA EXEMPLU', 'Q*** Q***\nOBSTEA EXEMPLU'],
      ['a line of short words', 'QA QO\nOBSTEA EXEMPLU', 'Q*** Q***\nOBSTEA EXEMPLU'],
      ['a body in two lines', 'OBSTEA\nEXEMPLU', 'OBSTEA\nE***'],
    ])('is read line by line, whatever the type says: %s', async (_what, name, shown) => {
      expect(
        await servedProject({
          beneficiaryCui: null,
          beneficiaryName: name,
          beneficiaryType: TYPE,
          contractTitle: 'Panouri',
        })
      ).toMatchObject({
        beneficiaryName: shown,
        beneficiaryType: TYPE,
        contractTitle: null,
        contractTitleWithheld: 'privacy',
      });
    });

    it.each([
      ['bodies only', null, 'OBSTEA EXEMPLU\nCOMUNA EXEMPLU'],
      ['one line and its end', null, 'OBSTEA EXEMPLU\n'],
      ['a code of no person', COMPANY, 'QARBINESCU QASTOR\nOBSTEA EXEMPLU'],
    ])('stays as it is: %s', async (_what, beneficiaryCui, beneficiaryName) => {
      const row = {
        beneficiaryCui,
        beneficiaryName,
        beneficiaryType: null,
        contractTitle: 'Panouri',
      };
      expect(await servedProject(row)).toMatchObject(row);
    });
  });

  it.each([
    [MIXED, MIXED],
    ['QARBINESCU QASTOR', null],
    ['QARBINESCU QASTOR', 'ALTA CATEGORIE'],
    ['COMUNA EXEMPLU', 'UAT'],
    ['OBSTEA EXEMPLU', 'ASOCIATIE COMPOSESORALA'],
  ])('leaves %s as it is with a code of no person', async (name, beneficiaryType) => {
    const row = {
      beneficiaryCui: COMPANY,
      beneficiaryName: name,
      beneficiaryType,
      contractTitle: `Lucrări pentru ${name}`,
    };
    expect(await servedProject(row)).toMatchObject(row);
  });

  it('preserves groups when different no-code names have the same masked label', async () => {
    const source = ['Fictiv Exemplu', 'Fictuv Exemplu', 'Fictiv Exemplu'].map((name, i) => ({
      sourceObservationId: `obs-${String(i)}`,
      beneficiaryCui: null,
      beneficiaryName: name,
      beneficiaryType: 'PF',
    }));
    const repo = maskedPnrrRepo(
      answering({
        getDashboardSnapshot: async () =>
          ok({ kind: 'snapshot', snapshot: { observations: source } }),
      }),
      forms().repo
    );
    const result = (await repo.getDashboardSnapshot())._unsafeUnwrap();
    expect(result.kind).toBe('snapshot');
    if (result.kind !== 'snapshot') return;
    expect(result.snapshot.observations.map((row) => row.beneficiaryName)).toEqual([
      'F*** E***',
      'F*** E***',
      'F*** E***',
    ]);
    expect(result.snapshot.observations.map((row) => row.beneficiaryGroupKey)).toEqual([
      'obs-0',
      'obs-1',
      'obs-0',
    ]);
  });

  it('masks an adjacent pair from a longer beneficiary name in the title', async () => {
    const repo = maskedPnrrRepo(
      answering({
        getProject: async () =>
          ok({
            beneficiaryCui: PERSON,
            beneficiaryName: 'Fictiv Exemplu Altcineva',
            beneficiaryType: 'PF',
            contractTitle: 'Lucrări pentru Exemplu Fictiv',
          }),
      }),
      forms().repo
    );
    expect((await repo.getProject('project'))._unsafeUnwrap()?.contractTitle).toBe(
      'Lucrări pentru E*** F***'
    );
  });

  it('masks a single registered beneficiary in the display name and its repeated title text', async () => {
    const repo = maskedPnrrRepo(
      answering({
        getProject: async () =>
          ok({
            beneficiaryCui: PERSON,
            beneficiaryName: NAME,
            beneficiaryType: null,
            contractTitle: 'Lucrări cu FICTIV TESTESCU, în zona centrală',
          }),
      }),
      forms().repo
    );
    expect((await repo.getProject('project'))._unsafeUnwrap()).toEqual({
      beneficiaryCui: PERSON,
      beneficiaryName: MASKED,
      beneficiaryType: null,
      contractTitle: 'Lucrări cu F*** T***, în zona centrală',
    });
  });

  it('masks a name that the title of a commitment repeats, as in the title of a project', async () => {
    const row = {
      commitmentKey: 'c1',
      beneficiaryCui: PERSON,
      beneficiaryName: NAME,
      contractTitle: 'Lucrări cu FICTIV TESTESCU, în zona centrală',
    };
    const company = {
      commitmentKey: 'c2',
      beneficiaryCui: COMPANY,
      beneficiaryName: COMPANY_NAME,
      contractTitle: `Lucrări pentru ${COMPANY_NAME}`,
    };
    // No code, and no type in this answer: its own form marker says whose name it is.
    const uncoded = { ...row, commitmentKey: 'c3', beneficiaryCui: null };
    const served = {
      beneficiaryName: MASKED,
      contractTitle: 'Lucrări cu F*** T***, în zona centrală',
    };
    const withheld = {
      beneficiaryName: MASKED,
      contractTitle: null,
      contractTitleWithheld: 'privacy',
    };
    const repo = maskedPnrrRepo(
      answering({
        listCommitments: async () => ok(page([row, company, uncoded])),
        getCommitment: async () => ok(row),
      }),
      forms().repo
    );
    expect((await repo.listCommitments(NO_FILTER, NO_PAGE))._unsafeUnwrap()).toEqual(
      page([{ ...row, ...served }, company, { ...uncoded, ...withheld }])
    );
    expect((await repo.getCommitment('c1'))._unsafeUnwrap()).toEqual({ ...row, ...served });

    const absent = maskedPnrrRepo(
      answering({ getCommitment: async () => ok(null) }),
      forms('fails').repo
    );
    expect((await absent.getCommitment('none'))._unsafeUnwrap()).toBeNull();
    const refused = maskedPnrrRepo(
      answering({ getCommitment: async () => ok(row) }),
      forms('fails').repo
    );
    expect((await refused.getCommitment('c1')).isErr()).toBe(true);
  });

  it('shows a short word of a longer name with its star, in the name and where the title repeats it', async () => {
    const row = {
      beneficiaryCui: PERSON,
      beneficiaryName: 'QAB TESTESCU PFA',
      beneficiaryType: null,
      contractTitle: 'Lucrări pentru Testescu QAB, în zona ABC',
    };
    const served = {
      ...row,
      beneficiaryName: 'Q*** T*** PFA',
      contractTitle: 'Lucrări pentru T*** Q***, în zona ABC',
    };
    const repo = maskedPnrrRepo(
      answering({
        listProjects: async () => ok(page([row])),
        getCommitment: async () => ok(row),
      }),
      forms().repo
    );
    expect((await repo.listProjects(NO_FILTER, NO_PAGE))._unsafeUnwrap()).toEqual(page([served]));
    expect((await repo.getCommitment('c1'))._unsafeUnwrap()).toEqual(served);
  });

  /** A name and the title beside it, as served for a natural person's code. */
  const servedTitle = async (beneficiaryName: string, contractTitle: string) => {
    const row = { beneficiaryCui: PERSON, beneficiaryName, beneficiaryType: null, contractTitle };
    const repo = maskedPnrrRepo(
      answering({ listProjects: async () => ok(page([row])) }),
      forms().repo
    );
    const read = (await repo.listProjects(NO_FILTER, NO_PAGE))._unsafeUnwrap();
    return [read.items[0]?.beneficiaryName, read.items[0]?.contractTitle];
  };

  it('keeps the words of a practice in a title that does not name the person', async () => {
    expect(
      await servedTitle(
        'CABINET MEDICAL INDIVIDUAL QARBIN TESTA',
        'Dotarea unui cabinet medical individual, etapa I'
      )
    ).toEqual([
      'CABINET MEDICAL INDIVIDUAL Q*** T***',
      'Dotarea unui cabinet medical individual, etapa I',
    ]);
  });

  it.each([
    // The title leaves the words of the practice out, shortens them, or has all of them.
    ['CABINET MEDICAL INDIVIDUAL TESTESCU QAB', 'Dotare spatiu Testescu Qab', 'T*** Q***'],
    ['CABINET MEDICAL INDIVIDUAL TESTESCU QAB', 'Dotare CMI Qab Testescu', 'CMI Q*** T***'],
    ['C.M.I. TESTESCU QAB', 'Dotare cabinet medical Testescu Qab', 'medical T*** Q***'],
    ['CMI QARBIN TESTA', 'Cabinet medical individual Qarbin Testa', 'individual Q*** T***'],
    // One surname, an academic title, a word of a trade that is on no list.
    ['CABINET MEDICAL TESTESCU', 'Dotare CMI Testescu', 'CMI T***'],
    ['CMI DR. TESTESCU QAB', 'Dotare spatiu Testescu Qab', 'spatiu T*** Q***'],
    ['CABINET CHIRURGICAL QARBIN', 'Dotare cabinet Qarbin', 'cabinet Q***'],
    ['CABINET CHIRURGICAL QARBIN', 'Dotare spatiu Qarbin', 'spatiu Q***'],
    // The words of a form beside the name, also where the form is written in an unusual way.
    [
      'ASOCIATIE FAMILIALA TESTESCU QARBIN',
      'Dotare asociatia familiala Testescu',
      'familiala T***',
    ],
    ['ASOCIATIA FAMILIALA TESTESCU QARBIN AF', 'Dotare familiala Testescu', 'familiala T***'],
    ['INTREPRINDEREA TESTESCU QARBIN II', 'Dotare intreprinderea Testescu', 'intreprinderea T***'],
    ['TESTESCU QARBIN PERSOANA AUTORIZATA', 'Persoana autorizata Testescu', 'autorizata T***'],
    // A form that is written against the name.
    ['INTREPRINDERE INDIVIDUALA-TESTESCU', 'Dotare Testescu', 'Dotare T***'],
    ['TESTESCU-INTREPRINDERE INDIVIDUALA', 'Dotare Testescu', 'Dotare T***'],
    ['TESTESCU QAB,PERSOANA FIZICA', 'Dotare Qab, sat, Testescu', 'Q***, sat, T***'],
    ['PERSOANA FIZICA AUTORIZATA/TESTESCU QARBIN', 'Testescu pentru Qarbin', 'pentru Q***'],
    // One short surname of a practice, beside a word that says what it is.
    ['CMI QAB TESTESCU', 'Dotare C.M.I. Qab', 'C.M.I. Q***'],
    ['C.M.I. DR. QAB TESTESCU', 'Dotare P.F.I. Dr. Qab', 'P.F.I. Dr. Q***'],
    // Words of a practice that hide no other word by its place.
    ['CMI QAB TESTESCU', 'Dotare P.F.I. Qab', 'P.F.I. Q***'],
    ['CMI QAB TESTESCU', 'Dotare birou Qab', 'birou Q***'],
    ['CMI QAB TESTESCU', 'Dotare doctor Qab', 'doctor Q***'],
    ['CMI QAB TESTESCU', 'Dotare spatiu dr. Qab', 'dr. Q***'],
    ['CMI DR. QAB TESTESCU', 'Dotare spatiu Dr. Qab', 'Dr. Q***'],
    ['CMI DR. QAB XIW', 'Dotare cabinet Dr. Qab Xiw', 'cabinet Dr. Q*** X***'],
    ['C M I QAB XIW', 'Dotare C M I Qab Xiw, etapa I', 'C M I Q*** X***, etapa I'],
    ['C M I,QAB', 'Spatiu doctor Qab', 'doctor Q***'],
    ['C M I/QAB TESTESCU', 'Qab, sat, Testescu', 'sat, T***'],
    ['C. M. I. TESTESCU', 'Dotare spatiu Testescu, etapa I', 'T***, etapa I'],
    ['CABINET VETERINAR-CHIRURG QAB', 'Dotare cabinet Qab', 'cabinet Q***'],
    ['CMI DR. QAB TESTESCU', 'Dotare cabinet Dr. Qab', 'Dr. Q***'],
    ['CMI QAB TESTESCU', 'Dotare cabinet Qab T.', 'cabinet Q*** T.'],
    ['CMI QAB XIW', 'Dotare cabinet Dr. Qab', 'Dr. Q***'],
    // Another spelling: with or without the Romanian letters, a hyphen, capitals, the other order.
    ['CABINET MEDICAL SUTESCU-QARBIN', 'Dotare cabinet Șuțescu Qarbin', 'Ș*** Q***'],
    ['CMI ȘUTESCU QAB', 'Dotare CMI QAB SUTESCU', 'CMI Q*** S***'],
    // The abbreviation written with spaces says what the other word is, too.
    ['C M I EXPERT QXZ PFA', 'Proiect Qxz', 'Proiect Q***'],
    // Its short words are hidden beside its other words, and nowhere else.
    ['TESTESCU QO QAB PFA', 'Dotare spatiu Testescu Qo Qab', 'spatiu T*** Q*** Q***'],
    ['CMI DR. QARBIN QO', 'Dotare cabinet Dr. Qarbin Qo', 'Dr. Q*** Q***'],
    ['CMI QO XI', 'Dotare CMI Dr. Qo', 'Dr. Q***'],
    ['QO XI PFA', 'Dotare Xi Qo', 'Dotare X*** Q***'],
    ['QO XI PFA', 'Dotare qo xi', 'Dotare q*** x***'],
    ['CMI QASTOR DE QO', 'Dotare CMI Qastor de Qo', 'CMI Q*** de Q***'],
    ['CMI QO', 'Dotare CMI Qo', 'CMI Q***'],
    ['CMI QO', 'Dotare CMI qo', 'CMI q***'],
    ['QASTOR-QO PFA', 'Ferma Qastor-qo', 'Ferma Q***'],
    ['QO-QASTOR PFA', 'Ferma qo-Qastor', 'Ferma q***'],
    ['QO PFA', 'Dotare PFA qo', 'PFA q***'],
    ['QO XI PFA', 'Dotare PFA Qo Z. Xi', 'PFA Q*** Z. X***'],
    [
      'TESTESCU A. QARBIN PFA',
      'Modernizare a fermei Testescu Qarbin, etapa I',
      'a fermei T*** Q***, etapa I',
    ],
    [
      'TESTESCU I. QARBIN PFA',
      'Dezvoltare ferma Testescu Qarbin, etapa I',
      'ferma T*** Q***, etapa I',
    ],
    ['CMI QARBIN E', 'Dotare CMI Qarbin, corp E', 'CMI Q***, corp E'],
    ['QARBIN LA PFA', 'Dotare Qarbin la ferma', 'Dotare Q*** la ferma'],
    // Only a hyphen or an apostrophe joins the parts of a word.
    ['CMI DR. QARBIN', 'Dotare Cabinet Qarbin/Qastor/Qopa', 'Cabinet Q***/Q***/Q***'],
    ['TESTESCU QARBIN PFA', 'Testescu/2022/Qarbin utilaje', 'T***/2022/Q*** utilaje'],
    // The parts of one word show one letter, as the word does in the name.
    ['QASTOR-XIW QARBIN PFA', 'Ferma Qastor-Xiw Qarbin', 'Ferma Q*** Q***'],
    // Only short words: hidden like any other.
    ['CMI QAB XIW', 'Dotare cabinet Qab Xiw', 'cabinet Q*** X***'],
    ['C.M.I. QAB XIW', 'Dotare C.M.I. Qab Xiw, etapa I', 'C.M.I. Q*** X***, etapa I'],
    ['CABINET MEDICAL DE FAMILIE QAB XIW', 'Medicina de familie Qab Xiw', 'de familie Q*** X***'],
    // A sole trader with an initial, whose title leaves it out.
    ['TESTESCU A QAB PFA', 'Dotare spatiu Testescu Qab', 'spatiu T*** Q***'],
    ['TESTESCU A QAB PFA', 'Testescu pentru Qab', 'pentru Q***'],
    // A part of a compound name, with an initial between.
    ['QARBIN TESTESCU A QAB PFA', 'Dotare spatiu Testescu A Qab', 'spatiu T*** A*** Q***'],
  ])('hides the person of %s in the title "%s"', async (name, title, end) => {
    const [, served] = await servedTitle(name, title);
    expect(served?.endsWith(end)).toBe(true);
    expect(served).not.toMatch(/Testescu|Qarbin|Testa\b|Qab|Xiw|[SȘ]u[tț]escu/iu);
  });

  describe('the place of a word in a title', () => {
    const PLACE = { countyName: 'QLUJ', localityName: 'MUNICIPIUL QLUJ-NAPOTA' };
    const title = async (name: string, contractTitle: string, place: object = PLACE) => {
      const row = { beneficiaryCui: PERSON, beneficiaryName: name, contractTitle, ...place };
      const repo = maskedPnrrRepo(
        answering({ getProject: async () => ok({ ...row, beneficiaryType: 'Cabinet Privat' }) }),
        forms().repo
      );
      const served = (await repo.getProject('p1'))._unsafeUnwrap();
      // The type is no title: the place of a word in it says nothing.
      expect(served?.beneficiaryType).toBe('Cabinet Privat');
      return served?.contractTitle;
    };

    it.each([
      // One marker, or two.
      ['CMI DR QASTOR ANA digitalizare', 'CMI DR Q*** A*** digitalizare'],
      ['Dotare CMI Qastor Elena și CMI Qarbin', 'Dotare CMI Q*** E*** și CMI Q***'],
      ['MODERNIZAREA CABINETELOR DR. QARBIN SI DR. QOPA', 'DR. Q*** SI DR. Q***'],
      ['CABINET MEDICAL Q.T. QARBIN - TESTA ȘI DR. QOPA X. QASTOR-QU', 'ȘI DR. Q*** X. Q***-QU'],
      ['ACHIZIȚIE ECHIPAMENTE MEDICALE DR QOP', 'MEDICALE DR Q***'],
      // The marker in any case and form, and against the name.
      ['Renovare cabinet medical în sat, dr.Qastor Elena', 'în sat, dr.Q*** E***'],
      ['Reabilitarea cabinetelor dr Qarbin si dr Qastor din Qurtea', 'dr Q*** din Qurtea'],
      ['Dotarea cabinetului Qastor', 'cabinetului Q***'],
      ['Dotare C.M.I. Qastor', 'C.M.I. Q***'],
      ['Dotare C M I Qastor', 'C M I Q***'],
      // What a practice is stands between.
      ['Dotare cabinet medical individual de familie', 'cabinet medical individual de familie'],
      ['Dotare cabinet medical individual Qastor', 'medical individual Q***'],
      ['Dotare cabinet stomatologic Dr. Qastor', 'cabinet stomatologic Dr. Q***'],
      // It ends at a comma, a bracket, a joining word in any case, and after four words.
      ['Dotare cabinet Qastor, Etapa Finala', 'cabinet Q***, Etapa Finala'],
      ['Dotare cabinet Qastor (Etapa Finala)', 'cabinet Q*** (Etapa Finala)'],
      ['DOTARE CMI QASTOR CU ECHIPAMENTE MEDICALE', 'CMI Q*** CU ECHIPAMENTE MEDICALE'],
      ['DOTARE CMI QASTOR PRIN ACHIZITIE', 'CMI Q*** PRIN ACHIZITIE'],
      ['DOTARE CMI QASTOR ELENA ANA MARIA ECHIPAMENTE', 'Q*** E*** A*** M*** ECHIPAMENTE'],
    ])('hides it after its marker: "%s"', async (text, end) => {
      expect((await title('CMI DR. QARBIN TESTA', text))?.endsWith(end)).toBe(true);
    });

    it.each([
      'Dotare cabinet - PNRR',
      'Dotare cabinet Qluj',
      'RENOVARE CABINET MEDICAL QLUJ-NAPOTA',
      'Dotare spatiu medical Qastor',
      'Modernizare spital Qastor, etapa II',
    ])('leaves "%s" as it is: the row\'s own place, the programme, or no marker', async (text) => {
      expect(await title('CMI DR. QARBIN TESTA', text)).toBe(text);
    });

    it.each([
      ...['CMI', 'Dr', 'doctor'],
      ...['cabinet', 'cabinetul', 'cabinetului', 'cabinete', 'cabinetele', 'cabinetelor'],
    ])('knows the marker "%s"', async (marker) => {
      expect(await title('CMI QARBIN', `Dotare ${marker} Qastor`)).toBe(`Dotare ${marker} Q***`);
    });

    it('needs no word of a practice in the name, and hides a word that the name does not have', async () => {
      expect(await title('QADU I. DANA', 'Cabinet Qadu')).toBe('Cabinet Q***');
      expect(await title('CMI QAB XIW', 'Cabinet Qastor')).toBe('Cabinet Q***');
      expect(await title('CABINET MEDICAL INDIVIDUAL', 'Cabinet Qastor')).toBe('Cabinet Q***');
    });

    it('hides the same words in a row whose type says a person too', async () => {
      const contractTitle = 'DOTARE CMI QASTOR ELENA ANA MARIA ECHIPAMENTE';
      const row = {
        beneficiaryCui: PERSON,
        beneficiaryName: 'CMI QARBIN',
        ...PLACE,
        contractTitle,
      };
      const typed = [null, 'PF', 'PFA'].map((beneficiaryType) => ({ ...row, beneficiaryType }));
      const repo = maskedPnrrRepo(
        answering({ listProjects: async () => ok(page(typed)) }),
        forms().repo
      );
      const read = (await repo.listProjects(NO_FILTER, NO_PAGE))._unsafeUnwrap();
      expect(new Set(read.items.map((item) => item.contractTitle))).toEqual(
        new Set(['DOTARE CMI Q*** E*** A*** M*** ECHIPAMENTE'])
      );
    });

    it('does not need a place, and leaves the title of a company alone', async () => {
      const none = { countyName: null, localityName: null };
      expect(await title('CMI QARBIN', 'Dotare cabinet Qluj', none)).toBe('Dotare cabinet Q***');
      const row = {
        beneficiaryCui: COMPANY,
        beneficiaryName: COMPANY_NAME,
        beneficiaryType: 'SRL',
      };
      const company = { ...row, contractTitle: 'Dotare cabinet Dr. Qastor' };
      const repo = maskedPnrrRepo(answering({ getProject: async () => ok(company) }), forms().repo);
      expect((await repo.getProject('p1'))._unsafeUnwrap()).toEqual(company);
    });
  });

  it('leaves one word of a sole trader alone, as before: it can be an ordinary word', async () => {
    for (const [name, title] of [
      ['TESTESCU QARBIN PFA', 'Drumul Qarbin'],
      // Also beside an initial of the name, and beside a word that only joins others.
      ['QARBIN A PFA', 'Reabilitare drum in Qarbin'],
      ['QARBIN A. PFA', 'Reabilitare drum in Qarbin'],
      ['TESTESCU QARBIN CASA DIN VALE II', 'Modernizare drum din vale'],
      ['TESTESCU VALE DE MUNTE PFA', 'Drum vale de munte'],
    ] as const) {
      expect((await servedTitle(name, title))[1]).toBe(title);
    }
  });

  it('leaves a title that does not repeat the name, and one that repeats a single word of it', async () => {
    const titles = [
      'Lucrări în zona centrală, etapa II',
      // One word of a longer name says nothing: it can be a place or a common word.
      'Împădurire în pădurea FICTIV',
      null,
    ];
    const rows = titles.map((contractTitle) => ({
      beneficiaryCui: PERSON,
      beneficiaryName: 'Testescu Fictiv Altcineva PFA',
      beneficiaryType: null,
      contractTitle,
    }));
    const repo = maskedPnrrRepo(
      answering({
        listProjects: async () => ok(page(rows)),
        listCommitments: async () => ok(page(rows)),
      }),
      forms().repo
    );
    const served = page(rows.map((row) => ({ ...row, beneficiaryName: 'T*** F*** A*** PFA' })));
    expect((await repo.listProjects(NO_FILTER, NO_PAGE))._unsafeUnwrap()).toEqual(served);
    expect((await repo.listCommitments(NO_FILTER, NO_PAGE))._unsafeUnwrap()).toEqual(served);
  });

  it('hides a name of only short words that a title repeats', async () => {
    const row = {
      beneficiaryCui: PERSON,
      beneficiaryName: 'QAB XIW PFA',
      beneficiaryType: null,
      contractTitle: 'Lucrări pentru Xiw QAB, în zona ABC',
    };
    const partial = { ...row, contractTitle: 'Lucrări în zona QAB' };
    const repo = maskedPnrrRepo(
      answering({
        listProjects: async () => ok(page([row, partial])),
        getCommitment: async () => ok(row),
      }),
      forms().repo
    );
    const hidden = {
      beneficiaryName: 'Q*** X*** PFA',
      contractTitle: 'Lucrări pentru X*** Q***, în zona ABC',
    };
    expect((await repo.listProjects(NO_FILTER, NO_PAGE))._unsafeUnwrap()).toEqual(
      page([
        { ...row, ...hidden },
        { ...partial, beneficiaryName: 'Q*** X*** PFA' },
      ])
    );
    expect((await repo.getCommitment('c1'))._unsafeUnwrap()).toEqual({ ...row, ...hidden });
  });

  describe('the title of a beneficiary without a code', () => {
    const row = {
      projectKey: 'p1',
      sourceObservationId: 'obs-1',
      beneficiaryCui: null as string | null,
      beneficiaryName: 'Testescu Fictiv' as string | null,
      beneficiaryType: 'Persoană fizică' as string | null,
      contractTitle: 'Panouri pentru o locuință' as string | null,
      contractTitleWithheld: null,
      totalValueRon: '10400.25',
      commitmentDate: '2026-02-03',
      countyName: 'BUZAU',
      localityName: 'Localitate',
    };
    /** The row through every read that serves a title. */
    const served = async (over: Partial<typeof row>) => {
      const one = { ...row, ...over };
      const repo = maskedPnrrRepo(
        answering({
          listProjects: async () => ok(page([one])),
          getProject: async () => ok(one),
          getProjectHistory: async () => ok([one]),
          listCommitments: async () => ok(page([one])),
          getCommitment: async () => ok(one),
          getDashboardSnapshot: async () =>
            ok({ kind: 'snapshot', snapshot: { observations: [one] } }),
        }),
        forms().repo
      );
      const snapshot = (await repo.getDashboardSnapshot())._unsafeUnwrap();
      return [
        (await repo.listProjects(NO_FILTER, NO_PAGE))._unsafeUnwrap().items[0],
        (await repo.getProject('p1'))._unsafeUnwrap(),
        (await repo.getProjectHistory('p1'))._unsafeUnwrap()[0],
        (await repo.listCommitments(NO_FILTER, NO_PAGE))._unsafeUnwrap().items[0],
        (await repo.getCommitment('c1'))._unsafeUnwrap(),
        snapshot.kind === 'snapshot' ? snapshot.snapshot.observations[0] : null,
      ];
    };

    it.each([
      ['a title that does not repeat the name', {}],
      ['a title that repeats one word of it', { contractTitle: 'Panouri Testescu' }],
      ['a row without a type', { beneficiaryType: null }],
    ])('is withheld with its reason, and nothing else of the row changes: %s', async (_, over) => {
      const rows = await served(over);
      expect(rows).toHaveLength(6);
      for (const one of rows)
        expect(one).toMatchObject({
          ...row,
          ...over,
          beneficiaryName: 'T*** F***',
          contractTitle: null,
          contractTitleWithheld: 'privacy',
        });
    });

    it.each([
      ['no title in the source', { contractTitle: null }],
      ['an empty title in the source', { contractTitle: '' }],
      ['an organization by its type', { beneficiaryType: 'UAT' }],
      ['an organization by its name', { beneficiaryName: 'Asociatia Exemplu' }],
      ['no name and no type in the source', { beneficiaryName: null, beneficiaryType: null }],
      ['a company with a code', { beneficiaryCui: COMPANY, beneficiaryName: COMPANY_NAME }],
      ['a sole trader with a code', { beneficiaryCui: PERSON, beneficiaryName: NAME }],
    ])('is served without a reason: %s', async (_, over) => {
      const { contractTitle } = { ...row, ...over };
      for (const one of await served(over))
        expect(one).toMatchObject({ contractTitle, contractTitleWithheld: null });
    });

    const NAMING = 'Panouri pentru persoana fizica Testescu Fictiv';

    it.each([
      ['an organization by its name', { beneficiaryName: 'Asociatia Exemplu' }],
      ['an organization by its type', { beneficiaryName: 'Exemplu', beneficiaryType: 'UAT' }],
      ['no name and no type', { beneficiaryName: null, beneficiaryType: null }],
    ])('is withheld when it goes on to name a person: %s', async (_, over) => {
      for (const one of await served({ ...over, contractTitle: NAMING }))
        expect(one).toMatchObject({
          ...row,
          ...over,
          contractTitle: null,
          contractTitleWithheld: 'privacy',
        });
    });

    it.each([
      [
        'a kind of persons',
        { beneficiaryName: 'Asociatia Exemplu' },
        'Panouri pentru persoane fizice',
      ],
      ['a row with a code', { beneficiaryCui: COMPANY, beneficiaryName: COMPANY_NAME }, NAMING],
    ])('is served otherwise: %s', async (_, over, contractTitle) => {
      for (const one of await served({ ...over, contractTitle }))
        expect(one).toMatchObject({ contractTitle, contractTitleWithheld: null });
    });

    it('is no title at all when the forms cannot be read', async () => {
      const repo = maskedPnrrRepo(
        answering({ listProjects: async () => ok(page([{ ...row, beneficiaryCui: PERSON }])) }),
        forms('fails').repo
      );
      expect((await repo.listProjects(NO_FILTER, NO_PAGE)).isErr()).toBe(true);
    });
  });

  it('one record and its history', async () => {
    const project = { projectKey: 'p1', beneficiaryCui: PERSON, beneficiaryName: NAME };
    const repo = maskedPnrrRepo(
      answering({
        getProject: async () => ok(project),
        getProjectHistory: async () => ok([project, { ...project, beneficiaryName: 'Testescu' }]),
        getCommitment: async () => ok({ beneficiaryCui: PERSON, beneficiaryName: NAME }),
        getEntity: async () => ok({ cui: PERSON, name: NAME, nameSource: 'anaf' }),
      }),
      forms().repo
    );
    expect((await repo.getProject('p1'))._unsafeUnwrap()).toMatchObject({
      beneficiaryName: MASKED,
    });
    expect(
      (await repo.getProjectHistory('p1'))._unsafeUnwrap().map((row) => row.beneficiaryName)
    ).toEqual([MASKED, 'T***']);
    expect((await repo.getCommitment('c1'))._unsafeUnwrap()).toMatchObject({
      beneficiaryName: MASKED,
    });
    expect((await repo.getEntity(PERSON))._unsafeUnwrap()).toEqual({
      cui: PERSON,
      name: MASKED,
      nameSource: 'anaf',
    });
  });

  it('an acquisition with its announcement and contractors, each by its own code', async () => {
    const f = forms();
    const repo = maskedPnrrRepo(
      answering({
        getAcquisition: async () =>
          ok({
            acquisition: { beneficiaryCui: COMPANY, beneficiaryName: COMPANY_NAME },
            announcement: { applicantCui: PERSON, applicantName: NAME, projectName: 'Proiect' },
            lots: [{ lotKey: 'l1' }],
            contractors: [
              { contractorCui: PERSON, contractorName: 'Testescu Fictiv' },
              { contractorCui: null, contractorName: 'FOREIGN LTD' },
            ],
          }),
      }),
      f.repo
    );
    expect((await repo.getAcquisition('a1'))._unsafeUnwrap()).toEqual({
      acquisition: { beneficiaryCui: COMPANY, beneficiaryName: COMPANY_NAME },
      announcement: { applicantCui: PERSON, applicantName: MASKED, projectName: 'Proiect' },
      lots: [{ lotKey: 'l1' }],
      contractors: [
        { contractorCui: PERSON, contractorName: 'T*** F***' },
        { contractorCui: null, contractorName: 'FOREIGN LTD' },
      ],
    });
    expect(f.asked).toHaveLength(1);
  });

  it('the contractors of a ranking and of a batch of acquisitions', async () => {
    const repo = maskedPnrrRepo(
      answering({
        rankContractors: async () => ok(both('contractorCui', 'contractorName')),
        contractorsForAcquisitions: async () =>
          ok(new Map([['a1', both('contractorCui', 'contractorName')]])),
      }),
      forms().repo
    );
    expect((await repo.rankContractors(NO_FILTER, 'value', 10))._unsafeUnwrap()).toEqual(
      servedBoth('contractorCui', 'contractorName')
    );
    expect((await repo.contractorsForAcquisitions(['a1']))._unsafeUnwrap().get('a1')).toEqual(
      servedBoth('contractorCui', 'contractorName')
    );
  });

  it('the hits of an entity or contractor resolve, and no other dimension', async () => {
    const hits = (dim: string) => [
      { dim, value: PERSON, label: NAME, score: 0.9 },
      { dim, value: COMPANY, label: COMPANY_NAME, score: 0.8 },
    ];
    const f = forms();
    const repo = maskedPnrrRepo(
      answering({ resolveDimension: async () => ok(hits('entity')) }),
      f.repo
    );
    expect((await repo.resolveDimension('entity', 'testescu', 5))._unsafeUnwrap()).toEqual([
      { dim: 'entity', value: PERSON, label: MASKED, score: 0.9 },
      { dim: 'entity', value: COMPANY, label: COMPANY_NAME, score: 0.8 },
    ]);
    expect(f.asked).toEqual([[PERSON, COMPANY]]);

    const contractors = maskedPnrrRepo(
      answering({ resolveDimension: async () => ok(hits('contractor')) }),
      forms().repo
    );
    expect(
      (await contractors.resolveDimension('contractor', 'x', 5))._unsafeUnwrap()[0]?.label
    ).toBe(MASKED);

    // A component's value is a component code, never a company code.
    const g = forms();
    const components = maskedPnrrRepo(
      answering({ resolveDimension: async () => ok(hits('component')) }),
      g.repo
    );
    expect((await components.resolveDimension('component', 'x', 5))._unsafeUnwrap()).toEqual(
      hits('component')
    );
    expect(g.asked).toEqual([]);
  });

  it('the code as the label when the mask leaves nothing of a resolve hit', async () => {
    const repo = maskedPnrrRepo(
      answering({
        resolveDimension: async () =>
          ok([{ dim: 'entity', value: PERSON, label: '12345', score: null }]),
      }),
      forms().repo
    );
    expect((await repo.resolveDimension('entity', '1', 5))._unsafeUnwrap()[0]?.label).toBe(PERSON);
  });

  it('gives the error, and no name, when the forms cannot be read', async () => {
    const repo = maskedPnrrRepo(
      answering({
        listPayments: async () => ok(page(both('beneficiaryCui', 'beneficiaryName'))),
        resolveDimension: async () => ok([{ dim: 'entity', value: PERSON, label: NAME }]),
      }),
      forms('fails').repo
    );
    const payments = await repo.listPayments(NO_FILTER, NO_PAGE);
    expect(payments.isErr()).toBe(true);
    expect(JSON.stringify(payments)).not.toContain('TESTESCU');
    expect((await repo.resolveDimension('entity', 't', 5)).isErr()).toBe(true);
  });

  it('gives the repository error as it is, and an answer without a code without reading', async () => {
    const f = forms();
    const failure: Result<never, ApiError> = err(serviceUnavailable('down'));
    const overview = { meta: { releaseId: 'r1' }, program: { projectCount: 3 } };
    const repo = maskedPnrrRepo(
      answering({
        listPayments: async () => failure,
        getOverview: async () => ok(overview),
        listComponents: async () => ok([{ componentCode: 'C1', componentName: 'Apa' }]),
      }),
      f.repo
    );
    expect((await repo.listPayments(NO_FILTER, NO_PAGE)).isErr()).toBe(true);
    expect((await repo.getOverview({} as never))._unsafeUnwrap()).toBe(overview);
    expect((await repo.listComponents())._unsafeUnwrap()).toEqual([
      { componentCode: 'C1', componentName: 'Apa' },
    ]);
    expect(f.asked).toEqual([]);
  });
});

describe('the name fields of the PNRR answers', () => {
  /** Fields that name something other than a party with a code. */
  const NOT_A_PARTY_NAME = new Set([
    'callName',
    'componentName',
    'countyName',
    'endpointName',
    'fileName',
    'localityName',
    'measureName',
    'projectName',
    'resourceName',
    // An institution of the programme, served with no code of its own.
    'responsibleInstitutionName',
  ]);

  /** Every label and title of the answers, by type, with what it names. */
  const LABELS_AND_TITLES: Readonly<Record<string, string>> = {
    'PnrrResolveHit.label':
      'a party for the entity and contractor dimensions: masked in resolveDimension',
    'PnrrProjectFacetValue.label': 'a component, a measure, a status or a county',
    'PnrrPaymentAggRow.label': 'a component, a measure, a county or a year',
    'PnrrFundingCall.title': 'the title of a funding call',
    'PnrrCommitment.contractTitle':
      'the title of a financing contract (free text): a repeated beneficiary name is masked',
    'PnrrProject.contractTitle':
      'the title of a financing contract (free text): a repeated beneficiary name is masked',
    'PnrrProject.timelineLabel': 'a step of the project timeline',
    'PnrrPlaceProfile.sourceLocalityLabelValue': 'always null',
    'PnrrPlaceSummary.sourceLocalityLabelValue': 'always null',
  };

  it('are each a party name masked by the code beside it, or declared as something else', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../../src/modules/pnrr/core/types.ts', import.meta.url)),
      'utf8'
    );
    const unclassified: string[] = [];
    const labels: string[] = [];
    for (const block of source.split(/^export interface /mu).slice(1)) {
      const type = /^\w+/u.exec(block)?.[0] ?? '';
      const body = block.slice(0, block.indexOf('\n}'));
      const fields = [...body.matchAll(/readonly (\w+)\??:/gu)].map((match) => match[1] ?? '');
      for (const field of fields) {
        if (/^(label|title)$|(Label|Title|LabelValue)$/u.test(field)) {
          labels.push(`${type}.${field}`);
          continue;
        }
        if (!/^name$|Name$/u.test(field) || NOT_A_PARTY_NAME.has(field)) continue;
        const pair = PNRR_NAME_PAIRS.find((candidate) => candidate.name === field);
        if (pair === undefined || !fields.includes(pair.code)) {
          unclassified.push(`${type}.${field}`);
        }
      }
    }
    expect(unclassified).toEqual([]);
    // A label or a title added to an answer has to be placed in the list first.
    expect(labels.sort()).toEqual(Object.keys(LABELS_AND_TITLES).sort());
    expect(PNRR_NAME_PAIRS).toEqual([
      { code: 'cui', name: 'name' },
      { code: 'beneficiaryCui', name: 'beneficiaryName' },
      { code: 'applicantCui', name: 'applicantName' },
      { code: 'contractorCui', name: 'contractorName' },
    ]);
  });
});

describe('the PNRR module', () => {
  it('builds its repository once, and only wrapped', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../../src/modules/pnrr/index.ts', import.meta.url)),
      'utf8'
    );
    expect(source.match(/makePnrrRepo\(/gu)).toHaveLength(1);
    expect(source.replace(/\s+/gu, ' ')).toContain(
      'const repo = maskedPnrrRepo( makePnrrRepo(deps.db, deps.exchangeRates), deps.naturalPersonForms, () => nextTurn() );'
    );
  });
});
