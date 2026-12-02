import type { FilterInput } from '@/modules/shared/index.js';

/** Current client routes; registry escaping is reversible for literal hyphens and tildes. */
export const ngoProfileLink = (
  clientBaseUrl: string,
  cui: string | null | undefined,
  registryNumber?: string
): string => {
  if (cui !== null && cui !== undefined) return `${clientBaseUrl}/ngos/${encodeURIComponent(cui)}`;
  if (registryNumber === undefined) return `${clientBaseUrl}/ngos/registry`;
  const slug = registryNumber.replaceAll('~', '~~').replaceAll('-', '~-').replaceAll('/', '-');
  return `${clientBaseUrl}/ngos/registry/${encodeURIComponent(slug)}`;
};

/** The website opens the selection from its first page, independently of an MCP cursor. */
export const ngoRegistryListLink = (base: string, filter: FilterInput): string => {
  const query = new URLSearchParams();
  for (const key of ['registryNumber', 'county', 'category', 'status']) {
    const value = filter[key]?.['eq'];
    if (typeof value === 'string') query.set(key, value);
  }
  const name = filter['name']?.['contains'];
  if (typeof name === 'string') query.set('q', name);
  const utility = filter['publicUtility']?.['eq'];
  if (typeof utility === 'boolean') query.set('publicUtility', utility ? 'yes' : 'no');
  return `${base}/ngos/registry${query.size === 0 ? '' : `?${query.toString().replaceAll('+', '%20')}`}`;
};
