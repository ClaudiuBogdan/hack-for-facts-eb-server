/**
 * The examples of the purchase text mask, one list for every implementation of the rule
 * (`text-mask-cases.json`: a text and the text as served). Every number in it is invented.
 */
import cases from './text-mask-cases.json' with { type: 'json' };

export interface TextMaskCase {
  readonly text: string;
  readonly served: string;
}

export const TEXT_MASK_CASES: readonly TextMaskCase[] = cases;

const masked = TEXT_MASK_CASES.find(({ text, served }) => text !== served);
if (masked === undefined) throw new Error('no masked example');

/** A text the mask changes, the text as served, and the part that must not be served. */
export const TEXT = masked.text;
export const SERVED = masked.served;
export const HIDDEN = TEXT.slice(SERVED.indexOf('[CI'), SERVED.indexOf(']') + 1);
