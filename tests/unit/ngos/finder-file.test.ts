import { describe, expect, it } from 'vitest';

import { ngoFinderFile } from '@/modules/ngos/core/finder-file.js';
import {
  NGO_FINDER_WORDS,
  type NgoFinderQuestion,
  type NgoFinderRow,
} from '@/modules/ngos/core/finder.js';

const edition = {
  outOfFocusCount: 7,
  loadedYears: [2025, 2024, 2023],
  snapshot: {
    id: 'edition-2',
    sourceDeclaredDate: '2026-11-01',
    importedAt: '2026-11-03T08:00:00Z',
    capturedAt: '2026-11-02T08:00:00Z',
    refreshOverdue: false,
    acceptedAt: null,
    recordCount: 5,
    isCurrent: true,
    sourceUrl: 'https://rnong.just.ro/registru-ong',
    coverageBasis: 'provided_artifact',
    nationalCompleteness: 'unverified',
  },
};
const row: NgoFinderRow = {
  id: 'org-1',
  sortNumber: 1,
  registryNumber: '1/A/2001',
  registrationDate: '2001-02-03',
  name: 'ASOCIAȚIA "UNU", CLUJ',
  nameWithheld: false,
  category: 'association',
  status: 'Inregistrat',
  publicUtility: false,
  countyCode: 'CJ',
  county: 'CLUJ',
  locality: 'Cluj-Napoca',
  cui: '1000001',
  entryCount: 1,
  conflicts: [],
  statementState: 'filed',
  income: [
    { fiscalYear: 2025, amount: '-1200', suspected: false, sourceUrl: null, sourceRowNumber: 3 },
    { fiscalYear: 2024, amount: '0', suspected: true, sourceUrl: null, sourceRowNumber: 4 },
    { fiscalYear: 2019, amount: null, suspected: null, sourceUrl: null, sourceRowNumber: 5 },
  ],
  incomeTrend: 'falling',
  activity: 'probably_active',
  activityReason: null,
  signals: [
    ['registry_status', 'registered', null, 'ngo_register'] as const,
    ['statement', 'income_negative', 2025, 'finance_ministry'] as const,
    ['statement', 'income_flagged', 2024, 'finance_ministry'] as const,
    ['tax_registration', 'tax_active', null, 'tax_office'] as const,
  ].map(([kind, value, fiscalYear, source]) => ({
    kind,
    value,
    fiscalYear,
    source,
    asOf: kind === 'tax_registration' ? '2026-11-05' : null,
    sourceUrl: null,
  })),
  relation: null,
  outOfFocus: null,
};
const PLAIN = { includeNotes: false, exportedOn: '2027-01-05' };
const WITH_NOTES = { ...PLAIN, includeNotes: true };
const asked = { filter: {}, includeNeighbours: false, hideOutOfFocus: false };
const HEADER =
  'Număr în registru,Data în registru,Denumire,Formă,Stare în registru,Utilitate publică,Județ,Localitate,CIF,Câmpuri cu valori diferite,Activitate,Motiv,Situații financiare,An 1,Venituri 1 (lei),Verificare 1,An 2,Venituri 2 (lei),Verificare 2,An 3,Venituri 3 (lei),Verificare 3,Tendința veniturilor,Starea la ANAF,La data,Grup (după tip sau nume)';
const lines = (rows: readonly NgoFinderRow[], question: NgoFinderQuestion = asked) =>
  ngoFinderFile({ rows, ...edition }, { ...question, ...PLAIN }).split('\r\n');
const linesWithNotes = (rows: readonly NgoFinderRow[], question: NgoFinderQuestion = asked) =>
  ngoFinderFile({ rows, ...edition }, { ...question, ...WITH_NOTES }).split('\r\n');

describe('the file of the NGO finder', () => {
  it('begins with the names of its columns', () => {
    expect(lines([])).toEqual([`\uFEFF${HEADER}`, '']);
  });

  it('says first, with notes, what was asked, when and from which sources', () => {
    expect(linesWithNotes([])).toEqual([
      '\uFEFF# Organizații din Registrul național ONG, listă filtrată pe transparenta.eu',
      '# Filtre: niciunul',
      '# Exportat la 2027-01-05; organizații în fișier: 0',
      '# Registrul național ONG (Ministerul Justiției): exportul din 2026-11-02, https://rnong.just.ro/registru-ong',
      '# Situații financiare (Ministerul Finanțelor): pentru fiecare organizație, cele mai noi trei pe care le avem, cu anul lângă sumă. Pot fi mai vechi decât ultimii ani încărcați (2025, 2024, 2023) și pot avea goluri între ani.',
      '# „nu avem” la situații financiare: lipsesc din fișierele încărcate, sunt reținute fiindcă două copii oficiale diferă, sau CIF-ul a fost legat după ultima încărcare. Nu înseamnă că organizația nu le-a depus.',
      '# Starea fiscală: ANAF; data este pe fiecare rând',
      '# Veniturile sunt în lei, neajustate cu inflația. O celulă goală înseamnă necunoscut, nu zero.',
      '# Tendința compară anii 2025, 2024 și 2023, dacă îi avem pe toți. O celulă goală înseamnă fără tendință, nu venituri constante.',
      HEADER,
      '',
    ]);
    expect(linesWithNotes([row]).slice(-2)).toEqual(lines([row]).slice(-2));
  });

  it("repeats the visitor's filters, each on the one line", () => {
    const filter = {
      name: { contains: 'Șansă\n,=1+1' },
      registryNumber: { eq: '1/A/2001' },
      cui: { eq: 'RO1000001' },
      countyCode: { eq: 'CJ' },
      locality: { contains: 'Huedin' },
      category: { eq: 'foundation' },
      status: { in: ['Radiat', 'Dizolvata'] },
      publicUtility: { eq: false },
      income: { gte: '0', lte: '10000' },
      incomeTrend: { eq: 'mixed' },
      activity: { in: ['active', 'probably_active'] },
    };
    expect(linesWithNotes([], { ...asked, filter, includeNeighbours: true })[1]).toBe(
      '# Filtre: denumire: Șansă 1 1; număr în registru: 1/A/2001; CIF: RO1000001; județ: CJ și județele vecine; localitate: Huedin; formă: Fundație; stare în registru: Radiat sau Dizolvata; utilitate publică: nu; venituri: de la 0 lei până la 10000 lei; tendința veniturilor: fără o direcție clară; activitate: Activă sau Probabil activă'
    );
    const upTo = { ...asked, filter: { income: { lte: '-1' } } };
    expect(linesWithNotes([], upTo)[1]).toBe('# Filtre: venituri: până la -1 lei');
  });

  it('says when the register already has a newer edition', () => {
    const older = { ...edition, snapshot: { ...edition.snapshot, isCurrent: false } };
    const text = ngoFinderFile({ rows: [], ...older }, { ...asked, ...WITH_NOTES }).split('\r\n');
    expect(text[4]).toBe(
      '# Registrul are deja un export mai nou; acest fișier încă nu îl folosește.'
    );
    expect(text).toHaveLength(linesWithNotes([]).length + 1);
  });

  it('writes one line per organization, a negative income as a number', () => {
    const cells =
      '2001-02-03,"ASOCIAȚIA ""UNU"", CLUJ",Asociație,Inregistrat,nu,CLUJ,Cluj-Napoca,1000001,,Probabil activă,,da,2025,-1200,,2024,0,de verificat,2019,,neevaluat,în scădere,activă,2026-11-05,';
    expect(lines([row, { ...row, registryNumber: '2/A/2001' }]).slice(1)).toEqual([
      `1/A/2001,${cells}`,
      `2/A/2001,${cells}`,
      '',
    ]);
  });

  it("has a column for the user's own list only with one, in the user's labels", () => {
    const listed = (relation: NgoFinderRow['relation']) => ({ ...row, relation });
    const rows = [listed('group_1'), listed('group_2'), listed('none')];
    const listFile = { ...asked, ...PLAIN, ownListLabels: ['=membru, vechi', 'rețea'] };
    const text = ngoFinderFile({ rows, ...edition }, listFile).split('\r\n');
    const cells = (lines([row])[1] ?? '').replace(/,$/u, '');
    expect(text).toEqual([
      `\uFEFF${HEADER.replace(',Grup', ',Relația cu lista mea,Grup')}`,
      `${cells},"'=membru, vechi",`,
      `${cells},rețea,`,
      `${cells},fără legătură,`,
      '',
    ]);
    const hidden = ngoFinderFile({ rows, ...edition }, { ...listFile, hideOutOfFocus: true });
    expect(hidden.split('\r\n').map((cell) => cell.split(',').at(-1))).toEqual([
      'Relația cu lista mea',
      ' vechi"',
      'rețea',
      'fără legătură',
      '',
    ]);
    const filter = { name: { contains: 'none' }, relation: { in: ['group_1', 'group_3', 'none'] } };
    const notes = ngoFinderFile({ rows, ...edition }, { ...listFile, ...WITH_NOTES, filter });
    expect(notes).toContain(
      '\r\n# Filtre: denumire: none; relația cu lista mea: membru vechi sau group 3 sau fără legătură\r\n'
    );
  });

  it('names the group of a marked row in the last column', () => {
    const marked = { ...row, outOfFocus: 'mutual_aid' as const };
    expect(lines([marked])[1]).toBe(`${lines([row])[1] ?? ''}ajutor reciproc`);
  });

  it('has no column for the groups when they are hidden, and the notes say how many', () => {
    const question = { ...asked, hideOutOfFocus: true };
    expect(lines([row], question)).toEqual([
      `\uFEFF${HEADER.replace(/,[^,]*$/u, '')}`,
      lines([row])[1]?.replace(/,$/u, ''),
      '',
    ]);
    const notes = linesWithNotes([row], question);
    expect(notes).toHaveLength(linesWithNotes([row]).length + 1);
    expect(notes[3]).toBe(
      '# Ascunse la cerere: 7 organizații care se potrivesc filtrelor, din șase grupuri stabilite după tip sau nume.'
    );
  });

  it('names a row without a published name in the words of the page', () => {
    const unnamed = { ...row, nameWithheld: true, name: '[neutral text of the data]' };
    expect(lines([unnamed])[1]).toMatch(
      /^1\/A\/2001,2001-02-03,Nume în curs de verificare,Asociație,/u
    );
  });

  it('leaves unknown cells empty and says where entries disagree', () => {
    const unclear: NgoFinderRow = {
      ...row,
      name: '=HYPERLINK("x")',
      registrationDate: null,
      status: null,
      publicUtility: null,
      locality: null,
      cui: null,
      conflicts: ['status', 'locality'],
      activity: 'unclear',
      activityReason: 'status_disagrees',
      statementState: 'no_approved_cui',
      income: [],
      incomeTrend: null,
      signals: row.signals.map((signal) => ({ ...signal, value: 'no_approved_cui', asOf: null })),
    };
    expect(lines([unclear])[1]).toBe(
      '1/A/2001,,"\'=HYPERLINK(""x"")",Asociație,,,CLUJ,,,"starea, localitatea",Neclară,Intrările organizației din registru au stări diferite.,fără CIF legat,,,,,,,,,,,fără CIF legat,,'
    );
  });

  it('has a Romanian text for every word of the finder', () => {
    const texts = [
      ...NGO_FINDER_WORDS.NgoFinderActivity.map((activity) => ({ activity })),
      ...NGO_FINDER_WORDS.NgoFinderReason.map((activityReason) => ({ activityReason })),
      ...NGO_FINDER_WORDS.NgoFinderTrend.map((incomeTrend) => ({ incomeTrend })),
      ...NGO_FINDER_WORDS.NgoFinderConflict.map((conflict) => ({ conflicts: [conflict] })),
      ...NGO_FINDER_WORDS.NgoFinderStatementState.map((statementState) => ({ statementState })),
      ...NGO_FINDER_WORDS.NgoFinderOutOfFocus.map((outOfFocus) => ({ outOfFocus })),
    ].map((change) => lines([{ ...row, ...change }])[1]);
    const words = Object.values(NGO_FINDER_WORDS).flat();
    const file = texts.join();
    expect(words.filter((word) => word.includes('_') && file.includes(word))).toEqual([]);
    expect(file).not.toContain('undefined');
  });
});
