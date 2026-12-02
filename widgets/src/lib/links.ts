export const SITE_BASE = 'https://transparenta.eu';

/** Index links may point to an external public source or to this deployment's client. */
export const httpLink = (value: unknown, site?: string): string | undefined => {
  if (
    typeof value !== 'string' ||
    value.trim() !== value ||
    value.includes('\\') ||
    value.includes('\n') ||
    value.includes('\r') ||
    value.includes('\t')
  )
    return undefined;
  try {
    const relative = value.startsWith('/') && !value.startsWith('//') && site !== undefined;
    if (!relative && !/^https?:\/\//iu.test(value)) return undefined;
    const url = new URL(value, site);
    if (url.username !== '' || url.password !== '') return undefined;
    return url.href;
  } catch {
    return undefined;
  }
};

export const siteOrigin = (link: unknown): string => {
  const url = httpLink(link);
  return url === undefined ? SITE_BASE : new URL(url).origin;
};
