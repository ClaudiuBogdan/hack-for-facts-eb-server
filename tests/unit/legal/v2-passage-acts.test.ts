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

describe('makePassageActs', () => {
  const asked: unknown[] = [];
  const facts = makePassageActs(
    {
      felulForActs: (ids) =>
        Promise.resolve(
          ok(new Map(ids.filter((id) => id !== '3').map((id) => [id, firm] as const)))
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
              // a version whose title lines could not be read
              ['7', new Map([['f7', { ...head(''), subtitle: null, title: null }]])],
            ])
          )
        );
      },
    }
  );

  it('says open and sanctions as the act page decides, from the newest version alone', async () => {
    const read = (await facts!(['1', '2', '3', '4', '5', '6', '7']))._unsafeUnwrap();
    expect(Object.fromEntries(read)).toEqual({
      1: { open: true, sanctions: false },
      2: { open: true, sanctions: true },
      3: { open: false, sanctions: false },
      4: { open: false, sanctions: false },
      // no readable version: nothing of it is shown
      5: { open: false, sanctions: true },
      6: { open: true, sanctions: true },
      7: { open: false, sanctions: true },
    });
    expect(asked).toEqual([[['1', '2', '3', '4', '5', '6', '7'], { newestOnly: true }]]);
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
