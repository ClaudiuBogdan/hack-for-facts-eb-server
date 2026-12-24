/**
 * The version an act's page opens first, for the files the word index is built from. The rule of the
 * site (`defaultReadingOf` in the client): the default form; else the latest form with text; else a
 * form with text that has no date to be ordered by, the original first. Pure.
 */
import type { V2DefaultForm, V2FormState } from './forms.js';

export type OpeningBasis = 'default' | 'latest_available' | 'only_readable';

export interface OpeningForm {
  readonly formId: string;
  readonly basis: OpeningBasis;
  /** Only for `only_readable`: more than one form could be opened. */
  readonly several: boolean;
}

const newerId = (a: string, b: string): number => (BigInt(a) < BigInt(b) ? 1 : -1);

/** Null when the act has no form with text. */
export const openingFormOf = (
  def: V2DefaultForm,
  forms: readonly V2FormState[]
): OpeningForm | null => {
  if (def.defaultFormId !== null) {
    return { formId: def.defaultFormId, basis: 'default', several: false };
  }
  if (def.latestAvailableFormId !== null) {
    return { formId: def.latestAvailableFormId, basis: 'latest_available', several: false };
  }
  const rank = (f: V2FormState): number =>
    (f.formKind === 'original' ? 0 : 2) + (f.portalOrderDate === null ? 0 : 1);
  const readable = forms
    .filter((f) => !f.ended && f.readable)
    .sort((a, b) => (rank(a) === rank(b) ? newerId(a.formId, b.formId) : rank(a) - rank(b)));
  const first = readable[0];
  return first === undefined
    ? null
    : { formId: first.formId, basis: 'only_readable', several: readable.length > 1 };
};
