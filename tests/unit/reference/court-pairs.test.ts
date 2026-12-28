/** The courts with two fiscal codes: the reviewed list, and the field that leads from one code to the other. */

import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { COURT_PAIRS } from '@/modules/reference/core/court-pairs.js';
import { getCourtCostsCounterpart } from '@/modules/reference/core/usecases.js';
import { databaseError, type ApiError } from '@/modules/shared/index.js';

import type { PublicEntityRepo } from '@/modules/reference/core/ports.js';
import type { ReferencePublicEntityCard } from '@/modules/reference/core/types.js';

const VASLUI = { other: '7072330', staff: '47373251' };
const NAMES: Readonly<Record<string, string>> = {
  [VASLUI.other]: 'TRIBUNALUL VASLUI',
  [VASLUI.staff]: 'TRIBUNAL VASLUI',
};

/** The register serving `names`; `asked` collects the codes of every read. */
const register = (names: Readonly<Record<string, string>>, fails?: ApiError) => {
  const asked: (readonly string[])[] = [];
  const publicEntities: Pick<PublicEntityRepo, 'cardsForCuis'> = {
    cardsForCuis: async (cuis) => {
      asked.push(cuis);
      if (fails !== undefined) return err(fails);
      const cards = cuis.flatMap((cui) => {
        const name = names[cui];
        return name === undefined
          ? []
          : [[cui, { cui, name } as ReferencePublicEntityCard] as const];
      });
      return ok(new Map(cards));
    },
  };
  return { deps: { publicEntities }, asked };
};

describe('the reviewed list', () => {
  it('names 57 courts, each code once', () => {
    const codes = COURT_PAIRS.flatMap(([otherCosts, staffCosts]) => [otherCosts, staffCosts]);
    expect(COURT_PAIRS).toHaveLength(57);
    expect(new Set(codes).size).toBe(114);
    for (const code of codes) expect(code).toMatch(/^[1-9]\d{6,7}$/u);
  });
});

describe('getCourtCostsCounterpart', () => {
  it('leads from either code to the other one, and says which costs that one has', async () => {
    const { deps, asked } = register(NAMES);
    expect((await getCourtCostsCounterpart(deps, VASLUI.other))._unsafeUnwrap()).toEqual({
      cui: VASLUI.staff,
      name: 'TRIBUNAL VASLUI',
      holds: 'STAFF_COSTS',
    });
    expect((await getCourtCostsCounterpart(deps, VASLUI.staff))._unsafeUnwrap()).toEqual({
      cui: VASLUI.other,
      name: 'TRIBUNALUL VASLUI',
      holds: 'OTHER_COSTS',
    });
    expect(asked).toEqual([
      [VASLUI.other, VASLUI.staff],
      [VASLUI.other, VASLUI.staff],
    ]);
  });

  it('says nothing for any other institution, and reads nothing', async () => {
    const { deps, asked } = register({ '4305857': 'MUNICIPIUL CLUJ-NAPOCA' });
    expect((await getCourtCostsCounterpart(deps, '4305857'))._unsafeUnwrap()).toBeNull();
    expect(asked).toEqual([]);
  });

  it.each([
    ['the asked code has another name', { ...NAMES, [VASLUI.other]: 'JUDECATORIA VASLUI' }],
    ['the other code has another name', { ...NAMES, [VASLUI.staff]: 'TRIBUNALUL VASLUI' }],
    ['the other code is not served', { [VASLUI.other]: 'TRIBUNALUL VASLUI' }],
    ['the asked code is not served', { [VASLUI.staff]: 'TRIBUNAL VASLUI' }],
  ])('says nothing once %s', async (_case, names) => {
    const { deps } = register(names);
    expect((await getCourtCostsCounterpart(deps, VASLUI.other))._unsafeUnwrap()).toBeNull();
  });

  it('a failed read is an error, not a court without a second code', async () => {
    const { deps } = register(NAMES, databaseError('down', new Error('down')));
    expect((await getCourtCostsCounterpart(deps, VASLUI.other)).isErr()).toBe(true);
  });
});
