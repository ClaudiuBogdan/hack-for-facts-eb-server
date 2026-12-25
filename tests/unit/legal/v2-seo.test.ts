import { createHash } from 'node:crypto';

import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { CNP_PLACEHOLDER } from '@/common/privacy/cnp.js';
import { GIVEN_NAME_TOKENS, NAME_TOKENS } from '@/modules/legal/core/v2/seo-names.js';
import {
  INDEXING_OPEN_GROUPS,
  actIndexing,
  decideIndexing,
  decideSubject,
  holdsGivenNamePair,
  holdsPersonMarker,
  mastheadOf,
  mastheadSubtitle,
  servedSubject,
  type LegalActFelul,
  type Masthead,
  type SubjectBlock,
} from '@/modules/legal/core/v2/seo.js';
import { makeLegalResolvers } from '@/modules/legal/shell/graphql/resolvers.js';
import { databaseError } from '@/modules/shared/index.js';

import type { LegalActsRepo, LegalRenderRepo } from '@/modules/legal/core/ports.js';
import type { LegalAct, LegalDocument } from '@/modules/legal/core/types.js';

const WEIGHTS = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];
/** A synthetic valid CNP: the 12 given digits plus their checksum (no literal CNP in the repo). */
const withChecksum = (twelve: string): string => {
  const sum = WEIGHTS.reduce((acc, w, i) => acc + Number(twelve.charAt(i)) * w, 0) % 11;
  return `${twelve}${String(sum === 10 ? 1 : sum)}`;
};
const CNP = withChecksum('190023140012');

const felul = (group: string, weak = false): LegalActFelul => ({ group, kind: 'k', weak });

/** A masthead block with one run per text, laid out end to end. */
const block = (kind: string, ...texts: string[]): SubjectBlock => {
  let at = 0;
  const content = texts.map((text, i) => {
    const sep = i === 0 ? undefined : '\n';
    const start = at + (sep === undefined ? 0 : 1);
    at = start + text.length;
    return { text, span: [start, at] as const, ...(sep !== undefined && { sep }) };
  });
  return { kind, span: [0, at], content };
};
const sub = (...texts: string[]): SubjectBlock => block('subtitlu_act', ...texts);
const den = block('titlu_act', 'LEGE nr. 1 din 1 ianuarie 2020');
/** The masthead of a form with a typed subtitle. */
const head = (subtitle: SubjectBlock | null, ...lines: SubjectBlock[]): Masthead => ({
  title: den,
  subtitle,
  lines,
  correction: false,
  cut: false,
});
/** The masthead of a form whose lines under the title are plain paragraphs. */
const plain = (...texts: string[]): Masthead =>
  head(null, ...texts.map((t) => block('paragraf', t)));

describe('actIndexing (decision 2026-12-04: fails closed, allowlisted groups only)', () => {
  it('is OPEN only for a firm placement in an allowlisted group', () => {
    for (const group of INDEXING_OPEN_GROUPS) {
      expect(actIndexing(felul(group))).toBe('OPEN');
      expect(actIndexing(felul(group, true))).toBe('CLOSED');
    }
  });

  it('is CLOSED for individual, court, unplaced, an unknown group and no placement', () => {
    for (const group of ['individual', 'court', 'unplaced', 'a-group-a-later-layer-adds', '']) {
      expect(actIndexing(felul(group))).toBe('CLOSED');
    }
    expect(actIndexing(null)).toBe('CLOSED');
    expect(actIndexing(undefined)).toBe('CLOSED');
  });

  it('allowlists exactly the four groups the owner approved', () => {
    expect([...INDEXING_OPEN_GROUPS].sort()).toEqual([
      'budget-property-organisation',
      'procedure',
      'reports-notices',
      'rule-making',
    ]);
  });
});

describe('decideIndexing reasons (owner, 2026-12-04: "Yes, build it")', () => {
  it('gives each closed act its reason, from the same decision as the flag', () => {
    const line = (...texts: string[]): Masthead =>
      head(null, ...texts.map((t) => block('paragraf', t)));
    const cases: [LegalActFelul | null, Masthead[], string, string][] = [
      [felul('rule-making'), [head(sub('privind ceva'))], 'OPEN', 'OPEN'],
      [felul('procedure'), [], 'OPEN', 'OPEN'],
      [
        felul('rule-making'),
        [head(null), head(sub('privind numirea domnului X'))],
        'CLOSED',
        'PERSON_MARKER',
      ],
      // the same line written as a plain paragraph, on any served form
      [felul('rule-making'), [line('privind ceva')], 'OPEN', 'OPEN'],
      [
        felul('rule-making'),
        [head(sub('privind ceva')), line('privind numirea domnului X')],
        'CLOSED',
        'PERSON_MARKER',
      ],
      // every line counts, also a marker that two lines share
      [
        felul('rule-making'),
        [line('privind ceva', 'propus de doamna ministru')],
        'CLOSED',
        'PERSON_MARKER',
      ],
      [
        felul('rule-making'),
        [line('privind acordarea', 'cetățeniei române')],
        'CLOSED',
        'PERSON_MARKER',
      ],
      [
        felul('rule-making'),
        [head(sub('privind ceva'), block('paragraf', 'privind numirea domnului X'))],
        'CLOSED',
        'PERSON_MARKER',
      ],
      [felul('individual'), [head(sub('privind numirea domnului X'))], 'CLOSED', 'INDIVIDUAL'],
      [felul('individual'), [line('privind numirea domnului X')], 'CLOSED', 'INDIVIDUAL'],
      [felul('court'), [], 'CLOSED', 'COURT'],
      [felul('individual', true), [], 'CLOSED', 'WEAK'],
      [felul('rule-making', true), [], 'CLOSED', 'WEAK'],
      [felul('unplaced'), [], 'CLOSED', 'UNPLACED'],
      [felul('a-group-a-later-layer-adds'), [], 'CLOSED', 'OTHER_GROUP'],
      [null, [], 'CLOSED', 'NOT_PLACED'],
    ];
    for (const [f, heads, indexing, reason] of cases) {
      expect(decideIndexing(f, heads), `${f?.group ?? 'none'} ${reason}`).toEqual({
        indexing,
        reason,
      });
      expect(actIndexing(f, heads)).toBe(indexing);
    }
  });

  it('a given-name pair never changes the reason', () => {
    for (const m of [
      head(sub('pentru Ion Popescu')),
      head(null, block('paragraf', 'pentru Ion Popescu')),
    ]) {
      expect(decideIndexing(felul('rule-making'), [m])).toEqual({
        indexing: 'OPEN',
        reason: 'OPEN',
      });
    }
  });
});

describe('decideIndexing: the lines that name a person (measured 2026-12-25)', () => {
  const firm = felul('rule-making');
  const award = 'referitoare la Decretul nr. 1/2020 privind conferirea unor decorații';
  const corrected = (text: string): Masthead => ({ ...head(sub(text)), correction: true });

  it('closes on a form of address and on citizenship given or withdrawn', () => {
    for (const text of [
      'privind stabilirea atribuțiilor domnului X',
      'Domnul X',
      'propus de doamna X',
      'privind vacantarea locului doamnei X',
      'dl. X',
      'D-l X',
      'dna X',
      'd-na X',
      'd-lui X',
      'd-nei X',
      'privind acordarea cetățeniei române',
      'privind acordării cetăţeniei',
      'privind retragerea cetăţeniei române',
      'privind retragerii cetățeniei',
    ]) {
      expect(decideIndexing(firm, [head(sub(text))]), text).toEqual({
        indexing: 'CLOSED',
        reason: 'PERSON_MARKER',
      });
    }
  });

  it('stays open on an appointment, a dismissal, an award or a pardon that names nobody', () => {
    for (const text of [
      'privind numirea unui membru',
      'privind numirii comisiei de concurs',
      'privind eliberarea din funcție a unui prefect',
      'privind revocarea mandatului',
      'privind conferirea titlului de parc industrial',
      'privind decorarea unor unități',
      'privind grațierea unor pedepse',
    ]) {
      // the wider test, which the subject line and the excerpts keep, still marks each of them
      expect(holdsPersonMarker(text), text).toBe(true);
      expect(decideIndexing(firm, [head(sub(text))]).indexing, text).toBe('OPEN');
    }
  });

  it('closes the correction of an award, on any served form', () => {
    expect(decideIndexing(firm, [head(sub(award))]).indexing).toBe('OPEN');
    expect(decideIndexing(firm, [head(sub('privind ceva')), corrected(award)])).toEqual({
      indexing: 'CLOSED',
      reason: 'PERSON_MARKER',
    });
    expect(
      actIndexing(firm, [corrected('referitoare la Decretul nr. 1/2020 privind decorarea')])
    ).toBe('CLOSED');
    expect(actIndexing(firm, [corrected('referitoare la Legea nr. 1/2020 privind numirea')])).toBe(
      'OPEN'
    );
    const title = block('titlu_act', 'RECTIFICARE nr. 1 din 1 ianuarie 2020');
    const issuer = block('emitent', 'EMITENT');
    expect(actIndexing(firm, [mastheadOf([title, sub(award), issuer])])).toBe('CLOSED');
  });
});

describe('mastheadSubtitle', () => {
  const emt = block('emitent', 'EMITENT', 'PARLAMENTUL');
  const pub = block('publicare', 'Publicat în', 'MONITORUL OFICIAL nr. 1 din 2 ianuarie 2020');
  const par = block('paragraf', 'Parlamentul României adoptă prezenta lege.');
  const s0 = sub('privind ceva');

  it('takes the subtitle among the leading masthead blocks', () => {
    const s = sub('privind ceva');
    expect(mastheadSubtitle([den, s, emt, pub, par])).toBe(s);
  });

  it('never takes a subtitle after the masthead ends (an annex masthead)', () => {
    expect(mastheadSubtitle([den, emt, pub, par, sub('privind anexa')])).toBeNull();
    expect(mastheadSubtitle([par, sub('privind ceva')])).toBeNull();
    expect(mastheadSubtitle([])).toBeNull();
  });

  it('gives the plain lines between the title and the issuer beside it', () => {
    const line = block('paragraf', 'privind ceva');
    const note = block('paragraf', '(actualizată până la data de 1 ianuarie 2020*)');
    const s = sub('privind altceva');
    expect(mastheadOf([den, line, note, emt, pub, par])).toEqual(head(null, line, note));
    expect(mastheadOf([den, line, pub])).toEqual(head(null, line));
    expect(mastheadOf([den, s, note, emt])).toEqual(head(s, note));
    const remark = block('nota', 'Notă');
    const secondTitle = block('titlu_act', 'privind ceva');
    expect(mastheadOf([den, remark, secondTitle, emt])).toEqual(head(null, remark, secondTitle));
  });

  it('gives every typed subtitle that is not the subject as a line, wherever it stands', () => {
    const line = block('paragraf', 'privind ceva');
    const s = sub('privind altceva');
    const second = sub('privind numirea domnului X');
    expect(mastheadOf([den, line, second, emt])).toEqual(head(null, line, second));
    expect(mastheadOf([den, s, second, emt])).toEqual(head(s, second));
    for (const blocks of [
      [den, line, second, emt],
      [den, s, second, emt],
    ]) {
      expect(actIndexing(felul('rule-making'), [mastheadOf(blocks)])).toBe('CLOSED');
    }
  });

  it('keeps the lines it read when a later block of the masthead cannot be read', () => {
    const line = block('paragraf', 'privind numirea domnului X');
    expect(mastheadOf([den, line], true)).toEqual({ ...head(null, line), cut: true });
    expect(mastheadOf([den, s0], true)).toEqual({ ...head(s0), cut: true });
    expect(mastheadOf([par, line], true)).toEqual({ ...head(null), title: null, cut: true });
    // such a line may be the act's own text: it can close the act, it is never the subject
    const own = mastheadOf([den, block('paragraf', 'privind ceva')], true);
    expect(decideSubject('OPEN', own)).toEqual({ subject: null, reason: 'no_line' });
    expect(servedSubject('OPEN', mastheadOf([den, s0], true))).toBe('privind ceva');
    expect(actIndexing(felul('rule-making'), [mastheadOf([den, line], true)])).toBe('CLOSED');
  });

  it('says that the title is a correction', () => {
    const line = block('paragraf', 'la Legea nr. 1/2000 privind ceva');
    for (const title of ['RECTIFICARE din 2 ianuarie 2020', 'Rectificare nr. 5', 'RECTIFICARE']) {
      const typed = block('titlu_act', title);
      const m = mastheadOf([typed, line, emt]);
      expect(m).toEqual({ ...head(null, line), title: typed, correction: true });
      expect(decideSubject('OPEN', m)).toEqual({ subject: null, reason: 'correction' });
      // a typed subtitle stays the subject
      expect(servedSubject('OPEN', mastheadOf([block('titlu_act', title), s0, emt]))).toBe(
        'privind ceva'
      );
    }
    expect(mastheadOf([block('titlu_act', 'RECTIFICAREA'), line, emt]).correction).toBe(false);
  });

  it("takes no line from the act's own text", () => {
    expect(mastheadOf([den, s0, emt, pub, par])).toEqual(head(s0));
    // no issuer after them, another kind before it, or no title first: not a masthead line
    expect(mastheadOf([den, par, par])).toEqual(head(null));
    expect(mastheadOf([den, par, block('articol', 'Articolul 1'), emt])).toEqual(head(null));
    expect(mastheadOf([par, par, emt])).toEqual({ ...head(null), title: null });
    expect(mastheadOf([])).toEqual({ ...head(null), title: null });
  });
});

describe('decideSubject (personal-data ruling, owner 2026-12-04)', () => {
  it('serves nothing unless indexing is OPEN', () => {
    expect(decideSubject('CLOSED', head(sub('privind ceva')))).toEqual({
      subject: null,
      reason: 'not_open',
    });
    expect(decideSubject(null, head(sub('privind ceva')))).toEqual({
      subject: null,
      reason: 'not_open',
    });
    expect(servedSubject('CLOSED', head(sub('privind ceva')))).toBeNull();
  });

  it('serves the subtitle as written on an OPEN act, whitespace collapsed', () => {
    expect(servedSubject('OPEN', head(sub('\nprivind  Codul de procedură penală ')))).toBe(
      'privind Codul de procedură penală'
    );
    expect(servedSubject('OPEN', head(sub('pentru aprobarea', 'Normelor metodologice')))).toBe(
      'pentru aprobarea Normelor metodologice'
    );
  });

  it('is null when there is no subtitle or it is empty', () => {
    for (const m of [head(null), head(sub(' \n ')), plain(' ', ''), plain(','), plain(', *1)')]) {
      expect(decideSubject('OPEN', m)).toEqual({ subject: null, reason: 'no_line' });
    }
  });

  it('masks a CNP and still serves the line', () => {
    const served = servedSubject('OPEN', head(sub(`privind registrul ${CNP} public`)));
    expect(served).toBe(`privind registrul ${CNP_PLACEHOLDER} public`);
    expect(served).not.toContain(CNP);
  });

  it('masks a CNP split across two runs', () => {
    const s: SubjectBlock = {
      kind: 'subtitlu_act',
      span: [0, 22],
      content: [
        { text: `privind ${CNP.slice(0, 6)}`, span: [0, 14] },
        { text: CNP.slice(6), span: [14, 21] },
      ],
    };
    expect(servedSubject('OPEN', head(s))).toBe(`privind ${CNP_PLACEHOLDER}`);
  });

  it('is null when 11 or more digits in a row remain after masking', () => {
    expect(decideSubject('OPEN', head(sub('privind contul 12345678901')))).toEqual({
      subject: null,
      reason: 'long_digit_run',
    });
    // 14 digits: not a CNP, never masked, still refused.
    expect(servedSubject('OPEN', head(sub(`privind ${CNP}7`)))).toBeNull();
    expect(servedSubject('OPEN', head(sub('privind anul 2020 si 1234567890')))).toBe(
      'privind anul 2020 si 1234567890'
    );
  });

  it('is null when digits touch only in the source text (a child block between)', () => {
    const s: SubjectBlock = {
      kind: 'subtitlu_act',
      span: [0, 20],
      content: [{ text: 'privind 123456', span: [0, 14] }],
      children: [
        { kind: 'paragraf', span: [14, 20], content: [{ text: '789012', span: [14, 20] }] },
      ],
    };
    expect(decideSubject('OPEN', head(s))).toEqual({ subject: null, reason: 'long_digit_run' });
  });

  it('serves the plain line between the title and the issuer as the subject', () => {
    expect(servedSubject('OPEN', plain('\nprivind  registrul public '))).toBe(
      'privind registrul public'
    );
    // the typed subtitle comes first
    expect(
      servedSubject('OPEN', head(sub('privind ceva'), block('paragraf', 'privind altceva')))
    ).toBe('privind ceva');
    // an empty one does not
    expect(servedSubject('OPEN', head(sub(' '), block('paragraf', 'privind altceva')))).toBe(
      'privind altceva'
    );
    expect(servedSubject('CLOSED', plain('privind registrul public'))).toBeNull();
  });

  // The ten laws of the reader's list, each line as its text writes it.
  it.each([
    ['95/2006', 'plain', 'privind reforma în domeniul sănătății', ''],
    [
      '448/2006',
      'plain',
      'privind protecţia şi promovarea drepturilor persoanelor cu handicap',
      '*)',
    ],
    ['31/1990', 'typed', 'privind societățile', ''],
    ['52/2003', 'typed', 'privind transparența decizională în administrația publică', '*)'],
    [
      '10/2001',
      'typed',
      'privind regimul juridic al unor imobile preluate în mod abuziv în perioada 6 martie 1945 - 22 decembrie 1989',
      ' *)',
    ],
    ['46/2008', 'plain', 'Codul silvic', ''],
    ['135/2010', 'typed', 'privind Codul de procedură penală', ''],
    ['57/2019', 'typed', 'privind Codul administrativ', ''],
    ['198/2023', 'typed', 'învățământului preuniversitar', ''],
    ['199/2023', 'typed', 'învățământului superior', ''],
  ])('%s: the %s line is the subject, without its footnote sign', (_law, kind, text, sign) => {
    const note = block('paragraf', '(actualizată până la data de 1 ianuarie 2024*)');
    const line = block(kind === 'typed' ? 'subtitlu_act' : 'paragraf', text + sign);
    const blocks = [block('titlu_act', 'LEGE nr. 1'), line, note, block('emitent', 'PARLAMENTUL')];
    expect(servedSubject('OPEN', mastheadOf(blocks))).toBe(text);
  });

  it('leaves out footnote signs at the end only, and no other bracket', () => {
    for (const [line, subject] of [
      ['privind ceva*)', 'privind ceva'],
      ['privind ceva **)', 'privind ceva'],
      ['privind ceva *) **)', 'privind ceva'],
      ['privind ceva*1)', 'privind ceva'],
      ['privind ceva**),*1),*2)', 'privind ceva'],
      ['privind ceva,', 'privind ceva'],
      ['privind ceva 1)', 'privind ceva 1)'],
      ['privind anul 2001*)', 'privind anul 2001'],
      ['privind ceva (partea a doua)*)', 'privind ceva (partea a doua)'],
      ['privind art. 2 alin. (3)', 'privind art. 2 alin. (3)'],
      ['privind Legea nr. 1/2000*) și altele', 'privind Legea nr. 1/2000*) și altele'],
    ] as const) {
      expect(servedSubject('OPEN', plain(line)), line).toBe(subject);
      expect(servedSubject('OPEN', head(sub(line))), line).toBe(subject);
    }
    expect(decideSubject('OPEN', plain('*)'))).toEqual({ subject: null, reason: 'note' });
  });

  it('does not take a note on the version, or an editorial note, for the subject', () => {
    const notes = [
      '(actualizată până la data de 20 octombrie 2014*)',
      '(*actualizat pînă la data de 1 mai 1999*)',
      '(actualizate la data de 1 mai 1999*)',
      'actualizată până la data de 1 mai 1999',
      '(aplicabilă începând cu data de 1 mai 1999*)',
      '*) abrogată de Legea nr. 1/2000',
    ];
    for (const note of notes) {
      expect(decideSubject('OPEN', plain(note)), note).toEqual({ subject: null, reason: 'note' });
      expect(servedSubject('OPEN', plain('privind ceva', note)), note).toBe('privind ceva');
      expect(servedSubject('OPEN', plain(note, 'privind ceva')), note).toBe('privind ceva');
    }
    const editorial = block('nota', 'Notă');
    expect(decideSubject('OPEN', head(null, editorial))).toEqual({ subject: null, reason: 'note' });
    // the same words inside a subject are no note
    for (const line of [
      'aplicabile construcției navelor',
      'privind lista actualizată a serviciilor',
      'actualizatorul registrului',
      '(proiectul de dezvoltare rurală)',
    ]) {
      expect(servedSubject('OPEN', plain(line)), line).toBe(line);
    }
  });

  it('is null when more than one line could be the subject: half a sentence is none', () => {
    expect(
      decideSubject('OPEN', plain('privind modificarea unor reglementări', 'și a unor taxe'))
    ).toEqual({ subject: null, reason: 'several_lines' });
  });

  it('is null when the line only cites an act', () => {
    for (const line of [
      '(Legea nr. 135/2010)',
      '(LEGE nr. 1/2000)',
      '(DECIZIE nr. 1/2000)',
      'la Legea nr. 1/2000',
      'referitoare la Hotărârea Guvernului nr. 1.234/2000',
      'la Ordonanța de urgență a Guvernului nr. 1/2000.',
      'la Ordinul nr. 5 din 2 ianuarie 2000*)',
      'la Decretul-lege nr. 5/1990',
    ]) {
      for (const m of [plain(line), head(sub(line))]) {
        expect(decideSubject('OPEN', m), line).toEqual({ subject: null, reason: 'citation' });
      }
    }
    for (const line of [
      'la Legea nr. 1/2000 privind ceva',
      'pentru abrogarea Legii nr. 1/2000',
      'privind Codul silvic',
      'la Codul internațional din 2000',
      'privind imobilul din strada Legii nr. 5/2000',
    ]) {
      expect(servedSubject('OPEN', plain(line)), line).toBe(line);
    }
  });

  it('is null when any line under the title fails a guard, also one that is not shown', () => {
    for (const [line, reason] of [
      ['propus de doamna ministru', 'person_marker'],
      ['raportul candidatului', 'name_word'],
      ['pentru Ion Popescu', 'given_name'],
      ['contul 12345678901', 'long_digit_run'],
    ] as const) {
      const other = block('paragraf', line);
      for (const m of [
        plain(line),
        plain('privind ceva', `(actualizată la data de 1 mai 1999, ${line})`),
        head(sub('privind ceva'), other),
      ]) {
        expect(decideSubject('OPEN', m), line).toEqual({ subject: null, reason });
      }
    }
    // a number, a pair or a marker that two lines share
    expect(
      decideSubject('OPEN', head(sub('privind contul 123456'), block('paragraf', '78901')))
    ).toEqual({ subject: null, reason: 'long_digit_run' });
    expect(decideSubject('OPEN', plain('pentru Ion', 'Popescu'))).toEqual({
      subject: null,
      reason: 'given_name',
    });
  });

  it.each([
    'privind terenul persoanelor fizice Qvelbec Xantor și Yrsa',
    'privind terenul persoanei fizice, Qvelbec Xantor',
    'privind terenul PERSOANEI FIZICE ȘTVELBEC XANTOR',
    'privind o persoană  fizică Xantor',
    'privind cererea cetățeanului român Xantor Qvelbec',
    'privind cererea cetăţencei române Yrsa Qvelbec',
    'Declarația cetățenilor români, Xantor Qvelbec și Yrsa Qvelbec',
  ])('is null when a person is named after what they are: %s', (line) => {
    for (const m of [
      plain(line),
      head(sub(line)),
      head(sub('privind ceva'), plain(line).lines[0]!),
    ]) {
      expect(decideSubject('OPEN', m)).toEqual({ subject: null, reason: 'named_person' });
      // the subject only: it never closes an act
      expect(decideIndexing(felul('rule-making'), [m]).indexing).toBe('OPEN');
    }
  });

  it('is null when the line names a case against the state', () => {
    for (const line of [
      'privind hotărârea în Cauza Qvelbec împotriva României',
      'privind cauzele Qvelbec și alții ÎMPOTRIVA  ROMÂNIEI',
      'în cauza Qvelbec împotriva României, din 5 mai 2005',
    ]) {
      expect(decideSubject('OPEN', plain(line)), line).toEqual({
        subject: null,
        reason: 'name_word',
      });
      expect(decideIndexing(felul('rule-making'), [plain(line)]).indexing).toBe('OPEN');
    }
    const other = 'privind protecția împotriva incendiilor în România';
    expect(servedSubject('OPEN', plain(other))).toBe(other);
  });

  it('knows every form of those words', () => {
    const person = ['persoana', 'persoană', 'persoane', 'persoanei', 'persoanele', 'persoanelor'];
    const citizen = [
      ...['cetățean', 'cetățeanul', 'cetățeanului', 'cetățeancă', 'cetățeanca', 'cetățencei'],
      ...['cetățeni', 'cetățenii', 'cetățenilor', 'cetățence', 'cetățencele', 'cetățencelor'],
      ...['cetățenei', 'cetățenele', 'cetățenelor'],
    ];
    for (const words of [
      ...person.flatMap((w) => [`${w} fizică`, `${w} fizice`]),
      ...citizen.flatMap((w) => [`${w} român`, `${w} română`, `${w} români`, `${w} române`]),
    ]) {
      expect(decideSubject('OPEN', plain(`privind ${words} Xantor`)), words).toEqual({
        subject: null,
        reason: 'named_person',
      });
      expect(servedSubject('OPEN', plain(`privind ne${words} Xantor`)), words).not.toBeNull();
    }
  });

  it('keeps the subject when no name follows those words', () => {
    for (const line of [
      'privind impozitul datorat de persoanele fizice',
      'privind veniturile persoanelor fizice și juridice',
      'privind creditele acordate persoanelor fizice, precum și altele',
      'privind protecția cetățenilor români din străinătate',
      'PRIVIND DREPTURILE CETĂȚENILOR ROMÂNILOR',
      'privind persoanelor juridice Xantor',
      'privind cetățenii Uniunii Europene',
    ]) {
      expect(servedSubject('OPEN', plain(line)), line).toBe(line);
    }
  });

  it('masks a CNP in a plain line', () => {
    expect(servedSubject('OPEN', plain(`privind registrul ${CNP} public`))).toBe(
      `privind registrul ${CNP_PLACEHOLDER} public`
    );
  });

  it.each(['deputatului', 'deputatei', 'senatorului', 'senatoarei'])(
    'is null when the line holds the word %s, and the act stays open',
    (word) => {
      const line = `privind cererea ${word} Xantor Qvelbec`;
      for (const m of [plain(line), head(sub(line))]) {
        expect(decideSubject('OPEN', m)).toEqual({ subject: null, reason: 'name_word' });
        expect(decideIndexing(felul('rule-making'), [m]).indexing).toBe('OPEN');
      }
      const plural = 'privind statutul deputaților și al senatorilor';
      expect(servedSubject('OPEN', plain(plural))).toBe(plural);
    }
  );

  it.each(['candidat', 'candidatul', 'candidatului', 'candidata', 'candidatei'])(
    'is null when the line holds the word %s',
    (word) => {
      for (const line of [
        `privind raportul pentru ${word} Xantor Qvelbec`,
        `RAPORT ${word.toUpperCase()}, Qvelbec`,
        `privind (${word})`,
      ]) {
        expect(decideSubject('OPEN', head(sub(line))), line).toEqual({
          subject: null,
          reason: 'name_word',
        });
        // the subject only: the word never closes an act
        expect(decideIndexing(felul('reports-notices'), [head(sub(line))]).indexing).toBe('OPEN');
      }
    }
  );

  it('keeps the subject for the plural and for words that only contain the word', () => {
    for (const line of [
      'privind candidații independenți',
      'privind situația candidaților independenți',
      'privind candidatura României',
      'privind precandidatul',
    ]) {
      expect(servedSubject('OPEN', head(sub(line))), line).toBe(line);
    }
  });

  it('is null when the line holds a person marker', () => {
    // indexing is OPEN for this line; the subject keeps the wider set
    const m = head(sub('privind numirea unui membru'));
    expect(actIndexing(felul('rule-making'), [m])).toBe('OPEN');
    expect(decideSubject('OPEN', m)).toEqual({ subject: null, reason: 'person_marker' });
  });
});

describe('holdsPersonMarker (delimited, diacritics folded)', () => {
  it('finds every marker personal-data named, in any case and diacritic form', () => {
    for (const line of [
      'privind decorarea domnului X',
      'Domnul X',
      'doamna X',
      'doamnei X',
      'dl. X',
      'D-l X',
      'dna X',
      'd-na X',
      'd-lui X',
      'd-nei X',
      'NUMIREA unui prefect',
      'privind eliberarea din funcție a unui prefect',
      'privind eliberarea  din funcţie a unui prefect',
      'privind revocarea mandatului',
      'privind conferirea unei distincții',
      'privind grațierea unor pedepse',
      'privind graţierea unor pedepse',
      'privind acordarea cetățeniei române',
      'privind retragerea cetăţeniei române',
    ]) {
      expect(holdsPersonMarker(line), line).toBe(true);
    }
  });

  it('does not match inside a longer word, a Romanian letter included', () => {
    for (const line of [
      'privind codul fiscal',
      'privind renumirea străzilor',
      'privind ședomnului',
      'privind șdomnului',
      'privind adomnul',
      'privind dnaX',
      'privind decorarean',
      'privind acordarea ajutorului',
    ]) {
      expect(holdsPersonMarker(line), line).toBe(false);
    }
  });
});

describe('marker inflections (personal-data, exact forms)', () => {
  it('finds the inflected forms and the function variants', () => {
    for (const line of [
      'privind numirii unui prefect',
      'privind eliberarea din funcția de prefect',
      'privind eliberarea din funcțiile publice',
      'privind eliberarii din functie',
      'privind revocarii mandatului',
      'privind decorarii',
      'privind conferirii',
      'privind grațierii',
      'privind acordării cetățeniei',
      'privind retragerii cetăţeniei',
    ]) {
      expect(holdsPersonMarker(line), line).toBe(true);
    }
  });

  it('takes exact forms only, never open prefixes', () => {
    for (const line of [
      'privind numirile',
      'privind eliberarea din functiune',
      'privind revocari',
    ]) {
      expect(holdsPersonMarker(line), line).toBe(false);
    }
  });
});

describe('actIndexing with the act\'s mastheads (owner, 2026-12-04: "Close those acts")', () => {
  it("closes a category-open act when ANY served form's subtitle holds a form of address", () => {
    const firm = felul('rule-making');
    expect(actIndexing(firm, [head(sub('privind ceva')), head(null)])).toBe('OPEN');
    expect(
      actIndexing(firm, [head(sub('privind ceva')), head(sub('privind numirea domnului X'))])
    ).toBe('CLOSED');
    expect(actIndexing(firm, [])).toBe('OPEN');
  });

  it('never opens a category-closed act, and a given-name pair does not close indexing', () => {
    expect(actIndexing(felul('individual'), [head(sub('privind ceva'))])).toBe('CLOSED');
    expect(actIndexing(felul('rule-making'), [head(sub('Liceul Mihai Viteazul'))])).toBe('OPEN');
  });
});

describe('holdsGivenNamePair (personal-data, no context exception)', () => {
  it("pins both lists to personal-data's hashes", () => {
    const sha = (words: readonly string[]): string =>
      createHash('sha256')
        .update(`${words.join('\n')}\n`)
        .digest('hex');
    expect(GIVEN_NAME_TOKENS).toHaveLength(223);
    expect(NAME_TOKENS).toHaveLength(1285);
    expect(sha(GIVEN_NAME_TOKENS)).toBe(
      '2aa0e5d1a7e66c997a932ce34410103301c3f44f25582b8e01bd39b2c39bef7a'
    );
    expect(sha(NAME_TOKENS)).toBe(
      '5fe0029834755151ccabb06091540b8bad5a5245916ca176106b6132336f3dac'
    );
  });

  it('nulls a given name next to another name word, either side, any separator or case', () => {
    for (const line of [
      'privind ION POPESCU',
      'privind Popescu Ion',
      'privind ion-popescu',
      'privind Ion, Popescu',
      'privind Maria 12 Ionescu',
      'privind strada Ion Popescu',
      'privind Ştefania Grigore',
    ]) {
      expect(holdsGivenNamePair(line), line).toBe(true);
    }
    expect(decideSubject('OPEN', head(sub('privind decorarea lui Ion Popescu')))).toMatchObject({
      reason: 'person_marker',
    });
    expect(decideSubject('OPEN', head(sub('pentru Ion Popescu')))).toEqual({
      subject: null,
      reason: 'given_name',
    });
  });

  it('keeps a lone name word or a given name beside non-name words', () => {
    for (const line of [
      'privind Codul fiscal',
      'privind strada Popescu',
      'privind premiul Ion pentru cultura',
      'privind Mihai',
    ]) {
      expect(holdsGivenNamePair(line), line).toBe(false);
    }
  });
});

describe('GraphQL felul, indexing and subject (decision 2026-12-04)', () => {
  const placements = new Map<string, LegalActFelul>([
    ['1', felul('rule-making')],
    ['2', felul('individual')],
    ['3', felul('rule-making', true)],
    ['5', felul('rule-making')],
    ['6', felul('rule-making')],
  ]);
  const setup = (opts: { failFelul?: boolean; failMastheads?: boolean } = {}) => {
    const reads = { felul: 0, mastheads: [] as string[] };
    const acts = {
      felulForActs: (ids: readonly string[]) => {
        reads.felul += 1;
        if (opts.failFelul === true) return Promise.resolve(err(databaseError('down')));
        return Promise.resolve(
          ok(new Map(ids.flatMap((id) => (placements.has(id) ? [[id, placements.get(id)]] : []))))
        );
      },
    } as unknown as LegalActsRepo;
    // Acts 5 and 6 are firm rule-making acts with a form of address on their second served form: in
    // the subtitle, and in a plain line.
    const render = {
      mastheadsForActs: (ids: readonly string[]) => {
        reads.mastheads.push(...ids);
        if (opts.failMastheads === true) return Promise.resolve(err(databaseError('down')));
        return Promise.resolve(
          ok(
            new Map(
              ids.map((id) => [
                id,
                new Map([
                  [`f${id}0`, head(sub(`privind actul ${id}`))],
                  [
                    `f${id}1`,
                    id === '6'
                      ? head(null, block('paragraf', 'privind numirea domnului X'))
                      : head(id === '5' ? sub('privind numirii domnului X') : null),
                  ],
                ]),
              ])
            )
          )
        );
      },
    } as unknown as LegalRenderRepo;
    const resolvers = makeLegalResolvers({
      acts,
      graph: {} as never,
      outline: {} as never,
      render,
      searchDeps: {} as never,
      resolveDeps: {} as never,
    }) as {
      LegalAct: Record<string, (parent: LegalAct) => Promise<unknown>>;
      LegalDocument: Record<string, (parent: LegalDocument) => Promise<unknown>>;
    };
    return { reads, resolvers };
  };
  const act = (actId: string, v2 = true): LegalAct =>
    ({ actId, ...(v2 && { bridged: true }) }) as unknown as LegalAct;
  const doc = (actId: string): LegalDocument =>
    ({ documentId: `f${actId}0`, actId }) as unknown as LegalDocument;

  it('serves felul and indexing from one placement read per node', async () => {
    const { reads, resolvers } = setup();
    const node = act('1');
    const [f, i] = await Promise.all([
      resolvers.LegalAct['felul']?.(node),
      resolvers.LegalAct['indexing']?.(node),
    ]);
    expect(f).toEqual(felul('rule-making'));
    expect(i).toBe('OPEN');
    expect(reads.felul).toBe(1);
  });

  it('is CLOSED for individual, weak, unplaced and legacy acts', async () => {
    const { resolvers } = setup();
    expect(await resolvers.LegalAct['indexing']?.(act('2'))).toBe('CLOSED');
    expect(await resolvers.LegalAct['indexing']?.(act('3'))).toBe('CLOSED');
    expect(await resolvers.LegalAct['indexing']?.(act('4'))).toBe('CLOSED');
    expect(await resolvers.LegalAct['felul']?.(act('4'))).toBeNull();
    expect(await resolvers.LegalAct['indexing']?.(act('1', false))).toBe('CLOSED');
    expect(await resolvers.LegalAct['felul']?.(act('1', false))).toBeNull();
  });

  it('throws on a failed read (null with an errors entry), never OPEN', async () => {
    const { resolvers } = setup({ failFelul: true });
    await expect(resolvers.LegalAct['indexing']?.(act('1'))).rejects.toThrow();
    await expect(resolvers.LegalDocument['subject']?.(doc('1'))).rejects.toThrow();
    const masthead = setup({ failMastheads: true });
    await expect(masthead.resolvers.LegalAct['indexing']?.(act('1'))).rejects.toThrow();
    await expect(masthead.resolvers.LegalDocument['subject']?.(doc('1'))).rejects.toThrow();
  });

  it('serves the subject only for an OPEN act and reads no masthead for a CLOSED one', async () => {
    const { reads, resolvers } = setup();
    expect(await resolvers.LegalDocument['subject']?.(doc('1'))).toBe('privind actul 1');
    for (const id of ['2', '3', '4']) {
      expect(await resolvers.LegalDocument['subject']?.(doc(id))).toBeNull();
    }
    expect(reads.mastheads).toEqual(['1']);
  });

  it('serves indexingReason from the same decision as indexing', async () => {
    const { reads, resolvers } = setup();
    const node = act('5');
    const [i, r] = await Promise.all([
      resolvers.LegalAct['indexing']?.(node),
      resolvers.LegalAct['indexingReason']?.(node),
    ]);
    expect([i, r]).toEqual(['CLOSED', 'PERSON_MARKER']);
    expect(reads).toMatchObject({ felul: 1, mastheads: ['5'] });
    expect(await resolvers.LegalAct['indexingReason']?.(act('1'))).toBe('OPEN');
    expect(await resolvers.LegalAct['indexingReason']?.(act('2'))).toBe('INDIVIDUAL');
    expect(await resolvers.LegalAct['indexingReason']?.(act('3'))).toBe('WEAK');
    expect(await resolvers.LegalAct['indexingReason']?.(act('4'))).toBe('NOT_PLACED');
    expect(await resolvers.LegalAct['indexingReason']?.(act('1', false))).toBe('LEGACY_SOURCE');
    // the masthead is never read for a category-closed act
    expect(reads.mastheads).toEqual(['5', '1']);
  });

  it('throws the reason on a failed read too (null with an errors entry), never OPEN', async () => {
    await expect(
      setup({ failFelul: true }).resolvers.LegalAct['indexingReason']?.(act('1'))
    ).rejects.toThrow();
    await expect(
      setup({ failMastheads: true }).resolvers.LegalAct['indexingReason']?.(act('1'))
    ).rejects.toThrow();
  });

  it('closes an act whose masthead holds a form of address on any served form (owner, 2026-12-04)', async () => {
    const { reads, resolvers } = setup();
    expect(await resolvers.LegalAct['indexing']?.(act('5'))).toBe('CLOSED');
    expect(await resolvers.LegalAct['felul']?.(act('5'))).toEqual(felul('rule-making'));
    // the form with a clean subtitle serves nothing either: the act is CLOSED
    expect(await resolvers.LegalDocument['subject']?.(doc('5'))).toBeNull();
    expect(reads.mastheads).toEqual(['5', '5']);
    expect(await resolvers.LegalAct['indexingReason']?.(act('6'))).toBe('PERSON_MARKER');
    expect(await resolvers.LegalDocument['subject']?.(doc('6'))).toBeNull();
  });

  it('reads the mastheads once per request across indexing, its reason and the subject (LEG-1FP4)', async () => {
    const { reads, resolvers } = setup();
    type Field = (parent: unknown, args: unknown, request: unknown) => Promise<unknown>;
    const indexing = resolvers.LegalAct['indexing'] as unknown as Field;
    const reason = resolvers.LegalAct['indexingReason'] as unknown as Field;
    const subject = resolvers.LegalDocument['subject'] as unknown as Field;
    const request = {};
    // the subject resolves after the act's decision, a few ticks later, as in an access query
    expect(await indexing(act('1'), {}, request)).toBe('OPEN');
    expect(await reason(act('1'), {}, request)).toBe('OPEN');
    expect(await subject(doc('1'), {}, request)).toBe('privind actul 1');
    expect(reads.mastheads).toEqual(['1']);
    // the decision is the one the unshared read gives: a marked form still closes the act
    expect(await indexing(act('5'), {}, request)).toBe('CLOSED');
    expect(await subject(doc('5'), {}, request)).toBeNull();
    expect(reads.mastheads).toEqual(['1', '5']);
    // another request reads again
    expect(await subject(doc('1'), {}, {})).toBe('privind actul 1');
    expect(reads.mastheads).toEqual(['1', '5', '1']);
  });

  it('fails every field of a request the same way when its one masthead read fails', async () => {
    const { reads, resolvers } = setup({ failMastheads: true });
    type Field = (parent: unknown, args: unknown, request: unknown) => Promise<unknown>;
    const request = {};
    await expect(
      (resolvers.LegalAct['indexing'] as unknown as Field)(act('1'), {}, request)
    ).rejects.toThrow();
    await expect(
      (resolvers.LegalDocument['subject'] as unknown as Field)(doc('1'), {}, request)
    ).rejects.toThrow();
    expect(reads.mastheads).toEqual(['1']);
  });

  it('reads one masthead batch for every form of an act on one tick', async () => {
    const { reads, resolvers } = setup();
    const forms = ['f10', 'f11'].map((documentId) => ({ documentId, actId: '1' }) as LegalDocument);
    const subject = resolvers.LegalDocument['subject'];
    if (subject === undefined) throw new Error('no subject resolver');
    const subjects = await Promise.all(forms.map((d) => subject(d)));
    expect(subjects).toEqual(['privind actul 1', null]);
    expect(reads.mastheads).toEqual(['1']);
  });

  it('is null on the legacy source, which has neither read', async () => {
    const resolvers = makeLegalResolvers({
      acts: {} as LegalActsRepo,
      graph: {} as never,
      outline: {} as never,
      render: {} as LegalRenderRepo,
      searchDeps: {} as never,
      resolveDeps: {} as never,
    }) as { LegalDocument: Record<string, (parent: LegalDocument) => Promise<unknown>> };
    expect(await resolvers.LegalDocument['subject']?.(doc('1'))).toBeNull();
  });
});
