/** The website's landing search accepts a single q, including literal + and leading zeroes. */
export const landingSearchUrl = (clientBaseUrl: string, term: string): string => {
  const query = new URLSearchParams({ q: term }).toString().replaceAll('+', '%20');
  return `${new URL(clientBaseUrl).origin}/?${query}`;
};

/** Update a search URL stored in an index hit; record and external source links stay as supplied. */
export const currentSearchHitUrl = (value: string, clientBaseUrl: string): string => {
  if (!URL.canParse(value, clientBaseUrl)) return value;
  const url = new URL(value, clientBaseUrl);
  const clientOrigin = new URL(clientBaseUrl).origin;
  if (url.origin !== clientOrigin && url.origin !== 'https://transparenta.eu') return value;
  const retired =
    url.pathname === '/experimental/search' || url.pathname === '/experimental/search/';
  if (!retired && !(url.pathname === '/' && url.searchParams.has('q'))) return value;
  const terms = url.searchParams.getAll('q');
  return landingSearchUrl(clientOrigin, terms.length === 1 ? (terms[0] ?? '') : '');
};
