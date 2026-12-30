import { CSV_UTF8_BOM, toCsvCell, toCsvRow } from '@/common/csv.js';

import {
  NGO_FINDER_WORDS,
  type NgoFinderList,
  type NgoFinderPage,
  type NgoFinderQuestion,
  type NgoFinderRow,
} from './finder.js';

import type { FieldFilter, FilterValue } from '@/modules/shared/index.js';

type Texts<K extends keyof typeof NGO_FINDER_WORDS> = Readonly<
  Record<(typeof NGO_FINDER_WORDS)[K][number], string>
>;

/** The website says the same words; a changed one is changed in both. */
const ACTIVITY: Texts<'NgoFinderActivity'> = {
  active: 'Activă',
  probably_active: 'Probabil activă',
  inactive: 'Inactivă',
  unclear: 'Neclară',
};
const REASON: Texts<'NgoFinderReason'> = {
  status_disagrees: 'Intrările organizației din registru au stări diferite.',
  status_not_recognised: 'Registrul folosește o stare pe care nu o recunoaștem.',
  no_approved_cui:
    'Nu am legat încă un CIF de această organizație, deci nu îi știm veniturile și starea la ANAF.',
  no_recent_statement: 'Nu avem situații financiare pentru ultimii doi ani.',
  income_not_usable: 'Veniturile sunt necompletate, neevaluate sau de verificat.',
  no_income: 'Situațiile financiare pe care le avem din ultimii doi ani nu au venituri peste zero.',
};
const TREND: Texts<'NgoFinderTrend'> = {
  rising: 'în creștere',
  falling: 'în scădere',
  mixed: 'fără o direcție clară',
};
const CONFLICT: Texts<'NgoFinderConflict'> = {
  registrationDate: 'data din registru',
  name: 'numele',
  category: 'forma',
  status: 'starea',
  publicUtility: 'utilitatea publică',
  county: 'județul',
  locality: 'localitatea',
};
const STATEMENTS: Texts<'NgoFinderStatementState'> = {
  filed: 'da',
  none_served: 'nu avem',
  no_approved_cui: 'fără CIF legat',
};
/** The registration words of the signals; the others are not in the file. */
const TAX: Readonly<Partial<Texts<'NgoFinderSignalValue'>>> = {
  tax_active: 'activă',
  tax_inactive: 'declarată inactivă',
  tax_winding_up_or_suspended: 'în lichidare sau suspendată',
  tax_not_registered: 'neînregistrată',
  tax_not_known: 'fără date',
  no_approved_cui: 'fără CIF legat',
};
/** The register's forms; one that is not here stands in the file as the list gives it. */
export const CATEGORY: Readonly<Record<string, string>> = {
  association: 'Asociație',
  foundation: 'Fundație',
  federation: 'Federație',
  religious_association: 'Asociație religioasă',
  foreign_legal_person: 'Persoană juridică străină',
};

const RELATIONS = NGO_FINDER_WORDS.NgoFinderRelation;
/** The user's label of the group; the groups go by place. */
const relationText = (relation: (typeof RELATIONS)[number], labels: readonly string[]): string =>
  relation === 'none' ? 'fără legătură' : (labels[RELATIONS.indexOf(relation)] ?? relation);

const INCOME_COLUMNS = [1, 2, 3];
const HEADER = [
  'Număr în registru',
  'Data în registru',
  'Denumire',
  'Formă',
  'Stare în registru',
  'Utilitate publică',
  'Județ',
  'Localitate',
  'CIF',
  'Câmpuri cu valori diferite',
  'Activitate',
  'Motiv',
  'Situații financiare',
  ...INCOME_COLUMNS.flatMap((n) => [
    `An ${String(n)}`,
    `Venituri ${String(n)} (lei)`,
    `Verificare ${String(n)}`,
  ]),
  'Tendința veniturilor',
  'Starea la ANAF',
  'La data',
];

const line = (row: NgoFinderRow): string => {
  const tax = row.signals.find(({ kind }) => kind === 'tax_registration');
  return [
    toCsvRow([
      row.registryNumber,
      row.registrationDate,
      row.nameWithheld ? 'Nume în curs de verificare' : row.name,
      row.category === null ? null : (CATEGORY[row.category] ?? row.category),
      row.status,
      row.publicUtility === null ? null : row.publicUtility ? 'da' : 'nu',
      row.county,
      row.locality,
      row.cui,
      row.conflicts.map((field) => CONFLICT[field]).join(', '),
      ACTIVITY[row.activity],
      row.activityReason === null ? null : REASON[row.activityReason],
      STATEMENTS[row.statementState],
    ]),
    ...INCOME_COLUMNS.map((n) => {
      const income = row.income[n - 1];
      if (income === undefined) return ',,';
      const check =
        income.suspected === null ? 'neevaluat' : income.suspected ? 'de verificat' : '';
      // The amount is a checked whole number: as text, a minus would be taken for a formula.
      return `${String(income.fiscalYear)},${income.amount ?? ''},${check}`;
    }),
    toCsvCell(row.incomeTrend === null ? null : TREND[row.incomeTrend]),
    toCsvRow([tax === undefined ? null : TAX[tax.value], tax?.asOf]),
  ].join(',');
};

/** The filters' names in the file, in the order of the list's own filter, and their words. */
const FILTERS: Readonly<
  Record<string, { readonly label: string; readonly words?: Readonly<Record<string, string>> }>
> = {
  name: { label: 'denumire' },
  registryNumber: { label: 'număr în registru' },
  cui: { label: 'CIF' },
  countyCode: { label: 'județ' },
  locality: { label: 'localitate' },
  category: { label: 'formă', words: CATEGORY },
  status: { label: 'stare în registru' },
  publicUtility: { label: 'utilitate publică', words: { true: 'da', false: 'nu' } },
  income: { label: 'venituri' },
  incomeTrend: { label: 'tendința veniturilor', words: TREND },
  activity: { label: 'activitate', words: ACTIVITY },
};
/** A visitor's word stays on its line and in its cell, and is never a formula. */
const plain = (value: string | number | boolean): string =>
  String(value)
    .replace(/[^\p{L}\p{M}\p{N}./-]+/gu, ' ')
    .trim();
/** The values of an operator; the finder's filter has no range objects. */
const valuesOf = (value: FilterValue): readonly (string | number | boolean)[] =>
  typeof value !== 'object' ? [value] : 'length' in value ? value : [];
const questionText = (
  { filter, includeNeighbours }: NgoFinderQuestion,
  labels: readonly string[]
): string => {
  const groups = Object.fromEntries(
    RELATIONS.map((relation) => [relation, plain(relationText(relation, labels))])
  );
  const filters = { ...FILTERS, relation: { label: 'relația cu lista mea', words: groups } };
  const parts = Object.entries(filters).flatMap(([field, { label, words = {} }]) => {
    const operators = filter[field];
    if (operators === undefined) return [];
    const text = (operator: string): string =>
      valuesOf((operators as FieldFilter)[operator] ?? [])
        .map((value) => words[String(value)] ?? plain(value))
        .join(' sau ');
    const values =
      field === 'income'
        ? [
            ['de la', text('gte')],
            ['până la', text('lte')],
          ]
            .filter(([, value]) => value !== '')
            .map(([from, value]) => `${String(from)} ${String(value)} lei`)
            .join(' ')
        : Object.keys(operators).map(text).join(' ');
    const near = field === 'countyCode' && includeNeighbours ? ' și județele vecine' : '';
    return [`${label}: ${values}${near}`];
  });
  return parts.length === 0 ? 'niciunul' : parts.join('; ');
};

/** The day by which the website names the register's edition. */
export const editionDay = ({ capturedAt }: NgoFinderPage['snapshot']): string =>
  capturedAt.slice(0, 10);

type FileList = Pick<NgoFinderList, 'rows' | 'loadedYears' | 'snapshot'>;
/** What the notes repeat of the request: the question as the visitor set it, and the day. */
export interface NgoFinderFileRequest {
  readonly question: NgoFinderQuestion;
  readonly exportedOn: string;
}
/** With them the file explains itself without the page; import programs do not expect them. */
const notes = (
  list: FileList,
  { question, exportedOn }: NgoFinderFileRequest,
  labels: readonly string[]
): string[] => {
  const years = list.loadedYears.map(String);
  return [
    '# Organizații din Registrul național ONG, listă filtrată pe transparenta.eu',
    `# Filtre: ${questionText(question, labels)}`,
    `# Exportat la ${exportedOn}; organizații în fișier: ${String(list.rows.length)}`,
    `# Registrul național ONG (Ministerul Justiției): exportul din ${editionDay(list.snapshot)}, ${list.snapshot.sourceUrl}`,
    ...(list.snapshot.isCurrent
      ? []
      : ['# Registrul are deja un export mai nou; acest fișier încă nu îl folosește.']),
    `# Situații financiare (Ministerul Finanțelor): pentru fiecare organizație, cele mai noi trei pe care le avem, cu anul lângă sumă. Pot fi mai vechi decât ultimii ani încărcați (${years.join(', ')}) și pot avea goluri între ani.`,
    '# „nu avem” la situații financiare: lipsesc din fișierele încărcate, sunt reținute fiindcă două copii oficiale diferă, sau CIF-ul a fost legat după ultima încărcare. Nu înseamnă că organizația nu le-a depus.',
    '# Starea fiscală: ANAF; data este pe fiecare rând',
    '# Veniturile sunt în lei, neajustate cu inflația. O celulă goală înseamnă necunoscut, nu zero.',
    `# Tendința compară anii ${years.slice(0, -1).join(', ')} și ${years.at(-1) ?? ''}, dacă îi avem pe toți. O celulă goală înseamnă fără tendință, nu venituri constante.`,
  ];
};

/** The whole CSV file of a filtered list, in Romanian. */
export const ngoFinderFile = (
  list: FileList,
  /** Null: the first line names the columns. Else the notes stand above it. */
  notesOn: NgoFinderFileRequest | null,
  /** The labels of the user's own list; without a list, the file has no column for it. */
  labels?: readonly string[]
): string => {
  const withList = (cells: string, cell: (given: readonly string[]) => string): string =>
    labels === undefined ? cells : `${cells},${toCsvCell(cell(labels))}`;
  return (
    CSV_UTF8_BOM +
    [
      ...(notesOn === null ? [] : notes(list, notesOn, labels ?? [])),
      withList(toCsvRow(HEADER), () => 'Relația cu lista mea'),
      ...list.rows.map((row) =>
        withList(line(row), (given) => relationText(row.relation ?? 'none', given))
      ),
      '',
    ].join('\r\n')
  );
};
