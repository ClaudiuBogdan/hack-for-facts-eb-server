/** The everyday names of laws: a short reviewed list (`core/v2/law-names.ts`). */
import { describe, expect, it } from 'vitest';

import { normalizeAlias } from '@/modules/legal/core/citation.js';
import { everydayName, lawNamed, NAMED_LAWS } from '@/modules/legal/core/v2/law-names.js';

describe('the names of laws', () => {
  it('gives a name to one law, and a law one line', () => {
    const names = NAMED_LAWS.flatMap((law) => law.names.map(normalizeAlias));
    expect(names.filter((name, n) => names.indexOf(name) !== n)).toEqual([]);
    const acts = NAMED_LAWS.map((law) => law.actId);
    expect(acts.filter((act, n) => acts.indexOf(act) !== n)).toEqual([]);
  });

  it.each([
    ['Codul rutier', 'OUG nr. 195/2002'],
    ['CODUL  RUTIER ', 'OUG nr. 195/2002'],
    ['codul de procedura fiscala', 'Legea nr. 207/2015'],
    ['Codul de procedurã penalã'.normalize('NFC').replaceAll('ã', 'ă'), 'Legea nr. 135/2010'],
    ['noul cod penal', 'Legea nr. 286/2009'],
    ['legea salarizarii', 'Legea nr. 153/2017'],
    ['constituţia româniei', 'Doc nr. 47355'],
  ])('knows %s', (text, servedAs) => {
    expect(lawNamed(text)?.servedAs).toBe(servedAs);
  });

  it.each(['', 'codul', 'codul fiscal 2003', 'vechiul cod penal', 'concediu codul muncii'])(
    'takes no other text for a name: "%s"',
    (text) => {
      expect(lawNamed(text)).toBeUndefined();
    }
  );

  it('names an act only under the citation it was read with', () => {
    expect(everydayName({ actId: '32323', displayCitation: 'Legea nr. 53/2003' })).toEqual({
      everydayName: 'Codul muncii',
    });
    expect(everydayName({ actId: '32323', displayCitation: 'Legea nr. 1/2020' })).toEqual({});
    expect(everydayName({ actId: '7', displayCitation: 'Legea nr. 53/2003' })).toEqual({});
  });
});
