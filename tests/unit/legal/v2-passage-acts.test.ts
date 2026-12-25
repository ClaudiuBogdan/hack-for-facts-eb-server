/** What the passage rule reads of an act: one placement read, the newest version's title lines. */
import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makePassageActs } from '@/modules/legal/core/v2/passage-acts.js';
import { databaseError } from '@/modules/shared/index.js';

import type { Masthead, SubjectBlock } from '@/modules/legal/core/v2/seo.js';

const line = (text: string): SubjectBlock => ({
  kind: 'subtitlu_act',
  span: [0, text.length],
  content: [{ text, span: [0, text.length] }],
});
const title = (text: string): SubjectBlock => ({ ...line(text), kind: 'titlu_act' });
const head = (text: string): Masthead => ({
  title: title('ORDIN nr. 1 din 1 ianuarie 2000'),
  subtitle: line(text),
  lines: [],
  correction: false,
  cut: false,
});
const firm = { group: 'rule-making', kind: 'new_rules', weak: false };
const persons = { group: 'individual', kind: 'pardons', weak: false };
/** Placements other than `firm`; acts 3, 12 and 13 have none. */
const placements: Record<string, typeof firm> = {
  8: persons,
  9: { ...persons, weak: true },
  10: { ...firm, group: 'court' },
  11: { ...firm, weak: true },
  14: { ...firm, weak: true },
  15: { ...firm, group: 'court' },
  16: { ...firm, group: 'unplaced' },
  17: { ...firm, group: 'unplaced' },
  18: { ...firm, weak: true },
};

describe('makePassageActs', () => {
  const asked: unknown[] = [];
  const facts = makePassageActs(
    {
      felulForActs: (ids) =>
        Promise.resolve(
          ok(
            new Map(
              ids
                .filter((id) => !['3', '12', '13'].includes(id))
                .map((id) => [id, placements[id] ?? firm] as const)
            )
          )
        ),
    },
    {
      mastheadsForActs: (ids, options) => {
        asked.push([ids, options]);
        return Promise.resolve(
          ok(
            new Map([
              ['1', new Map([['f1', head('privind impozitul pe teren')]])],
              ['2', new Map([['f2', head('privind sancțiunile internaționale')]])],
              ['3', new Map([['f3', head('privind impozitul pe teren')]])],
              ['4', new Map([['f4', head('privind numirea unui membru')]])],
              // the subject stands in the title alone
              [
                '6',
                new Map([
                  [
                    'f6',
                    {
                      ...head(''),
                      subtitle: null,
                      title: title('REZOLUȚIE nr. 1 adoptată de Consiliul de Securitate'),
                    },
                  ],
                ]),
              ],
              [
                '12',
                new Map([['f12', { ...head(''), title: title('DECRET nr. 1 din 1 mai 2000') }]]),
              ],
              ...['13', '14', '15', '16'].map(
                (id) => [id, new Map([[`f${id}`, head('privind numirea unui membru')]])] as const
              ),
              ...['17', '18', '19'].map(
                (id) =>
                  [
                    id,
                    new Map([
                      [`f${id}`, { ...head(''), title: title('Decret nr. 1 din 1 mai 2000') }],
                    ]),
                  ] as const
              ),
              ['20', new Map([['f20', head('privind acordarea unui ajutor financiar')]])],
              // a version whose title lines could not be read
              ['7', new Map([['f7', { ...head(''), subtitle: null, title: null }]])],
              ...['8', '9', '10', '11'].map(
                (id) => [id, new Map([[`f${id}`, head('privind impozitul pe teren')]])] as const
              ),
            ])
          )
        );
      },
    }
  );

  it('decides as the act page does, from the newest version alone', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => String(i + 1));
    const read = (await facts!(ids))._unsafeUnwrap();
    expect(Object.fromEntries(read)).toEqual({
      1: { open: true, sanctions: false, individual: false, strict: false },
      2: { open: true, sanctions: true, individual: false, strict: false },
      // no kind yet: a decree may be about single persons, an order goes by its text
      3: { open: false, sanctions: false, individual: false, strict: false },
      12: { open: false, sanctions: false, individual: true, strict: false },
      // a person marker in the title lines: not open here, although the act page may be indexed
      4: { open: false, sanctions: false, individual: true, strict: false },
      // no readable version: nothing of it is shown
      5: { open: false, sanctions: true, individual: false, strict: false },
      6: { open: true, sanctions: true, individual: false, strict: false },
      7: { open: false, sanctions: true, individual: false, strict: false },
      // about single persons by its kind, also when the placement is weak
      8: { open: false, sanctions: false, individual: true, strict: false },
      9: { open: false, sanctions: false, individual: true, strict: false },
      // closed for another reason
      10: { open: false, sanctions: false, individual: false, strict: false },
      11: { open: false, sanctions: false, individual: false, strict: false },
      // a person marker counts whatever the kind: none, weak, court, unplaced
      13: { open: false, sanctions: false, individual: true, strict: false },
      14: { open: false, sanctions: false, individual: true, strict: false },
      15: { open: false, sanctions: false, individual: true, strict: false },
      16: { open: false, sanctions: false, individual: true, strict: false },
      // a decree without a certain kind; one of a firm kind goes by it
      17: { open: false, sanctions: false, individual: true, strict: false },
      18: { open: false, sanctions: false, individual: true, strict: false },
      19: { open: true, sanctions: false, individual: false, strict: false },
      20: { open: true, sanctions: false, individual: false, strict: true },
    });
    expect(asked).toEqual([[ids, { newestOnly: true }]]);
  });

  it('reads nothing for no act, passes a failure on, and is absent without the reads', async () => {
    expect((await facts!([]))._unsafeUnwrap().size).toBe(0);
    expect(asked).toHaveLength(1);
    const failing = makePassageActs(
      { felulForActs: () => Promise.resolve(err(databaseError('no layer', new Error('x')))) },
      { mastheadsForActs: () => Promise.resolve(ok(new Map())) }
    );
    expect((await failing!(['1'])).isErr()).toBe(true);
    expect(makePassageActs({}, {})).toBeUndefined();
  });
});
