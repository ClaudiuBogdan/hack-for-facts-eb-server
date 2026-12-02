import { ELECTION_ISSUE_CODES } from './types.js';

type IssueCode = (typeof ELECTION_ISSUE_CODES)[number];

const DESCRIPTIONS: Readonly<Record<IssueCode, string>> = {
  MISSING_SCOPE:
    'Lipsesc date pentru locul indicat după cod. Un total cu acest marcaj are acoperire parțială.',
  MEASURE_NOT_IN_INPUT:
    'Indicatorul lipsește din una sau mai multe surse folosite pentru acest rezultat. Dacă există cifre în celelalte surse, totalul poate fi parțial.',
  INCOMPLETE_BALLOT_ROSTER:
    'Unele opțiuni de pe buletinul de vot lipsesc din date sau nu pot fi identificate cu certitudine. De aceea nu afișăm clasamentul.',
  EDITION_FINAL_ALLOCATION:
    'Repartizarea finală a mandatelor acoperă întreaga ediție a alegerilor, cu mai multe zile de vot.',
  UAT_UNMAPPED:
    'Corespondența dintre localitatea din sursă și registrul SIRUTA nu a fost stabilită. Păstrăm codul istoric dacă este disponibil.',
  OFFICIAL_TOTAL_DIFFERS: 'Cifra diferă de totalul oficial folosit pentru comparație.',
  NATIONAL_REPORT_OMITS_COMPETITOR:
    'Raportul național omite un competitor care apare în rezultatele locale.',
  HISTORICAL_UAT_BOUNDARIES:
    'Rezultatul corespunde limitelor administrative ale localității la data votului. Acestea pot diferi de limitele actuale.',
  EUROPEAN_SEAT_EFFECTIVE_2020:
    'Unul dintre mandatele atribuite la alegerile europene din 2019 a intrat în vigoare la 1 februarie 2020.',
  REFERENCE_SECONDARY_SOURCE:
    'Cifra a fost preluată dintr-o sursă secundară sau confirmată prin comparație cu o astfel de sursă.',
  CONTAINS_ANNULLED_CONTEST:
    'Rezultatul privește un scrutin anulat sau include cifre dintr-un astfel de scrutin.',
  PROTOCOL_HEADER_INCONSISTENT:
    'În același proces-verbal apar valori diferite pentru aceeași rubrică de total.',
  POSTAL_REGISTRATIONS_NOT_IN_SOURCE:
    'Sursa nu include alegătorii înscriși pentru votul prin corespondență în numărul alegătorilor înscriși.',
  POSTAL_VOTED_ENVELOPES:
    'Cifra de prezență include plicurile exterioare primite prin corespondență. Procesul-verbal stabilește dacă sunt incluse și plicurile sosite cu întârziere sau cele declarate nule.',
  PROTOCOL_LIST_TOTAL:
    'În procesul-verbal, totalul alegătorilor înscriși poate include listele suplimentare, listele pentru urna mobilă și cele pentru votul prin corespondență. Procentul de participare nu se calculează pe baza acestui total.',
  TURNOUT_INCLUDES_SUPPLEMENTARY_VOTERS:
    'Prezența îi include și pe cei care au votat pe listele suplimentare. Numărul de alegători înscriși folosit pentru comparație provine din listele permanente.',
  ZERO_ORDINARY_STATION_RETURN:
    'O secție de votare obișnuită a raportat zero la toate rubricile, inclusiv la numărul de alegători înscriși.',
  SUPERSEDED_IN_EXPORT:
    'Votul s-a repetat, iar noul rezultat l-a înlocuit pe cel al scrutinului anulat.',
  CAPITAL_UNPUBLISHED:
    'Arhiva rapoartelor județene nu conține raportul pentru municipiul București.',
  NOT_IN_SOURCE: 'Sursa nu publică această informație.',
  NO_ALLOCATION_EVIDENCE:
    'Documentele disponibile nu atestă repartizarea mandatelor pentru acest rezultat.',
};

export const ELECTION_ISSUE_DESCRIPTIONS = ELECTION_ISSUE_CODES.map((code) => ({
  code,
  description: DESCRIPTIONS[code],
}));
