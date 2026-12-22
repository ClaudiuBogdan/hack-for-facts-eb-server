import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import {
  anafPageKey,
  lookupAnafSecondaryLinks,
  selectAnafEditions,
  type AnafSecondaryReader,
  type AnafSecondaryRequest,
} from '@/modules/companies/core/anaf-secondary-links.js';

const cui = '91500000';
const large = { effectiveDate: '2025-07-01', taxpayerClass: 'LARGE' } as const;
const medium = { effectiveDate: '2025-01-01', taxpayerClass: 'MEDIUM' } as const;
const editions = [large, { ...large, effectiveDate: medium.effectiveDate }, medium];
const read: AnafSecondaryReader = async (request) => {
  expect(request.cui).toBe(cui);
  expect(request.first).toBe(20);
  return ok({
    availableEditions: editions,
    selectedEditions: [large, medium],
    asSecondary: [],
    visibleObservationCount: 1,
    centralPage: [
      {
        branchCui: '91500018',
        parentCui: cui,
        edition: large,
        pdf: {
          sourceUrl: 'https://static.anaf.ro/list.pdf',
          fileSha256: 'a'.repeat(64),
          page: 1,
          fileOrdinal: 5,
        },
      },
    ],
  });
};

describe('ANAF secondary links', () => {
  it('chooses the newest date for each class or only exact pairs', () => {
    expect(selectAnafEditions(editions, null)).toEqual([large, medium]);
    expect(selectAnafEditions(editions, large.effectiveDate)).toEqual([large]);
    expect(selectAnafEditions(editions, '2025-05-01')).toEqual([]);
  });

  it.each(['', 'RO', '00091500000', 'x91500000', '91-500000', '91500000Y'])(
    'rejects malformed fiscal code %s before reading',
    async (value) => {
      const result = await lookupAnafSecondaryLinks(read, { cui: value });
      expect(result._unsafeUnwrapErr()).toMatchObject({ type: 'InvalidInput', field: 'cui' });
    }
  );

  it.each([
    ['7', '7'],
    ['91500001', '91500001'],
    ['RO 0091500001', '91500001'],
  ])('answers a code no list can print, %s, as unknown', async (value, normalized) => {
    const result = await lookupAnafSecondaryLinks(
      async (request) => {
        expect(request.cui).toBe(normalized);
        return ok({
          availableEditions: editions,
          selectedEditions: [large, medium],
          asSecondary: [],
          centralPage: [],
          visibleObservationCount: 0,
        });
      },
      { cui: value }
    );
    expect(result._unsafeUnwrap()).toMatchObject({
      selectedEditions: [large, medium],
      asSecondary: [],
      asCentral: { visibleObservationCount: 0, edges: [] },
    });
  });

  it.each([
    { first: 0 },
    { first: 51 },
    { effectiveDate: '2025-02-29' },
    { effectiveDate: '2025-1-01' },
    { after: '' },
  ])('rejects invalid arguments %o', async (args) => {
    const result = await lookupAnafSecondaryLinks(read, { cui, ...args });
    expect(result._unsafeUnwrapErr().type).toBe('InvalidInput');
  });

  it('binds the keyset to the normalized code, date choice and selected pairs', async () => {
    const page = (
      await lookupAnafSecondaryLinks(read, { cui: ' ro 00 91500000 ' })
    )._unsafeUnwrap();
    const after = page.asCentral.pageInfo.endCursor;
    expect(after).toEqual(expect.any(String));
    const request: AnafSecondaryRequest = { cui, first: 5, after, effectiveDate: null };
    expect(anafPageKey(request, [large, medium])._unsafeUnwrap()).toEqual({
      ...large,
      branchCui: '91500018',
    });
    for (const change of [
      { cui: '91500026' },
      { effectiveDate: large.effectiveDate },
      { after: 'bad' },
    ]) {
      expect(anafPageKey({ ...request, ...change }, [large, medium])._unsafeUnwrapErr().type).toBe(
        'InvalidInput'
      );
    }
    const malformed = Buffer.from(
      Buffer.from(after ?? '', 'base64url')
        .toString()
        .replace('"91500018"', '{"toString":1}')
    ).toString('base64url');
    expect(
      anafPageKey({ ...request, after: malformed }, [large, medium])._unsafeUnwrapErr().type
    ).toBe('InvalidInput');
    expect(anafPageKey(request, [large])._unsafeUnwrapErr().type).toBe('InvalidInput');
  });
});
