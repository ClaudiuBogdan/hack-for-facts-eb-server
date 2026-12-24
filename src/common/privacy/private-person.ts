/**
 * Private people in the text of a purchase, a notice or a contract award: a name that stands behind a
 * role ("pacienta", "minorul", "beneficiara", "numitii"), after "pentru", a birthday or in brackets in
 * a text on care or health, or bare in a short text on a service for one person; and the street part
 * of a named person's home address. Ordinary words, institutions, companies, books, providers and an
 * institution's own staff are left.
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
  '(?:minor(?:ul|a|ei|ului|ii|ilor|i|e|ele|elor)?|pacient(?:ul|a|ei|ului|i|ii|ilor|e|ele|elor)?|benefic?iar(?:ul|a|ei|ului|i|ii|ilor|e|ele|elor)?|benef(?=[\\s.:–-])|numi[tțţ](?:ul|a|ei|ului|ii|ilor|ele|elor)|asistat(?:ul|a|ei|ului|ii|ilor)|bolnav(?:ul|a|ei|ului|ii|ilor|i)?|defunct(?:ul|a|ei|ului|ii|ilor)?|decedat(?:ul|a|ei|ului|ii|ilor)?|victim(?:a|ei|ele|elor)|copil(?:ul|ului|a|ei)?|copii(?:i|lor)?|elev(?:ul|a|ei|ului|ii|ilor|i|e|ele|elor)?|t[aâ]n[aă]r(?:ul|a|ului|ei)|rezident(?:ul|a|ei|ului)|persoan(?:a|ei|ele|elor)(?:\\s+(?:beneficiar[aă]|cu\\s+(?:handicap|dizabilit[aă][tțţ]i)))?)';
const AFTER =
  '(?=[\\s:,.;•("„“”\'/–—-])[\\s:,.;•("„“”\'/–—-]{0,6}(?:(?:pe\\s+)?nume(?:le)?(?:\\s+(?:[sș]i|/)\\s+prenume(?:le)?)?[\\s:.-]{1,4}|(?:domnul|doamna|dl|dna|d-na|d-l|minor(?:ul|a)|copil(?:ul|a))[\\s.:]{1,3})?';
const WORD = '(?:\\p{Lu}[\\p{Ll}\\p{M}]{2,}|\\p{Lu}{3,})';
const SEQ =
  '(?:' +
  WORD +
  '|\\p{Lu}\\.)(?:[\\s-]{1,3}(?:' +
  WORD +
  '|\\p{Lu}\\.(?!\\p{L})))(?:(?:[^\\S\\r\\n]|-){1,3}(?:' +
  WORD +
  '|\\p{Lu}\\.(?!\\p{L}))){0,3}';
const START = new RegExp('(?<!\\p{L})' + ROLE + AFTER, 'giu');
const NAME = new RegExp(SEQ, 'uy');
const NEXT =
  /(?:\s*\(\p{Nd}{1,3}\s*(?:de\s+)?ani\))?(?:\s*,\s*(?:respectiv,?\s+)?|\s+(?:[sșş]i|SI|ȘI|ŞI)\s+|\s*;\s*|\s*\/\s*|[^\S\r\n]*[\r\n]+\s*(?:(?:\p{Nd}{1,2}[.)]|[-•*])\s*)?)(?:(?:minor(?:ul|a|ii)|pacient(?:ul|a)|beneficiar(?:ul|a)|[Dd]na|[Dd]-na|[Dd]l|DNA|DL|doamna|domnul)[\s.]+)?/uy;
/** Words of institutions, places and goods: a sequence that holds one is no person. */
const ORG =
  /^(?:SPITAL|INSTITUT|SCOAL|SCOLI|LICEU|LICEE|CENTR|COLEGI|FUNDATI|ASOCIATI|STRAD|STR$|BD$|BULEVARD|COMUN|ORAS|MUNICIPI|JUDET|UNIVERSIT|GRADINIT|CRESA|SF$|SFANT|SFINT|SFIN|TEATR|PRIMARI|SRL|DIRECT|SERVICI|MINISTER|CASA$|COMPLEX|PROGRAM|PROIECT|POLICLINIC|CLINIC|SANATORI|BISERIC|PAROHI|MANASTIR|CAMIN|SECTI|SECTIA|INSPECTORAT|PENITENCIAR|TRIBUNAL|JUDECATORI|SOCIETAT|COMPANI|IMPEX$|REGIA|MUZEU|BIBLIOTEC|PIATA|CARTIER|SAT$|SATUL|LOCALITAT|AGENTI|UAT$|DGASPC|DAS$|CTF$|MF$|CIA$|UM$|CABINET|FARMACI|PARC$|STADION|SALA$|BAZA$|CRESTIN|FORD$|DACIA$|HEALTH|MEDICAL|CARAS$|SPLAI|LMP$|CSR$|CSS$|CSC$|CSSCF$|CRSS$|PNI$|CAS$|CRA$|CJAM$|STATIUNE|DEPARTAMENT|BIROU|BIROUL|LABORATOR|FACULTAT|RECTORAT|DECANAT|APARAT|SENZOR|EDITUR|RESPONSABIL|SOLICITANT|ACHIZIT|SPERANT|REPUBLIC|MATERNITAT|AMBULATOR|AMBULANT|FIAT$|IARNA$|CABR$|ODOBESTI|MARASESTI|PANCIU|FOCSANI|COTESTI|JARISTEA|VENTILATOR|BALON$|SKODA|CULOARE|ULEI$|SALAM$|DOAMNA$|MATERNAL|VILA$|LOCUINT|LOCUINTA|PROTEJAT|CPVI|CPV$|CAIVTPANE|SMART$|TIP$|ALOE$|METODA$|VARIANT|REINNOIRE|REIINOIRE|HISTEROSCOP|PLUS$|INGG|INCDS|SERV$|COPII|SAL$|CALEA$|ALEEA|CINEMA|ELECTROCENTRAL|CULTUR|SOARELUI$|VODA$|FOST$|CATEDR|GRUP$|MONUMENT|STATUI|BLOC$|CARTIERUL|CASETA|MODUL|MODEL|SERIA$|MONITOR|EKG$|ECG$|ELECTROCARD|CABLU|UNITAT|CSEI$|GENUNCHI|ACUMULATOR|SECVENTIER|IMIGRARI|CIOCOLAT|CHIMIE$|LITERE$|ANAF$|APROAPE$|DISTANTA$|COANDA$|PERSONALUL|VIOLENT|GIMNAZI|TINERET|MATERIAL$|ACUTRONIC|DGASSPC|GRUPUL$|CONTABILITAT|ADMINISTRATIV|DREPT$|SOCIOLOGI|MURES$|ARENA$|GYM$|FIZICA$|UNIVES|EXAMEN|SEF$|ISBN|TRADUCER|NEUROCHIR|NCH$|PROGAZ|CONSULT$|CIAPA|CIAPV$|CIAPD$|CITO|CARPAD|CSEI|CRNM|KIT$|TURNU$|CASEI$|SALII$|FOND$|ANIVERSAR|ONOMASTIC|COPILUL|MINORUL|BENEFICIAR|PACIENT|PERSOAN|ACADEMICIAN|DECEDAT|DEFUNCT|EDUCATI|SENSUL|SOFER|TEHNIC$|DNA$|DNUL$)/;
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
 * A sequence can run on into ordinary words in capitals ("POPESCU HADASA DIN CADRUL") or into the name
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
  /^(?:copilului|copiilor|bolnavului|pacientului|elevului|elevilor|elevii|copiii|victimei|copii|copil|elev)\s*[-–—.„"(/]/iu;
/** The two shapes without a role count only in a text on care or health. */
const CARE =
  /ochelari|lentile|dioptri|analize|hemogram|hemoleuc|coproparaz|examen(?:e|ul)?\s+(?:medical|copro|psiho|psihi)|medicament|psiholog|psihoterap|psihiatr|kinetoterap|logoped|consulta[tțţ]i|tratament|protez[aă]|ortez|genunchier|handicap|dizabilit|spitaliz|(?<!\p{L})(?:[iî]nhum|[iî]nmorm)|sicriu|funerar|kineto|glicemi|centrul(?:ui)?\s+maternal|risc\s+maternal|plasament|adop[tțţ]i[ae]|test(?:e|ul|are)?\s+(?:ADN|genetic)|Ag\s*HBs|scutece|sabo[tțţ]i|toiag|(?<!\p{L})(?:CITO|CAbR\p{L}*|CABR|CRRN|CRRPH|CRPAH|CIAPAD|CRARSPA|LMP\p{L}*|M\.?F\.?|CAS|CZ|CIA)(?!\p{L})/u;
/** The same words in any case, without the homes' short names, which count in capitals only. */
const CARE_ANY = new RegExp(CARE.source.split('|(?<!\\p{L})(?:CITO')[0] ?? CARE.source, 'iu');
const inCare = (text: string): boolean => CARE.test(text) || CARE_ANY.test(text);
const FOR =
  /(?<!\p{L})(?:pentru|pt|ptr|ptru|lui)(?!\p{L})[ .:,-]{0,4}(?:-\s*)?(?:(?:aproape|distan[tțţ][aă])\s+)?(?:(?:dl|dna|d-na|d-l|domnul|doamna|decedatul|defunctul|defuncta|numit(?:ul|a)|sportiv(?:ul|a))[ .:]{1,3})?/giu;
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
  /^(?:GRIGORE ALEXANDRESCU|ALBA IULIA|MIHAIL KOGALNICEANU|REGINA MARIA|CIPRIAN PORUM\p{L}*|ION CREANGA|MIHAI EMINESCU|AVRAM IANCU|VICTOR GOMOIU|MARTHA BIBESCU|MOS (?:NICOLAE|CRACIUN)|MIHAI BRAVU|MIHAI VITEAZU\p{L}*|MARIE CURIE|VICTOR BABES|DINU LIPATTI|ION SERBAN|CONSTANTIN BRANCUSI|GEORGE ENESCU|NICOLAE BALCESCU|HENRI COANDA|LUCIAN BLAGA|GEORGE COSBUC|VASILE ALECSANDRI|TUDOR VLADIMIRESCU|GRIGORE VIERU|MATEI BASARAB|IULIU HATIEGANU|GHEORGHE DIMA|GHEORGHE LAZAR|ZAHARIA STANCU|ECATERINA VARGA|ADY ENDRE|BERDE MOZES|KOROSI CSOMA|EMIL VERZA|TONI MORRISON)(?!\p{L})/u;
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

// ── A name without a role ─────────────────────────────────────────────────────

/** A birthday or a name day, in a text on care or with a cake. */
const DAY =
  /(?<!\p{L})(?:anivers[aă]r\p{L}*|onomastic\p{L}*|ziua|zilei|zile(?:le)?(?=\s+(?:de\s+na[sșş]t|onomast)))(?:\s+(?:de\s+na[sșş]tere|onomastic\p{L}*|a|lui|benef\p{L}*))*[\s.:,–-]{1,4}/giu;
const CAKE = /(?<!\p{L})tort/iu;
const TALE = /povestir|(?<!\p{L})ed\./iu;
/** What one person receives: a treatment, an examination, a burial, the valuation of a plot. */
const SERVICE =
  /fizioterap|kinetoterap|(?<!\p{L})te[ck]ar(?!\p{L})|(?<!\p{L})RMN(?!\p{L})|ecografi|[iî]nhumar|sicriu|servicii\s+funerar|ochelari\s+de\s+vedere|ram[aăe]\s+(?:de\s+)?ochelari|urocultur|sumar\s+(?:de\s+)?urin|VDRL|anti[ -]*H[CI]V|HBs|coproparaz|coprocult|exudat|hemoleuc|psihoterap|laserterap|magnetoterap|electroterap|crioterap|limfomasaj|ultrasunet|unde\s+scurte|shockwave|infiltra[tțţ]i|artroscopi|(?<!\p{L})menisc|ortez|recuperare\s+medical|recuperare\s+sportiv|analiz[ae]\s+medical|consult(?:a[tțţ]i[ei]|ul)?\s+(?:medical|cardio|orto|EKG|de\s+special)|control\s+medical|examen\s+(?:medical|psiho)|aviz\s+(?:medic|psiho)|siguran[tțţ]a\s+(?:circ|transp)|(?:asisten[tțţ][aă]|servicii)\s+social[eă]?\s+(?:cu\s+cazare|pentru)|evaluare\s+(?:[\p{L}]+\s+){0,2}teren|ortopedie|imagistic|(?<!\p{L})analiz[ae](?!\p{L}|\s+(?:de\s+)?(?:risc|ap[aăe]|sol|gaz|chimic|microbio|fizico|probe|produs|aliment|lapte))|cazare\s+(?:pt\.?\s+|pentru\s+)?sportiv|sabo[tțţ]i\s+medical|terapi[ae]\s+(?:tens|ozon|laser)|acid\s+hialuronic|procedura\s+(?:limfo|crio|PRP|tecar|medical)|kineto/iu;
/** Behind these words only that person stands: one listed given name beside a word of no list is enough. */
const TREATMENT =
  /(?:fizioterap\p{L}*|kinetoterap\p{L}*|te[ck]ar|shockwave|ozon|(?<!\p{L})RMN(?!\p{L})[^,;:(]{0,40}|ecografi[ei][^,;:(]{0,40}|[iî]nhumar\p{L}*|ochelari\s+de\s+vedere(?:\s+(?:aproape|distan[tțţ][aă]))?|(?:magneto|electro|laser|crio)terap\p{L}*|ultrasunet|unde\s+scurte|anti[ -]*H[CI]V|urocultur\p{L}*|recuperare\s+medical\p{L}*|medicale?|menisc|sportiv(?:ul|a|ei|ului)?|consult\s+EKG|evaluare\s+(?:[\p{L}]+\s+){0,2}teren(?:\s+[\p{L}]+){0,2}\s+[\d.,]+\s*mp|cazare)[\s:.,(–-]{1,5}(?:(?:pentru|pt|ptr)[\s.:-]{1,3})?(?:(?:dl|dna|d-na|domnul|doamna|sportiv(?:ul|a)?)[\s.:-]{1,3})?$/iu;
/** Words in capitals that are no surname although they stand in no list. */
const COMMON =
  /^(?:SERVICI|PACHET|ACHIZIT|MEDIC|SPORT|HANDBAL|FOTBAL|VOLEI|BASCHET|TENIS|JUDO|GENUNCH|GLEZN|UMAR|COLOAN|CERVICAL|LOMBAR|DORSAL|TORAC|ABDOM|PELVI|CRANI|CEREBR|CARDI|TIROID|MAMAR|SOLD|PICIOR|GAMBA|COAPS|MANA|COT$|DREPT|STANG|NATIV|CONTRAST|GENERAL|COMPLET|SOCIAL|TERAPI|TECAR|TEKAR|LASER|PROCEDUR|SEDINT|ANALIZ|EXAMEN|CONTROL|CONSULT|EVALUAR|RAPORT|TEREN|LEVANT|GRUPA|ECHIPA|LOTUL|CLUB|CSM|CONFORM|PENTRU|COPII|ADULT|SENIO|JUNIO|MASCULIN|FEMININ|SANGE|URIN|TUBUR|STERIL|PROBE|TEST|KIT|GEL|APARAT|DOMENIU|EXTRAVIL|INTRAVIL|CLADIR|CONSTRUC|PLASTIC|PRIVAT|PUBLIC|RAMA|LENTIL|VEDERE|APROAPE|DISTANT|OCHELAR|UNIVERS|PROGRES|PREMIUM|SMART|ALOE|VERA|BIO|ECO|PLUS|FORTE|SISTEM|PRODUS|MASA|SALTEA|SCAUN|PAT|REACTIV|CENTRAL|SECTOR|ZON|PARCEL|CALEA|DRUM|LAC|PADUR|MUNTE|IZVOR|VALEA|BAIL|TARG|MARE$|MIC$|NOU|VECHI|SUD|NORD|EST$|VEST$|INFERIO|SUPERIO|FUNERAR|SICRI|COVID|ORTOPED|CRUCE|PERIODIC|ANGAJARE|ADMINISTRATOR|PERS$|SENZITIV|TRUSA|CONTRACT|FACTUR|OFERTA|REFERAT|ANEXA|LUNA|ANUL|SEMESTR|TRIMESTR)/;
/** Before the name: a place, a home, a school, a brand, somebody who works there. */
const NOT_NAME =
  /(?:(?<!\p{L})(?:str|strada|bd|bdul|b-dul|bulevardul|calea|aleea|splaiul|[sșş]os|pia[tțţ]a|cartier\p{L}*|comuna|com|sat|satul|ora[sșş]\p{L}*|municipiul|mun|loc|localit\p{L}*|jud\p{L}*|uat|prim[aă]ri\p{L}*|lic|liceu\p{L}*|colegi\p{L}*|c\.?n|c\.?t|l\.?t|gr|[sșş]c|[sșş]coal[aă]|[sșş]colii|gimn\p{L}*|tehn\p{L}*|teor\p{L}*|na[tțţ]ional|gr[aă]dini[tțţ]\p{L}*|cre[sșş]\p{L}*|spital\p{L}*|clinic\p{L}*|policlinic\p{L}*|cent(?:ru\p{L}*|re\p{L}*)|cas[aă]|casei|c[aă]min\p{L}*|muzeu\p{L}*|teatr\p{L}*|bibliotec\p{L}*|universit\p{L}*|umf|institut\p{L}*|funda[tțţ]i\p{L}*|asocia[tțţ]i\p{L}*|cupa|memorial\p{L}*|festival\p{L}*|concurs\p{L}*|premiul|sala|stadion\p{L}*|baz[aăe]i?|parc\p{L}*|bloc\p{L}*|complex\p{L}*|penitenciar\p{L}*|m[aă]n[aă]stir\p{L}*|biseric\p{L}*|parohi\p{L}*|capel\p{L}*|sf|sf[aâîi]nt\p{L}*|sfin[tțţ]i\p{L}*|modul\p{L}*|locuin[tțţ]\p{L}*\s+(?:maxim\s+)?protejat\p{L}*|LMP\p{L}*|LPP?P?AD|LM|LP|CTF|CAS|CIA\p{L}*|C[AR]RPAD|CAbR\p{L}*|CRRN|CRRPH|CRRPAD|CPVI\p{L}*|CPVD?|CPVID|MF|CP|CSEI|CJRAE|CITO|CMC|C\.?S\.?|CSS|C\.?S\.?C|CSRC\p{L}*|CRSS|CSM|CSU|DGASPC|LPM|CCM|prof\p{L}*|antrenor\p{L}*|dr|drd|doctor\p{L}*|medic(?:ul|ului)?|asistent\p{L}*\s+medical\p{L}*|psiholog|conf|lect|ing|sef|director\p{L}*|coord\p{L}*|autor\p{L}*|respons\p{L}*|proiect\p{L}*|marca|model|tip|disc\p{L}*|contact|erou\p{L}*|slt|cpt|mr|general|ISBN|PFA|cabinet\p{L}*(?:\s+\p{L}+){0,3}|EV|evaluator)(?!\p{L})[\s.,:"„”“'’()/-]{0,4})(?:\p{L}[\p{L}\p{M}]*[ .-]+){0,1}$/iu;
/** The name of a school or a museum, up to four words long. */
const INSTITUTION =
  /(?<!\p{L})(?:liceu\p{L}*|colegi\p{L}*|[sșş]coal[aă]|[sșş]colii|gr[aă]dini[tțţ]\p{L}*|academi\p{L}*|muzeu\p{L}*|teatr\p{L}*|memorial\p{L}*|bazin\p{L}*|UMF)[\s"„”-]{1,3}(?:[\p{L}\p{M}]+[\s"„”-]{1,3}){0,4}$/iu;
const PROJECT =
  /proiect|adnotat|comentat|(?<!\p{L})vol\.?\s*(?:\p{Nd}|[IVX])|(?<!\p{L})ed\.?\s?\p{Nd}|cartea(?!\s+de\s+ident)|(?<!\p{L})autor(?!iz)|lucr[aă]rii|\(coord|doctoral|cursant|participant|medici\s+rez|acordare\s+premi|\p{Nd}{3,5}\(\p{Nd}{2,4}|psihologic[aă]?\s*-\s*\p{Lu}\p{Ll}+\s+\p{Lu}\p{Ll}+,|(?<!\p{L})(?:PN|PCE|PED|FDI|CNFIS|AAL)(?!\p{L})|disc(?:iplina)?[. ]|doctorand|toxicolog|farmac|ansamblul|(?<!\p{L})curs(?!\p{L})|formare\s+prof|transport\s+sportiv|masa\s+servit|(?<!\p{L})prof(?!\p{L})|steril\s+in\s+tub|comemor|monument|erou|tiraj|(?<!\p{L})studii|(?<!\p{L})(?:CCA|CMC|CREDE)(?!\p{L})|articole\s+de\s+birou|spectacol|masterclass|tratat\s+de|comportamental|(?<!\p{L})CSN(?!\p{L})|(?<!\p{L})gala(?!\p{L})/iu;
/** Who can be called, who ordered, who treats or values. */
const PROVIDER =
  /(?:contact|solicitant|[iî]ntocmit|semnat|recomand|doctorul|(?<!\p{L})(?:[sșş]ef(?:ul|a)?|PFA|P\.F\.A|CMI|C\.M\.I|II|I\.I|tel|prestator|furnizor|executant)(?!\p{L}))[^;]{0,45}$/iu;
/** Given names and surnames that are ordinary words, places or brands too. */
const PAIR_STOP =
  /^(?:ANA|IULIA|DALIA|VICTORIA|DACIA|FELIX|SEVERIN|ALBA|COLOR|LASER|STANDARD|CLASSIC|BELLA|SENI|BABY|HAPPY|PLUS|PETRI|PASTEUR|PAUL|ELISA|MIHAIL|SALIGNY|DUCADAM|CARAS|EMG|TIMIS|ARAD|CLUJ|MURES|BIHOR|SALAJ|NEAMT|OLIMPIA|STEAUA|RAPID|VOLUNTARI|URGENTA|STANGA?|DREAPTA|DREPT|STANG|DORSAL|CERVICAL|LOMBAR|TOTAL|LEGEA|LOT|SECTIA|ECHIPA|JUNIORI|JUNIOARE|SENIORI|SENIOARE|MASCULIN|FEMININ|FOTBAL|HANDBAL|VOLEI|BASCHET|RUGBY|TENIS|MASA|NATATIE|ATLETISM|TRIATLON|JUDO|FUTSAL|LUPTE|BOX|IANUARIE|FEBRUARIE|MARTIE|APRILIE|MAI|IUNIE|IULIE|AUGUST|SEPTEMBRIE|OCTOMBRIE|NOIEMBRIE|DECEMBRIE|SERVICII|PACHET|SEDINTE|TERAPIE|PROCEDURA|TEREN|EVALUARE|MARIA|SFANTA|GEORGE|ROMAN|TRAIAN|DECEBAL|BUCUR)$/;
/** Schools, streets and houses carry these names. */
const NAMESAKE =
  /^(?:NICU GANE|ION MINCU|EDMOND NICOLAU|ANA ASLAN|IOAN SLAVICI|MARIN PREDA|CAMIL RESSU|BARBARA STAMM|LIA MANOLIU|KARL STORZ|IOAN LASCAR|ION STERE|IOAN ALEXANDRESCU)$/;
/** Behind the name: a company's form or a profession, or the number of a street. */
const BUSINESS_BEHIND =
  /^[\s,(-]{1,4}(?:P\.?F\.?A|I\.?I|S\.?R\.?L|S\.?C|C\.?M\.?I|medic|psiholog|evaluator|cabinet|expert)(?!\p{L})/iu;
const NUMBER_BEHIND =
  /^[\s\p{L}"”]{0,20}[ ,]{0,2}(?:nr|FN)(?!\p{L})|^[ ,]{1,3}\p{Nd}{1,3}\s*(?:-|$)/iu;
/** Between one such name and the next. */
const JOINED = /^[\s,;/-]{1,5}(?:(?:[sșş]i|SI|ȘI)[\s-]{1,3})?$/u;
/** The end of a compound that is a service, no name. */
const SERVICE_WORD =
  /TERAP|CULTUR|INHUM|MENISC|ANGIO|PROCED|SCOPI|GRAFI|LOGI|GRAMA|MASAJ|SONIC|SUNET|SCURTE|WAVE|SECTI|ECHIP|SPORT|JUCAT|PRP|EKG/;
/** Longer texts name buildings, laws and offices: there the bare name does not count. */
const SHORT_TEXT = 160;
const SEQUENCES = new RegExp('(?<![\\p{L}\\p{M}])' + SEQ, 'gu');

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

interface NameWord extends PrivateRange {
  readonly word: string;
}

/** The capitalised words of a sequence that stands at `from`. */
const capitalWords = (sequence: string, from: number): NameWord[] =>
  [...sequence.matchAll(/\p{Lu}[\p{L}\p{M}]+/gu)].map(({ index, 0: word }) => ({
    start: from + index,
    end: from + index + word.length,
    word: fold(word),
  }));
const isSideBySide = (text: string, one: PrivateRange, other: PrivateRange): boolean =>
  /^[ -]{1,3}$/u.test(text.slice(one.end, other.start));
const isBarred = (word: string): boolean => ORG.test(word) || STOP.test(word);
/** A word of no list that can be a surname. */
const canBeName = (word: string): boolean =>
  word.length > 2 && /[AEIOUY]/u.test(word) && !COMMON.test(word);

/** Whether two words side by side name a person: both listed, or one of them behind a treatment. */
const isNamePair = (one: string, other: string, treated: boolean): boolean => {
  const counts = (word: string): boolean =>
    (isListed(word) && word.length > 2) || (treated && canBeName(word));
  if (!counts(one) || !counts(other) || isBarred(one) || isBarred(other)) return false;
  if (!GIVEN.has(one) && !GIVEN.has(other)) return false;
  // A test is called like that.
  if (one === 'ELISA' || other === 'ELISA') return false;
  const isSurname = SURNAMES.has(other) || MORE_SURNAMES.has(other);
  return !PAIR_STOP.test(one) || (isSurname && !PAIR_STOP.test(other));
};

/** Whether a pair is the name of a place, a provider or a person at work, not of who is treated. */
const isSomebodyElse = (text: string, one: NameWord, other: NameWord): boolean => {
  const pair = `${one.word} ${other.word}`;
  const before = text.slice(Math.max(0, one.start - 60), one.start);
  const behind = text.slice(other.end);
  return (
    NAMESAKE.test(pair) ||
    FAMOUS.test(pair) ||
    /["„“”]\s*$/u.test(text.slice(0, one.start)) ||
    NOT_NAME.test(before) ||
    INSTITUTION.test(before) ||
    PROVIDER.test(before) ||
    BUSINESS_BEHIND.test(behind) ||
    NUMBER_BEHIND.test(behind)
  );
};

/** The first name among the words of one sequence; `last` is where the name before it ended. */
const serviceName = (
  text: string,
  words: readonly NameWord[],
  last: number | null
): PrivateRange | null => {
  for (const [at, one] of words.entries()) {
    const other = words[at + 1];
    if (other === undefined) return null;
    if (!isSideBySide(text, one, other) || one.word === other.word) continue;
    const treated =
      TREATMENT.test(text.slice(Math.max(0, one.start - 90), one.start)) ||
      (last !== null && one.start >= last && JOINED.test(text.slice(last, one.start)));
    if (!isNamePair(one.word, other.word, treated)) continue;
    if (isSomebodyElse(text, one, other)) return null;
    let end: PrivateRange = other;
    for (const next of words.slice(at + 2, at + 5)) {
      const goesOn =
        isSideBySide(text, end, next) &&
        (isListed(next.word) || (treated && canBeName(next.word))) &&
        !isBarred(next.word) &&
        (!PAIR_STOP.test(next.word) || GIVEN.has(next.word));
      if (!goesOn) break;
      end = next;
    }
    if (BUSINESS_BEHIND.test(text.slice(end.end))) return null;
    // Two given names: a word of no list right before them is the surname.
    const before = words[at - 1];
    const hasSurnameBefore =
      before !== undefined &&
      !SURNAMES.has(one.word) &&
      !SURNAMES.has(other.word) &&
      /^ {1,2}$/u.test(text.slice(before.end, one.start)) &&
      !SERVICE_WORD.test(before.word) &&
      canBeName(before.word) &&
      !isBarred(before.word) &&
      !PAIR_STOP.test(before.word);
    return { start: hasSurnameBefore ? before.start : one.start, end: end.end };
  }
  return null;
};

/** The names that stand bare in a short text on a service for one person. */
const serviceNames = (text: string): PrivateRange[] => {
  if (text.length > SHORT_TEXT || !SERVICE.test(text)) return [];
  if (BOOKS.test(text) || DIGITAL.test(text) || PROJECT.test(text) || STAFF.test(text)) return [];
  const out: PrivateRange[] = [];
  for (const { index, 0: sequence } of text.matchAll(SEQUENCES)) {
    const last = out[out.length - 1]?.end ?? null;
    const name = serviceName(text, capitalWords(sequence, index), last);
    if (name !== null) out.push(name);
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

/** The ranges in their order, those that overlap as one. */
const joined = (ranges: readonly PrivateRange[]): PrivateRange[] => {
  const out: PrivateRange[] = [];
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    const before = out[out.length - 1];
    if (before === undefined || range.start >= before.end) out.push(range);
    else if (range.end > before.end) out[out.length - 1] = { start: before.start, end: range.end };
  }
  return out;
};

/** The names of private people, sorted and disjoint. */
export const personNameRanges = (text: string): PrivateRange[] => {
  const byStart = new Map<number, PrivateRange>();
  // Of two finds that start at one place, the longer holds the whole name.
  const add = (ranges: readonly PrivateRange[]): void => {
    for (const range of ranges)
      if (range.end > (byStart.get(range.start)?.end ?? 0)) byStart.set(range.start, range);
  };
  for (const { index, 0: role } of text.matchAll(START)) {
    const end = index + role.length;
    if (BOOK.test(role)) continue;
    if (/^elevul/iu.test(role) && BOOK_TITLE.test(text.slice(end, end + 14))) continue;
    if (/^benef/iu.test(role) && isStaff(text, index, end)) continue;
    if (isNoPrivatePerson(text, role, index, end)) continue;
    // A name in quotation marks behind "numit" is a thing's.
    if (/^numi/iu.test(role) && /[„“”"]\s*$/u.test(role)) continue;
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
  if (CAKE.test(text) || (inCare(text) && !BOOKS.test(text) && !TALE.test(text)))
    for (const { index, 0: word } of text.matchAll(DAY))
      add(namesFrom(text, index + word.length, (name) => isName(name) || isLikelyFull(name)));
  add(serviceNames(text));
  return joined([...byStart.values()]);
};

/** The name of a practice or a sole trader, not of a person alone: only its listed words count. */
const BUSINESS =
  /^(?:PFA|INTREPRIND|INDIVIDUAL|FAMILIAL|BIROU|EXPERT|NOTAR|AVOCAT|MEDIC|EVALUAT|PSIHOLOG|PERSOAN|AUTORIZAT)/;

/** A name by its folded words of three letters and more. */
interface KnownName {
  readonly words: ReadonlySet<string>;
  /** A place counts only with a listed word in it: the name can have run on into other words. */
  readonly needsListed: boolean;
}

/** The names to look for again, by each two of their words. */
export interface KnownNames {
  readonly byPair: ReadonlyMap<string, readonly KnownName[]>;
}

const pairOf = (one: string, other: string): string =>
  one < other ? `${one} ${other}` : `${other} ${one}`;

/**
 * Names of one word are left out: a single word is no person. Of the name of a practice or of an
 * institution only the listed words count, when there are two.
 */
export const knownNames = (names: readonly string[]): KnownNames => {
  const byPair = new Map<string, KnownName[]>();
  const seen = new Set<string>();
  for (const name of names) {
    const all = wordsOf(name);
    const listed = all.filter(isListed);
    const isBusiness = all.some((word) => BUSINESS.test(word) || ORG.test(word));
    const words = [...new Set(isBusiness && listed.length >= 2 ? listed : all)].sort();
    const key = words.join(' ');
    if (words.length < 2 || seen.has(key)) continue;
    seen.add(key);
    const known = { words: new Set(words), needsListed: listed.length >= 2 };
    words.forEach((one, at) => {
      for (const other of words.slice(at + 1)) {
        const pair = pairOf(one, other);
        const same = byPair.get(pair);
        if (same === undefined) byPair.set(pair, [known]);
        else same.push(known);
      }
    });
  }
  return { byPair };
};

/**
 * Whether the words of a name can stand like this: no bracket between them, and before a word of no
 * list nothing but spaces and hyphens.
 */
const isOneName = (text: string, one: PrivateRange, next: NameWord): boolean => {
  const gap = text.slice(one.end, next.start);
  return gap.length <= 4 && !/[()]/u.test(gap) && (isListed(next.word) || /^[\s-]+$/u.test(gap));
};

/** From the token at `from` on: the name's words side by side, each once. */
const runOf = (
  text: string,
  tokens: readonly NameWord[],
  from: number,
  words: ReadonlySet<string>
): NameWord[] => {
  const run: NameWord[] = [];
  for (const token of tokens.slice(from, from + words.size)) {
    const last = run[run.length - 1];
    if (last !== undefined && !isOneName(text, last, token)) break;
    if (!words.has(token.word) || run.some(({ word }) => word === token.word)) break;
    run.push(token);
  }
  return run;
};

/**
 * The same person named again in the same record without a role: two of the name's words side by
 * side, in any order, whatever their case and accents. Sorted and disjoint.
 */
export const sameNameRanges = (text: string, { byPair }: KnownNames): PrivateRange[] => {
  if (byPair.size === 0) return [];
  const tokens: NameWord[] = [...text.matchAll(/[\p{L}\p{M}]+/gu)]
    .map(({ index, 0: word }) => ({ start: index, end: index + word.length, word: fold(word) }))
    .filter(({ word }) => word.length > 2);
  const out: PrivateRange[] = [];
  tokens.forEach(({ start, word }, at) => {
    const second = tokens[at + 1];
    if (second === undefined) return;
    for (const name of byPair.get(pairOf(word, second.word)) ?? []) {
      const run = runOf(text, tokens, at, name.words);
      const last = run[run.length - 1];
      if (run.length < 2 || last === undefined) continue;
      if (name.needsListed && !run.some((token) => isListed(token.word))) continue;
      out.push({ start, end: last.end });
    }
  });
  return joined(out);
};

// ── Home addresses ───────────────────────────────────────────────────────────

const NAME_BEFORE =
  /(?:\p{Lu}[\p{L}\p{M}-]{2,}[\s-]+\p{Lu}[\p{L}\p{M}.-]*|\p{Lu}{3,}[\s-]+\p{Lu}[\p{L}\p{M}.-]*)[^;]{0,70}$/u;
const COMPANY =
  /(?<!\p{L})(?:S\.?R\.?L|S\.A|CUI|C\.U\.I|persoan[aă]\s+juridic[aă]|direc[tțţ]i[ae]|[sșş]coal[aă]|gr[aă]dini[tțţ]|primari|comun[aă]\s+\p{Lu}\p{L}+\s+cu\s+domiciliul\/|DGASPC|asocia[tțţ]i|funda[tțţ]i)(?!\p{L})/iu;
/** "SA" is a company in capitals only ("fiica sa" is not). */
const COMPANY_SA =
  /(?<!(?:FIICA|FIUL|SO[TȚŢ]IA|MAMA|SORA|NEPOATA|CASA|LOCUIN[TȚŢ]A)\s)(?<!\p{L})SA(?!\p{L})/u;
/** "La domiciliu" is a service at home: the address behind it is the service's. */
const RESIDENCE =
  /(?<!\p{L})(?:domiciliat[aăeiţț]*|cu\s+domiciliul|cu\s+ultimul\s+domiciliu(?:\s+cunoscut)?|domiciliul|(?<!(?<!\p{L})la\s{1,3})domiciliu|f[aă]r[aă]\s+forme\s+legale)(?!\s*(?:fiscal|\/|\(?a\)?sediul))(?!\p{L})/giu;
const PART =
  '(?:(?:strada|str|bulevardul|bd|b-dul|bdul|calea|aleea|al|[sșş]os(?:eaua)?|pia[tțţ]a|p-[tțţ]a|splaiul|intrarea|cartierul|cart)(?!\\p{L})\\.?\\s*(?:(?!\\s(?:nr|bl|sc|ap|jud|la)(?!\\p{L})|\\s-\\s)[^,;()]){2,45}|(?:nr|num[aă]rul|bl|bloc(?:ul)?|sc|scara|et|etaj(?:ul)?|ap|apt|apart|apartament(?:ul)?|parcela|st)(?!\\p{L})\\.?\\s*\\p{L}{0,12}(?:\\s?\\p{Nd}{1,4}\\p{L}{0,2})?(?:\\s?[/–-]\\s?\\p{L}?\\p{Nd}{1,4}\\p{L}?){0,2}(?!\\p{Nd})(?:\\s\\p{Lu}(?![\\p{L}.]))?)';
const STREET = new RegExp('(?<!\\p{L})' + PART + '(?:[\\s,.;–-]{1,4}' + PART + '){0,6}', 'giu');
/** Another number, a court file or a decision between the word and the street: no address. */
const NOT_AN_ADDRESS =
  /;|dosar|cadastr|(?<!\p{L})cad\.|hot[aă]r[aâ]r|HCL|(?<!\p{L})ID(?!\p{L})|\[adresa\]/iu;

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
