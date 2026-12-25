/**
 * The everyday names of laws ("codul rutier", "legea pensiilor"), which no title holds and no index
 * finds. One name is one law: the one that carries it today. When a new law takes a name over, its
 * line changes; an old code keeps its number and is found by it.
 *
 * Read by the lookup of an act by name (`legalAct(citation:)`, the tools) and by the word search, when
 * the whole search is a name. Every line was read against the title of its act on production on
 * 2026-12-25. `servedAs` is the act's own citation: a line whose act is served under another one does
 * not count, because ids have moved before.
 *
 * Not here: names that two laws carry ("legea educației", "legea executării pedepselor") and names whose
 * law went into another one ("statutul funcționarilor publici").
 */
import { normalizeAlias } from '../citation.js';

export interface NamedLaw {
  readonly actId: string;
  readonly servedAs: string;
  /** The name to show first, then the others people write. */
  readonly names: readonly [string, ...string[]];
}

const law = (actId: string, servedAs: string, ...names: [string, ...string[]]): NamedLaw => ({
  actId,
  servedAs,
  names,
});

export const NAMED_LAWS: readonly NamedLaw[] = [
  law('185829', 'Doc nr. 47355', 'Constituția României', 'Constituția', 'Constituția din 1991'),
  law('33629', 'Legea nr. 287/2009', 'Codul civil', 'Cod civil', 'Noul cod civil'),
  law(
    '25405',
    'Legea nr. 134/2010',
    'Codul de procedură civilă',
    'Cod de procedură civilă',
    'Cod procedură civilă',
    'Noul cod de procedură civilă'
  ),
  law('6753', 'Legea nr. 286/2009', 'Codul penal', 'Cod penal', 'Noul cod penal'),
  law(
    '25374',
    'Legea nr. 135/2010',
    'Codul de procedură penală',
    'Cod de procedură penală',
    'Cod procedură penală',
    'Noul cod de procedură penală'
  ),
  law('66150', 'Legea nr. 227/2015', 'Codul fiscal', 'Cod fiscal'),
  law(
    '65111',
    'Legea nr. 207/2015',
    'Codul de procedură fiscală',
    'Cod de procedură fiscală',
    'Cod procedură fiscală',
    'Noul cod de procedură fiscală'
  ),
  law('32323', 'Legea nr. 53/2003', 'Codul muncii', 'Cod muncii'),
  law('99147', 'OUG nr. 57/2019', 'Codul administrativ', 'Cod administrativ'),
  law('179881', 'OUG nr. 195/2002', 'Codul rutier', 'Cod rutier'),
  law('157642', 'Legea nr. 331/2024', 'Codul silvic', 'Cod silvic', 'Noul cod silvic'),
  law('207202', 'Legea nr. 86/2006', 'Codul vamal', 'Cod vamal', 'Codul vamal al României'),
  law('104902', 'Legea nr. 21/2020', 'Codul aerian', 'Cod aerian'),
  law('191378', 'Legea nr. 296/2004', 'Codul consumului', 'Cod consumului'),
  law(
    '2861289',
    'Doc nr. 313329',
    'Codul urbanismului',
    'Codul amenajării teritoriului, urbanismului și construcțiilor'
  ),
  law('194777', 'Legea nr. 31/1990', 'Legea societăților', 'Legea societăților comerciale'),
  law('56661', 'Legea nr. 85/2014', 'Legea insolvenței'),
  law('72159', 'Legea nr. 98/2016', 'Legea achizițiilor publice'),
  law('72157', 'Legea nr. 99/2016', 'Legea achizițiilor sectoriale'),
  law('72175', 'Legea nr. 100/2016', 'Legea concesiunilor'),
  law(
    '170805',
    'Legea nr. 544/2001',
    'Legea accesului la informații publice',
    'Legea liberului acces la informațiile de interes public'
  ),
  law('52115', 'Legea nr. 52/2003', 'Legea transparenței decizionale'),
  law('176946', 'Legea nr. 500/2002', 'Legea finanțelor publice'),
  law('209433', 'Legea nr. 273/2006', 'Legea finanțelor publice locale'),
  law('23131', 'Legea nr. 69/2010', 'Legea responsabilității fiscal-bugetare'),
  law('65916', 'Legea nr. 95/2006', 'Legea sănătății', 'Legea reformei în sănătate'),
  law('140146', 'Legea nr. 198/2023', 'Legea învățământului preuniversitar'),
  law('140148', 'Legea nr. 199/2023', 'Legea învățământului superior'),
  law('81631', 'Legea nr. 153/2017', 'Legea salarizării', 'Legea salarizării unitare'),
  law('145064', 'Legea nr. 360/2023', 'Legea pensiilor', 'Legea pensiilor publice'),
  law('46474', 'Legea nr. 18/1991', 'Legea fondului funciar'),
  law(
    '46114',
    'Legea nr. 7/1996',
    'Legea cadastrului',
    'Legea cadastrului și a publicității imobiliare'
  ),
  law('90792', 'Legea nr. 196/2018', 'Legea asociațiilor de proprietari'),
  law('195373', 'Legea nr. 554/2004', 'Legea contenciosului administrativ'),
  law('75992', 'Legea nr. 196/2016', 'Legea venitului minim de incluziune'),
  law('54320', 'Legea nr. 272/2004', 'Legea drepturilor copilului'),
  law('180333', 'Legea nr. 46/2003', 'Legea drepturilor pacientului'),
  law('133621', 'Legea nr. 304/2022', 'Legea organizării judiciare'),
  law('133609', 'Legea nr. 303/2022', 'Statutul judecătorilor și procurorilor'),
  law('175933', 'Legea nr. 360/2002', 'Statutul polițistului'),
  law('25381', 'Legea nr. 155/2010', 'Legea poliției locale'),
  law('35563', 'Legea nr. 36/1995', 'Legea notarilor publici', 'Legea notarilor'),
  law('208014', 'Legea nr. 192/2006', 'Legea medierii'),
  law('134645', 'Legea nr. 367/2022', 'Legea dialogului social'),
  law('209643', 'Legea nr. 319/2006', 'Legea securității și sănătății în muncă'),
  law('55397', 'Legea nr. 82/1991', 'Legea contabilității'),
  law('55011', 'Legea nr. 21/1996', 'Legea concurenței'),
  law(
    '41752',
    'Legea nr. 123/2012',
    'Legea energiei electrice și a gazelor naturale',
    'Legea energiei'
  ),
  law('190856', 'Legea nr. 238/2004', 'Legea petrolului'),
  law('181456', 'Legea nr. 85/2003', 'Legea minelor'),
  law('220299', 'Legea nr. 107/1996', 'Legea apelor'),
  law('176604', 'Legea nr. 504/2002', 'Legea audiovizualului'),
  law('89566', 'Legea nr. 8/1996', 'Legea dreptului de autor', 'Legea drepturilor de autor'),
  law('24015', 'Legea nr. 84/1998', 'Legea mărcilor'),
  law('52779', 'Legea nr. 64/1991', 'Legea brevetelor de invenție', 'Legea brevetelor'),
  law('26115', 'Legea nr. 21/1991', 'Legea cetățeniei', 'Legea cetățeniei române'),
  law('42250', 'Legea nr. 14/2003', 'Legea partidelor politice'),
  law('55366', 'Legea nr. 16/1996', 'Legea arhivelor naționale'),
  law('175840', 'Legea nr. 334/2002', 'Legea bibliotecilor'),
];

const BY_NAME: ReadonlyMap<string, NamedLaw> = new Map(
  NAMED_LAWS.flatMap((named) => named.names.map((name) => [normalizeAlias(name), named] as const))
);

/** The law a whole text names, in any case and with or without diacritics. */
export const lawNamed = (text: string): NamedLaw | undefined => BY_NAME.get(normalizeAlias(text));

const BY_ACT: ReadonlyMap<string, NamedLaw> = new Map(
  NAMED_LAWS.map((named) => [named.actId, named])
);

/** The everyday name of an act, while it is served under the citation it was read with. */
export const everydayName = (act: {
  readonly actId: string;
  readonly displayCitation: string;
}): { readonly everydayName?: string } => {
  const named = BY_ACT.get(act.actId);
  return named?.servedAs === act.displayCitation ? { everydayName: named.names[0] } : {};
};
