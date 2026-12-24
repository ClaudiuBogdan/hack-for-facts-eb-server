/**
 * Private people in the text of a purchase, a notice or a contract award: a name that stands behind a
 * role ("pacienta", "minorul", "beneficiara", "numitii"), after "pentru" or in brackets in a text on
 * care or health, and the street part of a named person's home address. Ordinary words, institutions,
 * companies, books and an institution's own staff are left.
 *
 * The patterns have one source and are copied from it as they are; the examples are one list for
 * every implementation of the rule (`tests/fixtures/procurement/private-person-cases.json`).
 *
 * Pure: no I/O, no throws.
 */
import { GIVEN_NAMES as GIVEN, MORE_SURNAMES, SURNAMES } from './person-name-lists.js';

export interface PrivateRange {
  readonly start: number;
  readonly end: number;
}

const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toUpperCase();
/** The words of three letters and more, folded. */
const wordsOf = (text: string): string[] =>
  fold(text)
    .split(/[^A-Z]+/u)
    .filter((word) => word.length > 2);

// ── Names ────────────────────────────────────────────────────────────────────

const ROLE =
  '(?:minor(?:ul|a|ei|ului|ii|ilor|i|e|ele|elor)?|pacient(?:ul|a|ei|ului|i|ii|ilor|e|ele|elor)?|benefic?iar(?:ul|a|ei|ului|i|ii|ilor|e|ele|elor)?|numi[tțţ](?:ul|a|ei|ului|ii|ilor|ele|elor)|asistat(?:ul|a|ei|ului|ii|ilor)|bolnav(?:ul|a|ei|ului|ii|ilor|i)?|defunct(?:ul|a|ei|ului|ii|ilor)?|decedat(?:ul|a|ei|ului|ii|ilor)?|victim(?:a|ei|ele|elor)|copil(?:ul|ului|a|ei)?|copii(?:i|lor)?|elev(?:ul|a|ei|ului|ii|ilor|i|e|ele|elor)?|t[aâ]n[aă]r(?:ul|a|ului|ei)|rezident(?:ul|a|ei|ului)|persoan(?:a|ei|ele|elor)(?:\\s+(?:beneficiar[aă]|cu\\s+(?:handicap|dizabilit[aă][tțţ]i)))?)';
const AFTER =
  '(?=[\\s:,.;•("„\'/-])[\\s:,.;•("„\'/-]{0,6}(?:(?:pe\\s+)?nume(?:le)?(?:\\s+(?:[sș]i|/)\\s+prenume(?:le)?)?[\\s:.-]{1,4}|(?:domnul|doamna|dl|dna|d-na|d-l|minor(?:ul|a)|copil(?:ul|a))[\\s.:]{1,3})?';
const WORD = '(?:\\p{Lu}[\\p{Ll}\\p{M}]{2,}|\\p{Lu}{3,})';
const SEQ = '(?:' + WORD + '|\\p{Lu}\\.)(?:[\\s-]{1,3}(?:' + WORD + '|\\p{Lu}\\.(?!\\p{L}))){1,4}';
const START = new RegExp('(?<!\\p{L})' + ROLE + AFTER, 'giu');
const NAME = new RegExp(SEQ, 'uy');
const NEXT =
  /(?:\s*\(\p{Nd}{1,3}\s*(?:de\s+)?ani\))?(?:\s*,\s*(?:respectiv,?\s+)?|\s+(?:[sșş]i|SI|ȘI|ŞI)\s+|\s*;\s*|\s*\/\s*)(?:(?:minor(?:ul|a|ii)|pacient(?:ul|a)|beneficiar(?:ul|a)|[Dd]na|[Dd]-na|[Dd]l|DNA|DL|doamna|domnul)[\s.]+)?/uy;
/** Words of institutions, places and goods: a sequence that holds one is no person. */
const ORG =
  /^(?:SPITAL|INSTITUT|SCOAL|SCOLI|LICEU|LICEE|CENTR|COLEGI|FUNDATI|ASOCIATI|STRAD|STR$|BD$|BULEVARD|COMUN|ORAS|MUNICIPI|JUDET|UNIVERSIT|GRADINIT|CRESA|SF$|SFANT|SFINT|SFIN|TEATR|PRIMARI|SRL|DIRECT|SERVICI|MINISTER|CASA$|COMPLEX|PROGRAM|PROIECT|POLICLINIC|CLINIC|SANATORI|BISERIC|PAROHI|MANASTIR|CAMIN|SECTI|SECTIA|INSPECTORAT|PENITENCIAR|TRIBUNAL|JUDECATORI|SOCIETAT|COMPANI|IMPEX$|REGIA|MUZEU|BIBLIOTEC|PIATA|CARTIER|SAT$|SATUL|LOCALITAT|AGENTI|UAT$|DGASPC|DAS$|CTF$|MF$|CIA$|UM$|CABINET|FARMACI|PARC$|STADION|SALA$|BAZA$|CRESTIN|FORD$|DACIA$|HEALTH|MEDICAL|CARAS$|SPLAI|LMP$|CSR$|CSS$|CSC$|CSSCF$|CRSS$|PNI$|CAS$|CRA$|CJAM$|STATIUNE|DEPARTAMENT|BIROU|BIROUL|LABORATOR|FACULTAT|RECTORAT|DECANAT|APARAT|SENZOR|EDITUR|RESPONSABIL|SOLICITANT|ACHIZIT|SPERANT|REPUBLIC|MATERNITAT|AMBULATOR|VENTILATOR|BALON$|SKODA|CULOARE|ULEI$|SALAM$|DOAMNA$|MATERNAL|VILA$|LOCUINT|LOCUINTA|PROTEJAT|CPVI|CPV$|CAIVTPANE|SMART$|TIP$|ALOE$|METODA$|VARIANT|REINNOIRE|REIINOIRE|HISTEROSCOP|PLUS$|INGG|INCDS|SERV$|COPII|SAL$|CALEA$|ALEEA|CINEMA|ELECTROCENTRAL|CULTUR|SOARELUI$|VODA$|FOST$|CATEDR|GRUP$|MONUMENT|STATUI|BLOC$|CARTIERUL|CASETA|MODUL|MODEL|SERIA$|MONITOR|EKG$|ECG$|ELECTROCARD|CABLU|UNITAT|CSEI$|GENUNCHI|ACUMULATOR|SECVENTIER|IMIGRARI|CIOCOLAT|CHIMIE$|LITERE$|ANAF$|APROAPE$|DISTANTA$|COANDA$|PERSONALUL|VIOLENT|GIMNAZI|TINERET|MATERIAL$|ACUTRONIC|DGASSPC|GRUPUL$|CONTABILITAT|ADMINISTRATIV|DREPT$|SOCIOLOGI|MURES$|EXAMEN|SEF$|ISBN|TRADUCER|NEUROCHIR|NCH$|PROGAZ|CONSULT$|CIAPA|CIAPV$|CIAPD$|CITO|CARPAD|CSEI|CRNM|KIT$|TURNU$|CASEI$|SALII$|FOND$|ANIVERSAR|ONOMASTIC|COPILUL|MINORUL|BENEFICIAR|PACIENT|PERSOAN|ACADEMICIAN|DECEDAT|DEFUNCT|EDUCATI|SENSUL|SOFER|TEHNIC$|DNA$|DNUL$)/;
const ACRONYM = /^(?:[A-Z]{2,7})$/;

/**
 * Whether a sequence of capitalised words is a person's name, by the lists.
 *
 * @param within a given name counts among this many first words
 */
const isName = (sequence: string, within = 2): boolean => {
  const all = wordsOf(sequence);
  const first = all[0];
  if (first === undefined || all.some((word) => ORG.test(word))) return false;
  if (
    !all.slice(0, within).some((word) => GIVEN.has(word)) &&
    !all.slice(0, 2).some((word) => SURNAMES.has(word))
  )
    return false;
  if (ACRONYM.test(first) && !/[AEIOUY]/u.test(first)) return false;
  const given = all.filter((word) => GIVEN.has(word)).length;
  const surnames = all.filter((word) => SURNAMES.has(word)).length;
  return (given >= 1 && (all.length >= 2 || /\p{Lu}\./u.test(sequence))) || surnames >= 2;
};

/**
 * A sequence can run on into ordinary words in capitals ("POPESCU ANA DIN CADRUL") or into the name
 * of an institution: cut there.
 */
const STOP =
  /^(?:DIN|DE|LA|IN|ÎN|CU|PENTRU|CONFORM|CNP|CADRUL|DATA|NECESAR\p{L}*|AFLAT\p{L}*|CENTRU\p{L}*|NASCUT\p{L}*|DOMICILIAT\p{L}*|CARE|PRIN|PE|SI|ȘI|ŞI|AVAND|INTERNAT\p{L}*|BUC|LEI|RON|SET|COD|NR|STR|JUD|COM|LOC|ANGAJAT\p{L}*|BENEFICIAR\p{L}*|PACIENT\p{L}*|MINOR\p{L}*|OPERATI\p{L}*|SECTIA|CONTRACT|REFERAT|FACTURA|OFERTA|PRET|TOTAL|SERVICII|TRANSPORT\p{L}*|MARFA|PRODUSE\p{L}*|VOR|VA|EMAIL|TEL|CERTIFICAT\p{L}*|CONDITI\p{L}*|OBIECT\p{L}*|ASIGUR\p{L}*|RUTA|SOLICITANT|RESPONSABIL|COMPARTIMENT\p{L}*|FACULTATE\p{L}*|STATIUNE\p{L}*|APARTAMENT|PERSOAN\p{L}*|INSTITUTIONALIZAT\p{L}*|SUMA|PERIOADA|CLASA|LUNA|FIIND|ESTE|SUNT|NOTA|RAPORT|SAU|FARA|TVA|IMPACT)$/iu;
const cut = (sequence: string): string => {
  let end = sequence.length;
  for (const { index, 0: word } of sequence.matchAll(/[\p{L}\p{M}.]+/gu))
    if (STOP.test(word.replace('.', '')) || (index > 0 && ORG.test(fold(word)))) {
      end = index;
      break;
    }
  return sequence.slice(0, end).replace(/[\s-]+$/u, '');
};

/** An institution's own staff who order or receive the goods. */
const STAFF =
  /responsabil\p{L}*\s+(?:de\s+)?achizi|resp\.?\s*ach|solicitant|facultat|postuniversit|universit(?!ar(?!\p{L}))|(?<!\p{L})UBB(?!\p{L})/iu;
const CONTACT = /persoan\p{L}*\s+de\s+contact[^.;]{0,40}$/iu;
/** A book: "Psihologia copilului - ...". */
const BOOK =
  /^(?:copilului|copiilor|bolnavului|pacientului|elevului|elevilor|victimei|copii|copil|elev)\s*[-.„"(]/iu;
/** The two shapes without a role count only in a text on care or health. */
const CARE =
  /ochelari|lentile|dioptri|analize|hemogram|hemoleuc|coproparaz|examen(?:e|ul)?\s+(?:medical|copro|psiho|psihi)|medicament|psiholog|psihoterap|psihiatr|kinetoterap|logoped|consulta[tțţ]i|tratament|protez[aă]|ortez|genunchier|handicap|dizabilit|spitaliz|(?<!\p{L})(?:[iî]nhum|[iî]nmorm)|sicriu|funerar|kineto|glicemi|centrul(?:ui)?\s+maternal|risc\s+maternal|plasament|adop[tțţ]i[ae]|test(?:e|ul|are)?\s+(?:ADN|genetic)|Ag\s*HBs|scutece|sabo[tțţ]i|toiag|(?<!\p{L})(?:CITO|CAbR\p{L}*|CABR|CRRN|CRRPH|CRPAH|CIAPAD|CRARSPA|LMP\p{L}*|M\.?F\.?|CAS|CZ|CIA)(?!\p{L})/u;
/** The same words in any case, without the homes' short names, which count in capitals only. */
const CARE_ANY = new RegExp(CARE.source.split('|(?<!\\p{L})(?:CITO')[0] ?? CARE.source, 'iu');
const inCare = (text: string): boolean => CARE.test(text) || CARE_ANY.test(text);
const FOR =
  /(?<!\p{L})(?:pentru|pt|ptr|ptru|lui)(?!\p{L})[ .:,-]{0,4}(?:-\s*)?(?:(?:aproape|distan[tțţ][aă])\s+)?(?:(?:dl|dna|d-na|d-l|domnul|doamna|decedatul|defunctul|defuncta|numit(?:ul|a))[ .:]{1,2})?/giu;
const NOT_FOR =
  /(?:contact|[iî]ntocmit)[^.;,]{0,40}$|(?:livr\p{L}*|curs\p{L}*|certificat\s+digital|semn[aă]tur|imprimant|toner|rechizit|mobilier|calculator|monitor|cartu[sș]|scaun(?!\s+(?:cu\s+rotile|rulant)))[^.;]{0,70}$/iu;
/** The look ahead keeps the time linear: the hyphen is in a word and between two. */
const BRACKET =
  /\((?=[\s\p{L}\p{M}-]{3,60}\))\s*((?:\p{L}[\p{L}\p{M}-]+)(?:[ -]+\p{L}[\p{L}\p{M}-]+){1,3})\s*\)/gu;
const BOOKS =
  /edi[tțţ]ia|literatur|povest|roman(?:ul|e)?\s|c[aă]r[tțţ]i|litera[ ,-]|editur|ISBN|autor(?!iz)|volum|doctrin|curs\s|certificat\s+digital|semn[aă]tur|imprimant|toner|cartu[sș]|calculator|deviz/iu;
/** What stands before the bracket: goods or a service for one person. */
const CARE_NEAR =
  /(?:ochelari|lentile|dioptri|kinetoterap|fizioterap|tecar|analiz[ae]|examinar|examen|hemo|psihoterap|psiholog|consulta[tțţ]i|medicament|sabo[tțţ]i|halat|genunchier|glezn|ortez|protez|scutece|beneficiar|(?<!\p{L})(?:CITO|CAbR\p{L}*|CABR|CRRN|CRRPH|CPV|LMP|MF|CAS|CZ|CIA|centrul(?:ui)? maternal))(?![^(]{0,60}(?:tel\.?|contact|facultat|editur))[^(]{0,70}$/iu;
const HOME = /(?<!\p{L})(?:MF|CAS|CASA|CIA|CITO|CTF|LMP|CRARSPA|CIAPAD|PROFIL)(?!\p{L})/iu;

const BRACKET_ROLE = /^(?:benefic?iar\p{L}*|pacient\p{L}*|minor\p{L}*|pentru|pt|ptr)\s+/iu;
/** "lui" counts behind an occasion or a treatment only. */
const OCCASION = /(?:anivers|onomast|zi(?:ua|lei)|tratament)\p{L}*\s+$/iu;

const titleCase = (text: string): string =>
  text.replace(
    /\p{L}[\p{L}\p{M}]*/gu,
    (word) => (word[0] ?? '').toUpperCase() + word.slice(1).toLowerCase()
  );
const holdsListedName = (sequence: string): boolean => {
  const all = wordsOf(sequence);
  return all.length >= 2 && all.some((word) => GIVEN.has(word) || SURNAMES.has(word));
};

/**
 * Behind these forms nearly only a person follows, so a common surname beside any other word in
 * capitals is enough.
 */
const STRONG =
  /^(?:minor(?:ul|ului|a|ei|ii|ilor|ele|elor)|pacient(?:ul|a|ei|ii)|benefic?iar(?:ul|a|ei|ii|ele)|numi[tțţ](?:ul|a|ei|ului|ii|ilor)|defunct(?:ul|a|ei|ului)|decedat(?:ul|a)|bolnav(?:ul|a|ei)|elev(?:ul|a|ei|ului)|copil(?:ul)|asistat(?:ul|a))(?!\p{L})/iu;
const isListed = (word: string): boolean =>
  SURNAMES.has(word) || MORE_SURNAMES.has(word) || GIVEN.has(word);
const isLikely = (sequence: string): boolean => {
  const all = wordsOf(sequence);
  return (
    all.length >= 2 &&
    all.length <= 4 &&
    !all.some((word) => ORG.test(word) || /^[^AEIOUY]+$/u.test(word)) &&
    all.slice(0, 2).some(isListed)
  );
};
/** Two listed names side by side and nothing else in capitals, or a surname and a given name last. */
const isLikelyFull = (sequence: string): boolean => {
  const all = wordsOf(sequence);
  if (all.length < 2 || all.length > 3 || all.some((word) => ORG.test(word))) return false;
  const [first = '', , third = ''] = all;
  return (
    all.slice(0, 2).every(isListed) ||
    ((SURNAMES.has(first) || MORE_SURNAMES.has(first)) && GIVEN.has(third))
  );
};
/** "Elevul Dima dintr-a saptea" and its like are books. */
const BOOK_TITLE = /^\s*dima\s*(?:dintr|citito|drume|[-–,.;"”)]|$)/iu;

// ── What is no private person ────────────────────────────────────────────────

/** "persoana" alone, without "beneficiara" or "cu handicap": it says nothing about care. */
const PERSON_ANY = /^persoan\p{L}*(?!\p{L}|\s+(?:beneficiar|cu\s))/iu;
/** Devices and certificates for the signature of an institution's staff. */
const SIGNATURE =
  /semn[aă]tur|cert(?:ificat\p{L}*)?\.?\s+digital|licen[tțţ][aăe]\s+electronic|digital\s+security|(?<!\p{L})token/iu;
/** An institution's own staff around "beneficiar" in a text that is not on care: a trip, a course, an office. */
const OFFICE =
  /rep\.?\s*ach|respons\p{L}*\s+achizi|hotel|(?<!\p{L})ruta(?!\p{L})|zbor|bilet|avion|garan[tțţ]ie|toner|refil|cartu[sș]|delegat|(?<!\p{L})curs(?!\p{L})|[iî]nscriere|cazare|deplasare|laptop|calculator|imprimant|buteli|(?<!\p{L})azot|gaze\s+tehn/iu;
const DIGITAL =
  /cert(?:ificat\p{L}*)?\.?\s+digital|semn[aă]tur\p{L}*\s+electronic|(?<!\p{L})token/iu;
/** A test or a treatment "for one person": counts for "persoana" only. */
const HEALTH = /covid|(?<!\p{L})PCR(?!\p{L})|medicina\s+muncii|recuperare\s+medical/iu;
/** "copii" and "elevi" stand in the names of hospitals, clubs, streets and parcels. */
const WEAK = /^(?:copii(?:i|lor)?|copil(?:ului)?|elev(?:i|ii|ilor|ului)?)(?!\p{L})/iu;
/** A place or a gift before such a word: no person. */
const PLACE =
  /(?:spital|sp\.?\s*clinic|clinic|palat|club|parc(?:ul)?(?!\p{L})|gr[aă]dini|[sșş]coal|liceu|colegi|cre[sșş][aă]|cent(?:ru|re)|loc\p{L}*\s+de\s+joac|sec[tțţ]i|(?<!\p{L})str(?:\.|ada|\s)|festival|concurs|olimpiad|pachet|dulciur|cadou|tab[aă]r|carte|c[aă]r[tțţ]i|atlas|poezi|roman|manual|paliativ|adul[tțţ])[^.;:]{0,60}$/iu;
/** Names that institutions and streets carry. */
const FAMOUS =
  /^(?:GRIGORE ALEXANDRESCU|ALBA IULIA|MIHAIL KOGALNICEANU|REGINA MARIA|CIPRIAN PORUM\p{L}*|ION CREANGA|MIHAI EMINESCU|AVRAM IANCU|VICTOR GOMOIU|MARTHA BIBESCU|MOS (?:NICOLAE|CRACIUN)|MIHAI BRAVU|MIHAI VITEAZU\p{L}*|MARIE CURIE|VICTOR BABES|DINU LIPATTI|ION SERBAN|CONSTANTIN BRANCUSI|GEORGE ENESCU|NICOLAE BALCESCU|HENRI COANDA|LUCIAN BLAGA|GEORGE COSBUC|VASILE ALECSANDRI|TUDOR VLADIMIRESCU)(?!\p{L})/u;
const isFamous = (sequence: string): boolean =>
  FAMOUS.test(fold(sequence).replace(/[^\p{L}]+/gu, ' '));
const CHILD_OR_HOME = /(?<!\p{L})(?:elev[aă]|elevul|minor[aă]?|copil|domicili\p{L}*)(?!\p{L})/iu;
const CONTACT_PERSON = /^persoan\p{L}*[\s.:,-]*(?:de\s+)?contact/iu;

/** Whether the role at `start` to `end` is followed by somebody or something else than a private person. */
const isNoPrivatePerson = (text: string, role: string, start: number, end: number): boolean => {
  if (/^(?:benef|persoan|numi)/iu.test(role) && SIGNATURE.test(text)) return true;
  if (
    /^benef/iu.test(role) &&
    !inCare(text) &&
    OFFICE.test(text.slice(Math.max(0, start - 130), end + 130))
  )
    return true;
  if (
    PERSON_ANY.test(role) &&
    !CHILD_OR_HOME.test(text.slice(end, end + 70)) &&
    (!(inCare(text) || HEALTH.test(text)) || CONTACT_PERSON.test(text.slice(start, end + 12)))
  )
    return true;
  return (
    WEAK.test(role) &&
    (BOOKS.test(text) ||
      PLACE.test(text.slice(Math.max(0, start - 90), start)) ||
      (/^(?:copii|elevi)(?!\p{L})/iu.test(role) && !/^\p{L}+\s?:/u.test(role)))
  );
};

/** The most names read one after the other behind one role. */
const NAMES_IN_A_ROW = 12;

/** The names from `from` on, joined by a comma, "si" or a slash. */
const namesFrom = (
  text: string,
  from: number,
  isPerson: (sequence: string) => boolean
): PrivateRange[] => {
  const out: PrivateRange[] = [];
  let at = from;
  for (let count = 0; count < NAMES_IN_A_ROW; count += 1) {
    NAME.lastIndex = at;
    const found = NAME.exec(text);
    if (found === null) break;
    const name = cut(found[0]);
    if (name === '' || isFamous(name) || !isPerson(name)) break;
    out.push({ start: at, end: at + name.length });
    NEXT.lastIndex = at + name.length;
    if (NEXT.exec(text) === null) break;
    at = NEXT.lastIndex;
  }
  return out;
};

const isStaff = (text: string, start: number, end: number): boolean =>
  CONTACT.test(text.slice(Math.max(0, start - 70), start)) ||
  STAFF.test(text.slice(Math.max(0, start - 130), end + 130));

const bracketName = (
  text: string,
  match: RegExpMatchArray & { index: number }
): PrivateRange | null => {
  const before = text.slice(Math.max(0, match.index - 100), match.index);
  const inside = match[1] ?? '';
  if (/facult|solicitant/iu.test(before) || /^(?:fost|dna|d-na|dl|supra|sub)/iu.test(inside))
    return null;
  if (!CARE_NEAR.test(before)) return null;
  const named = inside.replace(BRACKET_ROLE, '');
  const short = cut(titleCase(named));
  const name = /[ -]/u.test(short) ? short : named;
  if (HOME.test(name) || isFamous(name)) return null;
  if (!(isName(name) || isLikelyFull(name)) || !holdsListedName(name)) return null;
  const start = match.index + match[0].indexOf(named);
  return { start, end: start + name.length };
};

/** The names of private people, sorted and disjoint. */
export const personNameRanges = (text: string): PrivateRange[] => {
  const byStart = new Map<number, PrivateRange>();
  const add = (ranges: readonly PrivateRange[]): void => {
    for (const range of ranges) byStart.set(range.start, range);
  };
  for (const { index, 0: role } of text.matchAll(START)) {
    const end = index + role.length;
    if (BOOK.test(role)) continue;
    if (/^elevul/iu.test(role) && BOOK_TITLE.test(text.slice(end, end + 14))) continue;
    if (/^benef/iu.test(role) && isStaff(text, index, end)) continue;
    if (isNoPrivatePerson(text, role, index, end)) continue;
    const strong = STRONG.test(role);
    add(namesFrom(text, end, (name) => isName(name, 3) || (strong && isLikely(name))));
  }
  if (inCare(text) && !DIGITAL.test(text)) {
    for (const { index, 0: word } of text.matchAll(FOR)) {
      if (NOT_FOR.test(text.slice(Math.max(0, index - 90), index))) continue;
      if (/^lui/iu.test(word) && !OCCASION.test(text.slice(Math.max(0, index - 25), index)))
        continue;
      add(namesFrom(text, index + word.length, (name) => isName(name) || isLikelyFull(name)));
    }
    if (!BOOKS.test(text))
      for (const match of text.matchAll(BRACKET)) {
        const range = bracketName(text, match);
        if (range !== null) add([range]);
      }
  }
  const sorted = [...byStart.values()].sort((a, b) => a.start - b.start);
  return sorted.filter((range, at) => at === 0 || range.start >= (sorted[at - 1]?.end ?? 0));
};

/** The names to look for again, by their folded words of three letters and more. */
export interface KnownNames {
  readonly byWord: ReadonlyMap<string, readonly ReadonlySet<string>[]>;
}

/**
 * Names of one word are left out: a single word is no person. Of a sequence that ran on into other
 * words, only the listed ones count when there are two.
 */
export const knownNames = (names: readonly string[]): KnownNames => {
  const byWord = new Map<string, ReadonlySet<string>[]>();
  const seen = new Set<string>();
  for (const name of names) {
    const all = wordsOf(name);
    const listed = all.filter(isListed);
    const words = new Set(listed.length >= 2 ? listed : all);
    const key = [...words].sort().join(' ');
    if (words.size < 2 || seen.has(key)) continue;
    seen.add(key);
    for (const word of words) byWord.set(word, [...(byWord.get(word) ?? []), words]);
  }
  return { byWord };
};

interface Token extends PrivateRange {
  readonly word: string;
}

/** From the token at `from` on: the name's words side by side, each once. */
const runOf = (tokens: readonly Token[], from: number, words: ReadonlySet<string>): Token[] => {
  const run: Token[] = [];
  for (const token of tokens.slice(from, from + words.size)) {
    const last = run[run.length - 1];
    if (last !== undefined && token.start - last.end > 4) break;
    if (!words.has(token.word) || run.some(({ word }) => word === token.word)) break;
    run.push(token);
  }
  return run;
};

/**
 * The same person named again in the same record without a role: two of the name's words side by
 * side, in any order, whatever their case and accents. Ranges of two names can overlap.
 */
export const sameNameRanges = (text: string, { byWord }: KnownNames): PrivateRange[] => {
  if (byWord.size === 0) return [];
  const tokens: Token[] = [...text.matchAll(/[\p{L}\p{M}]+/gu)]
    .map(({ index, 0: word }) => ({ start: index, end: index + word.length, word: fold(word) }))
    .filter(({ word }) => word.length > 2);
  const out: PrivateRange[] = [];
  /** The first token of each name's next range: a range takes its words with it. */
  const next = new Map<ReadonlySet<string>, number>();
  tokens.forEach(({ start, word }, at) => {
    for (const words of byWord.get(word) ?? []) {
      if (at < (next.get(words) ?? 0)) continue;
      const run = runOf(tokens, at, words);
      const last = run[run.length - 1];
      if (run.length < 2 || last === undefined) continue;
      out.push({ start, end: last.end });
      next.set(words, at + run.length);
    }
  });
  return out;
};

// ── Home addresses ───────────────────────────────────────────────────────────

const NAME_BEFORE =
  /(?:\p{Lu}[\p{L}\p{M}-]{2,}[\s-]+\p{Lu}[\p{L}\p{M}.-]*|\p{Lu}{3,}[\s-]+\p{Lu}[\p{L}\p{M}.-]*)[^;]{0,70}$/u;
const COMPANY =
  /(?<!\p{L})(?:S\.?R\.?L|S\.A|CUI|C\.U\.I|persoan[aă]\s+juridic[aă]|direc[tțţ]i[ae]|[sșş]coal[aă]|gr[aă]dini[tțţ]|primari|comun[aă]\s+\p{Lu}\p{L}+\s+cu\s+domiciliul\/|DGASPC|asocia[tțţ]i|funda[tțţ]i)(?!\p{L})/iu;
/** "SA" is a company in capitals only ("fiica sa" is not). */
const COMPANY_SA =
  /(?<!(?:FIICA|FIUL|SO[TȚŢ]IA|MAMA|SORA|NEPOATA|CASA|LOCUIN[TȚŢ]A)\s)(?<!\p{L})SA(?!\p{L})/u;
const RESIDENCE =
  /(?<!\p{L})(?:domiciliat[aăeiţț]*|cu\s+domiciliul|cu\s+ultimul\s+domiciliu(?:\s+cunoscut)?|domiciliul?|f[aă]r[aă]\s+forme\s+legale)(?!\s*(?:fiscal|\/|\(?a\)?sediul))(?!\p{L})/giu;
const PART =
  '(?:(?:strada|str|bulevardul|bd|b-dul|bdul|calea|aleea|al|[sșş]os(?:eaua)?|pia[tțţ]a|p-[tțţ]a|splaiul|intrarea|cartierul|cart)(?!\\p{L})\\.?\\s*(?:(?!\\s(?:nr|bl|sc|ap|jud|la)(?!\\p{L})|\\s-\\s)[^,;()]){2,45}|(?:nr|num[aă]rul|bl|bloc(?:ul)?|sc|scara|et|etaj(?:ul)?|ap|apt|apart|apartament(?:ul)?|parcela|st)(?!\\p{L})\\.?\\s*\\p{L}{0,12}(?:\\s?\\p{Nd}{1,4}\\p{L}{0,2})?(?:\\s?[/–-]\\s?\\p{L}?\\p{Nd}{1,4}\\p{L}?){0,2}(?!\\p{Nd})(?:\\s\\p{Lu}(?![\\p{L}.]))?)';
const STREET = new RegExp('(?<!\\p{L})' + PART + '(?:[\\s,.;–-]{1,4}' + PART + '){0,6}', 'giu');
/** Another number, a court file or a decision between the word and the street: no address. */
const NOT_AN_ADDRESS = /;|dosar|cadastr|(?<!\p{L})cad\.|hot[aă]r[aâ]r|HCL|(?<!\p{L})ID(?!\p{L})/iu;

/**
 * "domiciliat în <place>, str. ..., nr. ..." behind a person's name: the street, number, block and
 * flat. The town or village stays.
 */
export const homeAddressRanges = (text: string): PrivateRange[] => {
  const out: PrivateRange[] = [];
  for (const { index, 0: word } of text.matchAll(RESIDENCE)) {
    const before = text.slice(Math.max(0, index - 110), index);
    if (!NAME_BEFORE.test(before) && !/\[cod personal\][\s.,;]*$/u.test(before)) continue;
    if (COMPANY.test(before) || COMPANY_SA.test(before)) continue;
    const from = index + word.length;
    const near = text.slice(from, from + 170);
    STREET.lastIndex = 0;
    const street = STREET.exec(near);
    if (street === null || street.index > 90) continue;
    if (NOT_AN_ADDRESS.test(near.slice(0, street.index + 1))) continue;
    const start = from + street.index;
    out.push({ start, end: start + street[0].trimEnd().length });
  }
  return out;
};
