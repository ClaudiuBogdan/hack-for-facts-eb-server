/**
 * Legal — citation parser (the identifier router). Pure unit test. Confirms the
 * conservative `<type> <number>/<year>` shape fires on real citations and falls
 * through (null) on topical/fuzzy queries so the hybrid path runs.
 */

import { describe, expect, it } from 'vitest';

import {
  normalizeAlias,
  parseCitation,
  parseExactCitation,
} from '@/modules/legal/core/citation.js';

describe('parseCitation — identifier router', () => {
  it('parses "legea 227/2015" → lege 227/2015', () => {
    expect(parseCitation('legea 227/2015')).toEqual({
      actType: 'lege',
      actNumber: '227',
      actYear: 2015,
      issuerSlug: '',
    });
  });

  it('parses the "Legea nr. 227/2015" display form (nr. stripped)', () => {
    expect(parseCitation('Legea nr. 227/2015')).toEqual({
      actType: 'lege',
      actNumber: '227',
      actYear: 2015,
      issuerSlug: '',
    });
  });

  it('maps abbreviations: L / OUG / HG / O', () => {
    expect(parseCitation('L 227/2015')?.actType).toBe('lege');
    expect(parseCitation('oug 57/2019')?.actType).toBe('oug');
    expect(parseCitation('hg 1/2016')?.actType).toBe('hotarare');
    expect(parseCitation('ordinul 1873/2011')?.actType).toBe('ordin');
  });

  it('joins a dotted abbreviation into its type word, not its first letter', () => {
    expect(parseCitation('O.U.G. nr. 57/2019 privind Codul administrativ')?.actType).toBe('oug');
    expect(parseCitation('O.G. 2/2001')?.actType).toBe('og');
    expect(parseCitation('H.G. nr. 1/2016')?.actType).toBe('hotarare');
  });

  it('leaves an unknown dotted abbreviation as written (Sol r4)', () => {
    // Joined, "hgr" is no type word; the permissive reading keeps its `h`, as before.
    expect(parseCitation('H.G.R. 1/2016')).toEqual({
      actType: 'hotarare',
      actNumber: '1',
      actYear: 2016,
      issuerSlug: '',
    });
    expect(parseExactCitation('H.G.R. 1/2016')).toBeNull();
  });

  it('tolerates spaces around the slash', () => {
    expect(parseCitation('oug 57 / 2019')).toEqual({
      actType: 'oug',
      actNumber: '57',
      actYear: 2019,
      issuerSlug: '',
    });
  });

  it('returns null for a topical query (→ hybrid path)', () => {
    expect(parseCitation('cota de TVA pentru produse alimentare')).toBeNull();
    expect(parseCitation('codul fiscal')).toBeNull(); // alias, not a numbered citation
  });

  it.each([
    'Legea 1234567/2020',
    'Legea 1.23/2020',
    'Legea 1.234.567/2020',
    'Legea 1.2345/2020',
    'Legea 1. 234/2020',
    'Legea 1 . 234/2020',
    'Legea 1 234/2020',
    'Legea 1,234/2020',
    'Legea 12,345/2020',
    'Legea 0.500/2020',
  ])('does not take the end of a longer number for the number: %s', (q) => {
    expect(parseCitation(q)).toBeNull();
    expect(parseExactCitation(q)).toBeNull();
  });

  // "nr." separates: a year or an article before it is no part of the number
  it.each([
    ['Legea bugetului de stat pe anul 2024 nr. 421/2023', 'lege', '421', 2023],
    ['Legea bugetului pe 2024 nr 421/2023', 'lege', '421', 2023],
    ['Legea bugetului de stat pe anul 2024 421/2023', 'lege', '421', 2023],
    ['Legea bugetului de stat pe anul 2024  nr. 421/2023', 'lege', '421', 2023],
    ['Legea bugetului de stat pe anul 2024\u00a0nr. 421/2023', 'lege', '421', 2023],
    ['Legea bugetului de stat pentru anul 2024, nr. 421/2023', 'lege', '421', 2023],
    ['Hotărârea Camerei Deputaților din 2019 nr. 46/2019', 'hotarare', '46', 2019],
    ['Ordinul ministrului finanțelor art. 5 nr. 1/2020', 'ordin', '1', 2020],
  ])('reads the number in a title that holds another number before it: %s', (q, type, no, year) => {
    expect(parseCitation(q)).toMatchObject({ actType: type, actNumber: no, actYear: year });
    expect(parseExactCitation(q)).toBeNull();
  });

  it('returns null for an unknown type word or out-of-range year', () => {
    expect(parseCitation('frobnicate 227/2015')).toBeNull();
    expect(parseCitation('legea 227/1700')).toBeNull();
  });
});

describe('parseExactCitation (I-21)', () => {
  it.each(['Law 143/2012', 'Law No. 143/2012', 'LAW 143 / 2012'])(
    'accepts the exact English law number %s without broadening the loose parser',
    (q) => {
      expect(parseExactCitation(q)).toEqual(parseExactCitation('Legea 143/2012'));
      expect(parseCitation(q)).toBeNull();
    }
  );

  it.each([
    ['legea 227/2015', 'lege', '227', 2015],
    ['Legea nr. 227/2015', 'lege', '227', 2015],
    ['OUG 57 / 2019', 'oug', '57', 2019],
    ['Ordinul nr. 1/2020.', 'ordin', '1', 2020],
    ['Legea nr . 227/2015', 'lege', '227', 2015],
    ['L. 227/2015', 'lege', '227', 2015],
    ['Legea nr. 227/2015?', 'lege', '227', 2015],
    ['Legea nr. 227/2015 ?!', 'lege', '227', 2015],
    ['Legea nr. 227/2015...', 'lege', '227', 2015],
    ['O.U.G. nr. 57/2019', 'oug', '57', 2019],
    ['O. G. 2/2001', 'og', '2', 2001],
    ['H.G. 1/2016', 'hotarare', '1', 2016],
    ['legea 227 din 2015', 'lege', '227', 2015],
    ['Legea nr. 227 din 8 septembrie 2015', 'lege', '227', 2015],
    ['OUG nr. 57 din 03 iulie 2019', 'oug', '57', 2019],
    ['Hotărârea 1 din 11 ianuarie 2016.', 'hotarare', '1', 2016],
    // the kinds as people write them out
    ['Ordonanța de urgență nr. 4/2026', 'oug', '4', 2026],
    ['Ordonanţa de urgenţă a Guvernului nr. 57/2019', 'oug', '57', 2019],
    ['Ordonanța Guvernului nr. 2/2001', 'og', '2', 2001],
    ['Hotărârea Guvernului nr. 1/2016', 'hotarare', '1', 2016],
    ['Hotărârea Guvernului României nr. 1/2016', 'hotarare', '1', 2016],
    ['Hotărârea de Guvern nr. 1 din 11 ianuarie 2016', 'hotarare', '1', 2016],
    ['Decretul-lege nr. 118/1990', 'decret-lege', '118', 1990],
    ['decret lege 118/1990', 'decret-lege', '118', 1990],
    // the Gazette prints a dot in numbers from 1.000 on; read past it, this was order 993
    ['Ordinul nr. 3.993/2020', 'ordin', '3993', 2020],
    ['Hotărârea Guvernului nr. 1.146 din 18 septembrie 2007', 'hotarare', '1146', 2007],
    ['Ordinul nr.1.234 din 2020', 'ordin', '1234', 2020],
    ['Legea 12.345/2020', 'lege', '12345', 2020],
  ])('"%s" is one citation', (q, actType, actNumber, actYear) => {
    expect(parseExactCitation(q)).toEqual({ actType, actNumber, actYear, issuerSlug: '' });
    expect(parseCitation(q)).toEqual({ actType, actNumber, actYear, issuerSlug: '' });
  });

  it.each([
    'ordinul ministrului finanțelor nr. 1/2020',
    'legea 227/2015 și legea 95/2006',
    'legea 227/2015 art. 5',
    'legea 227/2015 ... art',
    'legea 227/2015 . .',
    'legea 3.99/2015',
    'cota de tva 19/2020',
    'art. 5 din legea 227/2015',
    'legea 227 din 8 brumar 2015',
    'legea 227 din 2015 privind Codul fiscal',
    'Law 143/2012 art. 9',
    'Law 300/2013 and Law 267/2006',
    'Law 143/2012 of another country',
    'Law on taxes 143/2012',
    '50/1991',
    'Hotărârea Guvernului Republicii Moldova nr. 1/2016',
    'Hotărârea Consiliului Local nr. 1/2016',
  ])('"%s" is not one citation', (q) => {
    expect(parseExactCitation(q)).toBeNull();
  });
});

describe('normalizeAlias (I-21)', () => {
  it('folds an alias as the stored ones are: ASCII lower case, single-spaced', () => {
    expect(normalizeAlias(' Codul  de procedură penală ')).toBe('codul de procedura penala');
    expect(normalizeAlias('Codul Fiscal')).toBe('codul fiscal');
    // Comma-below and cedilla forms of ș/ț fold alike.
    expect(normalizeAlias('Ordonanța ş ţ ș ț')).toBe('ordonanta s t s t');
  });
});
