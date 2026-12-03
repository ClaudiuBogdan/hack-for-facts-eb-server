/**
 * Shared Kernel — the list one pod builds and the other reads (root, 3 Dec 2026, the companies):
 * codes only, keyed by the registry scope, checked whole on read. A blob of another key, a
 * damaged one or one holding anything but codes is refused, and the reader builds instead.
 *
 * Every code below is invented.
 */
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { decodeSharedList, encodeSharedList } from '@/modules/shared/shell/sitemap/share.js';

import { inventedCode } from '../../fixtures/sitemap.js';

const KEY = 'sitemap:companies:onrc:published:1:3:7';
const CODES = ['9921004', '9921012', '99210203'];
const BODY = CODES.join('\n');
const DIGEST = createHash('sha256').update(BODY).digest('hex');
const EMPTY_DIGEST = createHash('sha256').update('').digest('hex');

describe('the shared list', () => {
  it('reads back the codes it was written with, under its own key', async () => {
    const blob = await encodeSharedList(KEY, CODES);
    expect((await decodeSharedList(KEY, blob))._unsafeUnwrap()).toEqual(CODES);
    const empty = await encodeSharedList(KEY, []);
    expect((await decodeSharedList(KEY, empty))._unsafeUnwrap()).toEqual([]);
  });

  it('refuses a blob written under another scope', async () => {
    const blob = await encodeSharedList('sitemap:companies:onrc:published:1:3:8', CODES);
    expect((await decodeSharedList(KEY, blob))._unsafeUnwrapErr()).toBe('other-scope');
  });

  it('refuses a damaged blob, another version, a changed count, a changed digest, no newline', async () => {
    const forged = (header: string, body = BODY) => gzipSync(Buffer.from(`${header}\n${body}`));
    const cases: readonly (readonly [string, Buffer])[] = [
      ['not gzip', Buffer.from('v1 nonsense')],
      ['nothing in it', gzipSync(Buffer.from(''))],
      // Each forged header below is right but for the one field it names.
      ['another version', forged(`v2 ${KEY} 3 ${DIGEST}`)],
      ['a count that differs', forged(`v1 ${KEY} 4 ${DIGEST}`)],
      ['a digest that differs', forged(`v1 ${KEY} 3 ${'0'.repeat(64)}`)],
      // An empty list's header with no newline after it: not what the writer writes.
      ['a header with no newline', gzipSync(Buffer.from(`v1 ${KEY} 0 ${EMPTY_DIGEST}`))],
    ];
    expect((await decodeSharedList(KEY, forged(`v1 ${KEY} 3 ${DIGEST}`)))._unsafeUnwrap()).toEqual(
      CODES
    );
    for (const [why, blob] of cases) {
      expect((await decodeSharedList(KEY, blob))._unsafeUnwrapErr(), why).toBe('corrupt');
    }
  });

  it('refuses a key that is not a code, even under a right digest', async () => {
    const bad = await encodeSharedList(KEY, ['9921004', 'TESTARE SRL']);
    expect((await decodeSharedList(KEY, bad))._unsafeUnwrapErr()).toBe('corrupt');
  });

  it('refuses a well-formed list of more codes than any type may hold, under the byte bound', async () => {
    // 9-digit codes: 64 parts and one more code still inflate to less than the bound.
    const codes = Array.from({ length: 64 * 50_000 + 1 }, (_, i) => inventedCode(10_000_000 + i));
    const blob = await encodeSharedList(KEY, codes);
    expect((await decodeSharedList(KEY, blob))._unsafeUnwrapErr()).toBe('corrupt');
    const fits = await encodeSharedList(KEY, codes.slice(0, 1_000));
    expect((await decodeSharedList(KEY, fits))._unsafeUnwrap()).toHaveLength(1_000);
  }, 60_000);

  it('refuses a well-formed list that inflates past 64 parts of 10-digit codes', async () => {
    // 1,000 codes past the largest list, each of 10 digits: past the bound and its header slack.
    const codes = Array.from({ length: 64 * 50_000 + 1_000 }, (_, i) =>
      inventedCode(100_000_000 + i)
    );
    expect(codes.every((code) => code.length === 10)).toBe(true);
    const blob = await encodeSharedList(KEY, codes);
    expect((await decodeSharedList(KEY, blob))._unsafeUnwrapErr()).toBe('corrupt');
  }, 60_000);

  it('refuses a blob that inflates past the largest list, without inflating it whole', async () => {
    // 40 MB of zeros gzip to about 40 KB; the bound is about 35 MB.
    const bomb = gzipSync(Buffer.alloc(40_000_000));
    expect(bomb.length).toBeLessThan(100_000);
    expect((await decodeSharedList(KEY, bomb))._unsafeUnwrapErr()).toBe('corrupt');
  });
});
