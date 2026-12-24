/** The version an act's page opens first: the site's rule, over the default-form result. */
import { describe, expect, it } from 'vitest';

import { computeDefaultForm, type V2FormState } from '@/modules/legal/core/v2/forms.js';
import { openingFormOf } from '@/modules/legal/core/v2/opening-form.js';

const form = (
  formId: string,
  date: string | null,
  over: Partial<V2FormState> = {}
): V2FormState => ({
  formId,
  actId: '1',
  formKind: 'consolidation',
  formKey: `k${formId}`,
  portalOrderDate: date,
  orderRank: null,
  accepted: true,
  bodyResolved: true,
  readable: true,
  ended: false,
  held: false,
  portalListPosition: null,
  maxPageId: null,
  ...over,
});
const opens = (...forms: V2FormState[]) =>
  openingFormOf(computeDefaultForm('1', forms, null), forms);

describe('openingFormOf', () => {
  it('is the default form, one dated in the future included', () => {
    expect(opens(form('1', '2010-01-01'), form('2', '2999-01-01'))).toEqual({
      formId: '2',
      basis: 'default',
      several: false,
    });
  });
  it('is the latest form with text when the newest has none', () => {
    const forms = [
      form('1', '2010-01-01'),
      form('2', '2015-01-01'),
      form('3', '2020-01-01', { readable: false }),
    ];
    expect(opens(...forms)).toEqual({ formId: '2', basis: 'latest_available', several: false });
  });
  it('is a form without a date when nothing else has text, the original first', () => {
    const original = { formKind: 'original' };
    expect(opens(form('5', null))).toMatchObject({ formId: '5', basis: 'only_readable' });
    expect(opens(form('9', null), form('5', null, original), form('4', null, original))).toEqual({
      formId: '5',
      basis: 'only_readable',
      several: true,
    });
  });
  it('is none without a form with text; an ended one does not count', () => {
    expect(opens()).toBeNull();
    expect(
      opens(form('1', null, { readable: false }), form('2', null, { ended: true }))
    ).toBeNull();
  });
});
