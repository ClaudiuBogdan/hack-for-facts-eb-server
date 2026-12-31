/** Which passage of a hit the word search shows (personal-data's rule, owner 2026-12-24). Names are invented. */
import { describe, expect, it } from 'vitest';

import {
  asksForPerson,
  grantsAid,
  holdsMasked,
  namesRelative,
  namesPerson,
  onSanctions,
  passageOf,
  tellsPrivate,
  tellsSentence,
  type PassageAct,
} from '@/modules/legal/core/v2/search-passages.js';

const open: PassageAct = { open: true, sanctions: false, individual: false, aid: false };

describe('namesPerson', () => {
  it.each([
    'proprietar Xantor Maria, suprafața 200 mp',
    'MARIA XANTOR',
    'Qvelbec Dumitru',
    'Ștefan Yrsa-Qvelbec',
    'Ştefan Yrsa',
    'teren <em>Ion</em> Xantor',
    'Gh. Xantor Ion',
    'Popescu I. Xantor',
    'Popescu    Xantor',
    'Popescu I.',
    'I. Popescu',
    'Popescu I. A. B. Xantor',
    'Popescu, Ion',
    'Popescu | Xantor',
    'Popescu │ Xantor',
    'Popescu – Xantor',
    'S\u0326tefan Yrsa',
    // what stands before the name does not matter
    'comuna Qvelbec, Popescu Ion, 2 ha',
    'str. Qvelbec, Popescu Ion',
    'Comuna Qvelbec: Xantor Radu',
    'Spitalul Clinic Maria Xantor',
    // a form of address is enough, whatever follows it
    'Domnul Xantor Qvelbec se numește în funcția de judecător.',
    'DOAMNA XANTOR QVELBEC',
    'domnului plutonier adjutant Xantor Qvelbec',
    'domnului general de brigadă cu o stea Xantor',
    'doamnei prof. univ. dr. Xantor',
    'Domnii Xantor și Qvelbec',
    'domnişoara Xantor',
    'se acordă <em>domnului</em> <em>Xantor</em>',
    'reprezentată de dl Xantor',
    'reprezentată de dl. ing. Xantor',
    'dna Xantor',
    'Dl. Qvelbec',
    'dnă Xantor',
    'dl. col. (r) Xantor',
    'Dna. prof. Qvelbec',
    'dna general de brigadă cu o stea Xantor',
    '1. dl Xantor',
    'd-na Xantor',
    'D-lui Xantor',
    'd\u2011nei Xantor',
    'cererea dnei Xantor',
    'domnule Xantor',
    'd-nilor Xantor și Qvelbec',
    'd-șoara Xantor',
    'd-rei Xantor',
    'd- na Xantor',
    'd-\nna Xantor',
    'd\u2212na Xantor',
    'dom\u00adnului Xantor',
    'dom\u200bnului Xantor',
    'Pop\u00adescu Xantor',
    'domnul\u200bXantor',
    'dl\ufeffXantor',
    'Popescu\ufeffIon',
    'administrator, dl Xantor',
    'și/sau dl Xantor',
  ])('finds a form of address, or a known name word beside a word with a capital: %s', (text) => {
    expect(namesPerson(text)).toBe(true);
  });

  it.each([
    'privind registrul public al terenurilor',
    'Maria, sora sa',
    'fructe de marin proaspete',
    'Consiliul Uniunii Europene',
    'Popescu, 2 ha, Xantor',
    'Popescu; Xantor',
    'domnia legii',
    'domeniul public',
    'condamna',
    'da, la nr. 5 lit. d',
    // the short forms are other words as well
    'hemoglobina sub 10 g/dl la Pacienți',
    'LDL peste 190 mg / dl la pacienții cu Diabet',
    '5 dl Apă',
    'calciu în mg dL Valori',
    'sare DL Tartric',
    'procurori din cadrul DNA București',
    'extracția DNA Uman',
    'un dl și o jumătate de apă distilată se adaugă în Vas',
    'la un dl de soluție cu pH neutru',
  ])('finds none in single words and in words apart: %s', (text) => {
    expect(namesPerson(text)).toBe(false);
  });

  it('reads a long text after a short form in no time', () => {
    const start = performance.now();
    expect(namesPerson(`dl ${'a'.repeat(50_000)}`)).toBe(false);
    expect(namesPerson(`dl ${'a '.repeat(50_000)}`)).toBe(false);
    expect(namesPerson(`${'1 '.repeat(20_000)}dl x`)).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe('asksForPerson', () => {
  it.each([
    'ion popescu',
    'Popescu Ion',
    'decizia ION POPESCU',
    'maria-ioana popescu',
    'stefan popescu',
    'popescu i. ion',
    // one first name is enough in a short search
    'ion xantor',
    'decizia xantor maria',
    'decizia comisiei xantor maria',
    // common first names of the longer list
    'stefan xantor',
    'Ștefan Xantor',
    'xantor mihai',
    'radu xantor',
    // a first name that is a place as well, beside a name word
    'victoria popescu',
    'traian ionescu',
  ])('is a search for a person: %s', (q) => {
    expect(asksForPerson(q)).toBe(true);
  });
  it.each([
    'codul fiscal',
    'impozit teren',
    'maria',
    'ion de calciu',
    // first names that are places or plain words as well
    'județul Constanța',
    'port constanta',
    'podul traian',
    'orașul Victoria',
    'floarea soarelui',
    'decizia comisiei locale xantor maria',
    'x',
    '',
  ])('is none: %s', (q) => {
    expect(asksForPerson(q)).toBe(false);
  });
});

describe('tellsPrivate', () => {
  it.each([
    'Xantor Qvelbec, născut la data de 1 ianuarie 1900',
    'NĂSCUTĂ LA 1.01.1900 ÎN Q',
    'data nașterii: 1.01.1900',
    'Data de naștere 1 ianuarie 1900',
    'locul și data nașterii: Q, 1.01.1900',
    'domiciliat în municipiul Q, str. X nr. 1',
    'Xantor, domiciliat în municipiul Q, str.',
    'XANTOR, DOMICILIAT ÎN MUNICIPIUL Q',
    'Xantor domiciliată în comuna Q',
    'Xantor, cu domiciliul în Q',
    'XANTOR, CU DOMICILIUL ÎN Q',
    'Xantor, cu ultimul domiciliu în Q',
    'Xantor, cu ultimul domiciliu cunoscut în Q',
    'Xantor, având domiciliul în comuna Q',
    'Xantor și Qvelbec, domiciliați în municipiul Q, str. X nr. 1',
    'XANTOR ȘI QVELBEC, DOMICILIAȚI ÎN Q',
    'Xantor (domiciliat în municipiul Q)',
    'Xantor, născut la Q și domiciliat în municipiul X',
    'domiciliat(ă) în Q, str. X nr. 1',
    'domiciliat în România, Q, str. X nr. 1',
    'domiciliat în Q 12',
    'Domiciliul: municipiul Q, str. X nr. 1',
    'cu domiciliul legal în Q, str. X nr. 1',
    'domiciliat pe str. Q nr. 1',
    'identificat cu CI XX 000000',
    'buletin seria XX nr. 000000',
    'certificat de naștere seria XX nr. 000000',
    'născut la data de 12 martie',
    'Xantor Qvelbec, în vîrstă de 40 de ani',
    'XANTOR, AVÂND DOMICILIUL ÎN Q',
    'familiile Xantor și Qvelbec, domiciliate în comuna Q, str. X nr. 1 și nr. 2',
    'născut la 1.01.00',
    'data nașterii 1/01/00',
    'cu domiciliul actual în satul Q nr. 1',
    'domiciliat în România, str. Q nr. 1',
    'domiciliat la Q nr. 1',
    'domiciliat la Q (X), Florilor 1',
    'Xantor Qvelbec, elev, în vârstă de 9 ani',
    'Xantor Q. Qvelbec, în vârstă de 9 ani',
    'XANTOR Q. QVELBEC, ELEV, ÎN VÂRSTĂ DE 9 ANI',
    'Xantor Q. domiciliat în municipiul Q',
    'XANTOR Q. ȘI X. QVELBEC, CU DOMICILIUL ÎN Q',
    'având domiciliul în localitatea Q, str. X nr. 1',
    'cu reședința în Q, bd. X nr. 1',
    'posesor al cărții de identitate seria XX nr. 000000',
    'carte de identitate seria XX numărul 000000',
    'identificat cu C.I. seria XX nr. 000000',
    'identificat cu B.I. seria XX nr. 000000',
    'pașaport nr. 0000000',
    'Paşaport XX 0000000',
    'cod numeric personal 000000*******',
    'CNP: *************',
    'Xantor Qvelbec, în vârstă de 40 de ani',
    'XANTOR QVELBEC ÎN VÂRSTĂ DE 40 DE ANI',
    'Xantor, dom<em>iciliat</em> în <em>Q</em>',
    'născut\u00ad la 1 ianuarie 1900',
  ])('knows a birth, a home, an age or papers: %s', (text) => {
    expect(tellsPrivate(text)).toBe(true);
  });
  it.each([
    // blank forms
    'născut/născută la data de ........ în localitatea ........',
    'domiciliat în ........, str. ........ nr. ....',
    'cu domiciliul în ........, județul ........',
    'posesor al C.I. seria .... nr. ........',
    'cod numeric personal ........',
    // general sentences
    'copiii născuți începând cu data de 1 ianuarie 2011',
    'pentru copilul născut după data de 1 ianuarie 2011',
    'persoanele domiciliate în România',
    'o persoană domiciliată în România',
    'cetățenii cu domiciliul în străinătate, conform anexei nr. 1',
    'reprezentant domiciliat în România, în conformitate cu art. 5 din Legea nr. 1/2000',
    'domiciliul fiscal al contribuabilului',
    'persoana în vârstă de 65 de ani',
    'Rata de Ocupare a populației în vârstă de 15-64 de ani',
    'data nașterii[45,46]',
    'de la data nașterii copilului până la vârsta de 2 ani',
    'fiecare copil născut viu, prevăzută de Legea nr. 1/1993',
    'actul de identitate, conform art. 5 din Legea nr. 1/1996',
    'au domiciliul în comuna respectivă, potrivit art. 5',
    'domiciliul în alt stat membru, conform Regulamentului nr. 1/2004',
    'schimbarea domiciliului în termen de 15 zile',
    'având C.I.F. nr. 00000000',
    'Buletinul Oficial nr. 1234',
    '10 zile de la data nașterii copilului. 2. Litera j)',
    'Data și locul nașterii: 4. Cetățenia: 5. Studii: 6.',
    'familiile domiciliate în comuna Q',
    'certificatul de naștere și cartea de identitate',
    'pașaport diplomatic, pașaport de serviciu',
    'sediul în str. Q nr. 1',
  ])('leaves blank forms and general sentences: %s', (text) => {
    expect(tellsPrivate(text)).toBe(false);
  });
  it('reads a long text in no time', () => {
    const start = performance.now();
    for (const part of [
      'nascut ',
      'domiciliat in str ',
      'a, domiciliat în a ',
      'Aa ',
      'A-',
      'I-----',
      'cnp ',
      'în vârstă A-',
    ])
      tellsPrivate(part.repeat(5_000));
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

describe('tellsSentence', () => {
  it.each([
    'condamnat la 2 ani închisoare',
    'CONDAMNATĂ PRIN SENTINȚA NR. 1',
    'condamnat definitiv la 2 ani',
    'arestat de la 1 mai',
    'arestată conform mandatului din 1 mai',
    'condamnat, prin sentința nr. 1, la 2 ani',
    'condamnați la 2 ani',
    'condamnă pe inculpatul Xantor la 2 ani',
  ])('knows a sentence or an arrest: %s', (text) => {
    expect(tellsSentence(text)).toBe(true);
  });
  it.each([
    'condamnarea la închisoare',
    'arestul la domiciliu',
    'persoana condamnată execută',
    'nu a fost condamnat printr-o hotărâre din 1900',
    'persoana condamnată la pedeapsa amenzii',
  ])('leaves the words apart: %s', (text) => {
    expect(tellsSentence(text)).toBe(false);
  });
});

describe('namesRelative', () => {
  const words =
    'familia familiei familiile familiilor minorul minorului minora minorei minorii minorilor copilul copilului copila ' +
    'copilei copiii copiilor fiul fiului fiica fiicei fiii fiilor pacientul pacientului pacienta pacientei pacienții pacienților';
  it.each(words.split(' '))('knows the word in small letters and in capitals: %s', (word) => {
    expect(namesRelative(`pentru ${word} Xantor Qvelbec`)).toBe(true);
    expect(namesRelative(`PENTRU ${word.toUpperCase()} XANTOR QVELBEC`)).toBe(true);
  });
  it.each([
    'Pacienta Xantor Qvelbec',
    'fiicei sale Xantor Qvelbec',
    'fiicei sale, Xantor Qvelbec',
    'FIICEI SALE, XANTOR QVELBEC',
    'copilul său, Xantor Qvelbec',
    'copilul Xantor Q. Qvelbec',
    'COPILUL X. Q. QVELBEC',
    'minorului Xantor-Zyx Qvelbec',
    'min<em>orului</em> Xantor\n<em>Qvelbec</em>',
  ])('knows a relative, a child or a patient by name: %s', (text) => {
    expect(namesRelative(text)).toBe(true);
  });
  it.each([
    'MINISTERUL MUNCII ȘI FAMILIEI, DIRECȚIA GENERALĂ',
    'Ministerul Muncii și Familiei, Direcția Generală',
    'PROTECȚIA COPILULUI ȘI ADOPȚIE',
    'PROTECŢIA COPILULUI ŞI A FAMILIEI',
    'DREPTURILE COPILULUI ÎN ROMÂNIA',
    'copilului, Ministerul Muncii',
    'familiile pacienților din Q',
    'copiilor cu vârsta de 3 ani',
    'familiei Xantor',
  ])('leaves offices and general words: %s', (text) => {
    expect(namesRelative(text)).toBe(false);
  });
});

describe('grantsAid', () => {
  it.each([
    'privind acordarea unui ajutor financiar',
    'pentru acordarea unor ajutoare',
    'Acordarea unui mic ajutor',
    'pentru acordarea de ajutoare de urgență unor familii',
  ])('knows the act by its title: %s', (text) => {
    expect(grantsAid(text)).toBe(true);
  });
  it.each([
    'privind ajutorul de stat',
    'privind condițiile de acordare a ajutorului social',
    'privind acordarea de ajutoare pentru încălzirea locuinței',
  ])('takes no other act for one: %s', (text) => {
    expect(grantsAid(text)).toBe(false);
  });
});

describe('onSanctions', () => {
  it.each([
    'privind punerea în aplicare a sancțiunilor internaționale',
    'privind anumite măsuri restrictive specifice împotriva unor persoane',
    'pentru publicarea Rezoluției Consiliului de Securitate al ONU 1 (2000)',
    'privind blocarea fondurilor și a resurselor economice',
    'privind înghețarea fondurilor',
    'procedura blocării fondurilor',
    'pentru aprobarea listei persoanelor fizice și juridice suspecte de acte de terorism',
    'prin care se instituie anumite restricții specifice în relațiile economice cu un stat',
  ])('knows the act by its title or subject: %s', (text) => {
    expect(onSanctions(text)).toBe(true);
  });
  it.each([
    'pentru prevenirea și combaterea spălării banilor și finanțării terorismului',
    'privind sancțiunile contravenționale',
    'privind restricțiile de circulație',
    'privind securitatea și sănătatea în muncă',
    'privind Consiliul de securitate și sănătate în muncă',
  ])('takes no other act for one: %s', (text) => {
    expect(onSanctions(text)).toBe(false);
  });
  it('reads a long line in no time', () => {
    const start = performance.now();
    expect(onSanctions('list'.repeat(50_000))).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe('holdsMasked', () => {
  it.each([
    // a code, named or not, whole or in groups
    'satul Q nr. 1, județul Z [1800101400181]',
    'satul Q (1 800101 400181)',
    'cod <em>1800101400181</em>',
    // thirteen digits that are no valid code
    'satul Q [1800101400180]',
    'buletin seria XX nr. 000000',
    // a number that the passage cuts at its end
    'satul Q nr. 1, 18001014001',
  ])('knows a number that the mask hides: %s', (text) => {
    expect(holdsMasked(text)).toBe(true);
    expect(passageOf(text, 'article', open, false)).toBe('place');
  });
  it.each([
    'suma de 1.250.000 lei',
    'Legea nr. 1/2000, art. 5 alin. (2)',
    'hemoglobina sub 10 g/dl, 190 mg/dl',
    'cod poștal 000000, tel. 0210000000, orașul Q',
    'suprafața de 32.500 mp, parcela 1336/1/1',
  ])('leaves other numbers: %s', (text) => {
    expect(holdsMasked(text)).toBe(false);
  });
});

describe('passageOf', () => {
  const named = 'proprietar Xantor Maria';
  const plain = 'impozitul pe teren';
  const closed: PassageAct = { ...open, open: false };
  const listed: PassageAct = { ...open, sanctions: true };
  const closedListed: PassageAct = { ...open, open: false, sanctions: true };
  const persons: PassageAct = { ...open, open: false, individual: true };
  const pardon = 'Xantor Qvelbec, condamnat la 2 ani închisoare';
  const born = 'Xantor Qvelbec, născut la 1 ianuarie 1900';
  const aid: PassageAct = { ...open, aid: true };
  const closedAid: PassageAct = { ...closed, aid: true };
  const personsAid: PassageAct = { ...persons, aid: true };
  const row = 'Xantor Qvelbec 500 lei Yrsol Mendrak 300 lei';

  // the rule as agreed on 2026-12-24: [match, act, passage, any other search, a person's name]
  it.each([
    ['text', open, plain, 'shown', 'act'],
    ['text', open, named, 'place', 'act'],
    ['provision', open, plain, 'shown', 'act'],
    ['provision', open, named, 'place', 'act'],
    ['provision', closed, plain, 'act', 'act'],
    ['provision', closed, named, 'act', 'act'],
    ['text', closed, plain, 'none', 'none'],
    ['text', closed, named, 'none', 'none'],
    ['article', open, plain, 'shown', 'shown'],
    ['article', open, named, 'shown', 'shown'],
    ['article', closed, plain, 'shown', 'shown'],
    ['article', closed, named, 'place', 'act'],
    ['article', listed, plain, 'place', 'act'],
    ['article', closedListed, plain, 'place', 'act'],
    ['text', listed, plain, 'place', 'act'],
    ['provision', listed, plain, 'place', 'act'],
    ['provision', closedListed, plain, 'act', 'act'],
    ['text', closedListed, plain, 'none', 'none'],
    // about single persons: no passage, whatever it says
    ['article', persons, pardon, 'place', 'act'],
    ['article', persons, plain, 'place', 'act'],
    ['provision', persons, pardon, 'act', 'act'],
    ['text', persons, pardon, 'none', 'none'],
    // a sentence counts where names count
    ['article', open, pardon, 'shown', 'shown'],
    ['article', closed, pardon, 'place', 'act'],
    ['text', open, pardon, 'place', 'act'],
    // a birth, a home or papers count in every act
    ['article', open, born, 'place', 'act'],
    ['article', closed, born, 'place', 'act'],
    ['provision', open, 'pașaport nr. 0000000, Qvelbec', 'place', 'act'],
    ['article', open, 'fondator Xantor, domiciliat în str. Q nr. 1', 'place', 'act'],
    // an act that grants an aid: no passage, whatever it says and whatever its kind; the hit stays
    ['article', aid, row, 'place', 'act'],
    ['article', aid, 'Se acordă un ajutor județului Q', 'place', 'act'],
    ['article', closedAid, row, 'place', 'act'],
    ['article', personsAid, row, 'place', 'act'],
    ['provision', aid, row, 'place', 'act'],
    ['provision', closedAid, row, 'act', 'act'],
    ['text', aid, row, 'place', 'act'],
    ['article', open, 'sediul în orașul Q, str. X nr. 1', 'shown', 'shown'],
    // a relative, a child or a patient by name, in every act
    ['article', open, 'tratamentul pacientei Zyx Qvelbec', 'place', 'act'],
    ['article', open, 'familiile pacienților din Q', 'shown', 'shown'],
    ['article', open, 'Ministerul Familiei, prin Direcția de Sănătate', 'shown', 'shown'],
  ] as const)('%s, %o, "%s": %s, for a person %s', (where, act, passage, other, person) => {
    expect(passageOf(passage, where, act, false)).toBe(other);
    expect(passageOf(passage, where, act, true)).toBe(person);
  });

  it('judges a home or a birth with all the text before the passage, a name with the last words', () => {
    const long = 'în str. Q nr. 1, bl. 2, sc. 3, et. 4, ap. 5, sectorul 6, orașul Q, '.repeat(2);
    expect(passageOf('fondator', 'article', open, false, `domiciliat ${long}`)).toBe('place');
    // the passage alone decides too
    expect(passageOf('născut la 1.01.1900', 'article', open, false, 'copiii s-au ')).toBe('place');
    expect(passageOf('fondator', 'article', closed, false, `domnul ${'x '.repeat(9)}`)).toBe(
      'shown'
    );
    expect(passageOf('fondator', 'article', closed, false, `domnul ${'x '.repeat(6)}`)).toBe(
      'place'
    );
  });

  it('judges the words before the passage with it', () => {
    const said = (before: string, act: PassageAct, where: 'article' | 'text' = 'article') =>
      passageOf('Xantor, impozitul pe teren', where, act, false, before);
    expect(said('reprezentată de dl. ', closed)).toBe('place');
    expect(said('de doamna prof. univ. dr. ', closed)).toBe('place');
    expect(said('formulată de Popescu ', open, 'text')).toBe('place');
    expect(said('formulată de comisie. ', closed)).toBe('shown');
    // they only ever hold back more
    for (const before of ['', 'pct. 3\n', 'administrator/'])
      expect(passageOf('dl Xantor, impozit', 'article', closed, false, before)).toBe('place');
    expect(said('reprezentată de dl. ', open)).toBe('shown');
  });

  it('has no passage to show without a snippet', () => {
    expect(passageOf(null, 'article', open, false)).toBe('place');
    expect(passageOf(null, 'article', open, true)).toBe('place');
    expect(passageOf(null, 'article', closed, false)).toBe('place');
    expect(passageOf(null, 'article', closed, true)).toBe('act');
    expect(passageOf(null, 'text', open, false)).toBe('place');
    expect(passageOf(null, 'article', aid, true)).toBe('act');
  });
});
