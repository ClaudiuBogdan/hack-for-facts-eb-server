/**
 * The portal writes a currency by its number in a list of its own; the money views say RON for 1
 * and `portal:<number>` for the rest. The portal's stored answers give the word beside the number.
 * Only an answer names the currency: a read, a filter, a sum or a grouping keeps the view's word.
 */
const PORTAL_CURRENCIES: ReadonlyMap<string, string | null> = new Map([
  ['portal:0', null], // the portal's "not stated"
  ['portal:2', 'EUR'],
  ['portal:3', 'USD'],
]);

/** The currency as an answer names it; a number that is not in the list stays as it is. */
export const servedCurrency = (word: string | null): string | null => {
  const name = word === null ? null : PORTAL_CURRENCIES.get(word);
  return name === undefined ? word : name;
};
