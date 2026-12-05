/** Accept any HTTPS port on a configured hostname. The input must already be a bare origin. */
export function isTrustedHttpsOrigin(
  origin: string,
  hostnames: readonly string[] | undefined
): boolean {
  if (hostnames === undefined || hostnames.length === 0) return false;
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && url.origin === origin && hostnames.includes(url.hostname);
  } catch {
    return false;
  }
}
