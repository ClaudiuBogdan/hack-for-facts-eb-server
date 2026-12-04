import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { CNP_PLACEHOLDER } from '@/common/privacy/cnp.js';
import {
  INDEXING_OPEN_GROUPS,
  actIndexing,
  decideSubject,
  holdsPersonMarker,
  mastheadSubtitle,
  servedSubject,
  type LegalActFelul,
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

describe('mastheadSubtitle', () => {
  const den = block('titlu_act', 'LEGE nr. 1 din 1 ianuarie 2020');
  const emt = block('emitent', 'EMITENT', 'PARLAMENTUL');
  const pub = block('publicare', 'Publicat în', 'MONITORUL OFICIAL nr. 1 din 2 ianuarie 2020');
  const par = block('paragraf', 'Parlamentul României adoptă prezenta lege.');

  it('takes the subtitle among the leading masthead blocks', () => {
    const s = sub('privind ceva');
    expect(mastheadSubtitle([den, s, emt, pub, par])).toBe(s);
  });

  it('never takes a subtitle after the masthead ends (an annex masthead)', () => {
    expect(mastheadSubtitle([den, emt, pub, par, sub('privind anexa')])).toBeNull();
    expect(mastheadSubtitle([par, sub('privind ceva')])).toBeNull();
    expect(mastheadSubtitle([])).toBeNull();
  });
});

describe('decideSubject (personal-data ruling, owner 2026-12-04)', () => {
  it('serves nothing unless indexing is OPEN', () => {
    expect(decideSubject('CLOSED', sub('privind ceva'))).toEqual({
      subject: null,
      reason: 'not_open',
    });
    expect(decideSubject(null, sub('privind ceva'))).toEqual({ subject: null, reason: 'not_open' });
    expect(servedSubject('CLOSED', sub('privind ceva'))).toBeNull();
  });

  it('serves the subtitle as written on an OPEN act, whitespace collapsed', () => {
    expect(servedSubject('OPEN', sub('\nprivind  Codul de procedură penală '))).toBe(
      'privind Codul de procedură penală'
    );
    expect(servedSubject('OPEN', sub('(Legea nr. 135/2010)'))).toBe('(Legea nr. 135/2010)');
    expect(servedSubject('OPEN', sub('pentru aprobarea', 'Normelor metodologice'))).toBe(
      'pentru aprobarea Normelor metodologice'
    );
  });

  it('is null when there is no subtitle or it is empty', () => {
    expect(decideSubject('OPEN', null)).toEqual({ subject: null, reason: 'no_subtitle' });
    expect(decideSubject('OPEN', sub(' \n '))).toEqual({ subject: null, reason: 'empty' });
  });

  it('masks a CNP and still serves the line', () => {
    const served = servedSubject('OPEN', sub(`privind registrul ${CNP} public`));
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
    expect(servedSubject('OPEN', s)).toBe(`privind ${CNP_PLACEHOLDER}`);
  });

  it('is null when 11 or more digits in a row remain after masking', () => {
    expect(decideSubject('OPEN', sub('privind contul 12345678901'))).toEqual({
      subject: null,
      reason: 'long_digit_run',
    });
    // 14 digits: not a CNP, never masked, still refused.
    expect(servedSubject('OPEN', sub(`privind ${CNP}7`))).toBeNull();
    expect(servedSubject('OPEN', sub('privind anul 2020 si 1234567890'))).toBe(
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
    expect(decideSubject('OPEN', s)).toEqual({ subject: null, reason: 'long_digit_run' });
  });

  it('is null when the line holds a person marker', () => {
    expect(decideSubject('OPEN', sub('privind numirea unui membru'))).toEqual({
      subject: null,
      reason: 'person_marker',
    });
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

describe('GraphQL felul, indexing and subject (decision 2026-12-04)', () => {
  const placements = new Map<string, LegalActFelul>([
    ['1', felul('rule-making')],
    ['2', felul('individual')],
    ['3', felul('rule-making', true)],
  ]);
  const setup = (opts: { failFelul?: boolean } = {}) => {
    const reads = { felul: 0, subtitles: [] as string[] };
    const acts = {
      felulForActs: (ids: readonly string[]) => {
        reads.felul += 1;
        if (opts.failFelul === true) return Promise.resolve(err(databaseError('down')));
        return Promise.resolve(
          ok(new Map(ids.flatMap((id) => (placements.has(id) ? [[id, placements.get(id)]] : []))))
        );
      },
    } as unknown as LegalActsRepo;
    const render = {
      subtitlesForDocuments: (ids: readonly string[]) => {
        reads.subtitles.push(...ids);
        return Promise.resolve(
          ok(new Map(ids.map((id) => [id, sub(`privind actul ${id}`)] as const)))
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
  });

  it('serves the subject only for an OPEN act and reads no text for a CLOSED one', async () => {
    const { reads, resolvers } = setup();
    expect(await resolvers.LegalDocument['subject']?.(doc('1'))).toBe('privind actul f10');
    for (const id of ['2', '3', '4']) {
      expect(await resolvers.LegalDocument['subject']?.(doc(id))).toBeNull();
    }
    expect(reads.subtitles).toEqual(['f10']);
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
