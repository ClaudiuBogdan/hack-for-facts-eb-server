/**
 * Shared Kernel — the address a request is counted by.
 *
 * `cf-connecting-ip` holds the visitor's address: the edge adds it, and the website's server passes
 * it on when it calls the API itself. `request.ip` is not used for counting, because it follows
 * `x-forwarded-for`.
 */

import { isIP } from 'node:net';

/** One plain address in one spelling: IPv6 compressed, IPv4 inside IPv6 as IPv4. */
export const plainAddress = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || value.includes('%') || value.length > 45) return undefined;
  const family = isIP(value);
  if (family === 4) return value;
  if (family !== 6) return undefined;
  const normalized = new URL(`http://[${value}]`).hostname.slice(1, -1);
  if (!normalized.startsWith('::ffff:')) return normalized;
  const hex = normalized
    .slice(7)
    .split(':')
    .map((part) => part.padStart(4, '0'))
    .join('');
  return [...Buffer.from(hex, 'hex')].join('.');
};

/** The first 64 bits of an IPv6 address: what one connection usually holds as a whole. */
const network64 = (address: string): string => {
  const [head = '', tail = ''] = address.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === '' ? [] : tail.split(':');
  const zeros = Array.from({ length: 8 - left.length - right.length }, () => '0');
  return `${[...left, ...zeros, ...right].slice(0, 4).join(':')}::/64`;
};

/**
 * The key a per-caller limit counts by: an IPv4 address, or the /64 of an IPv6 one. Undefined
 * without a readable header, which only a call from inside the platform has; such a call belongs to
 * no visitor and is not counted against one.
 */
export const callerAddress = (request: {
  readonly headers?: Readonly<Record<string, unknown>>;
}): string | undefined => {
  const address = plainAddress(request.headers?.['cf-connecting-ip']);
  return address?.includes(':') === true ? network64(address) : address;
};
