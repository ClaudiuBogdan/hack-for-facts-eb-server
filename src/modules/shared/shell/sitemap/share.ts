/**
 * Shared Kernel — a sitemap list one pod builds and the other reads (root, 3 Dec 2026, the
 * companies: one build of about 46 GB of reads a day instead of one per pod).
 *
 * The blob holds codes only, never a name: a header line `v1 <key> <count> <sha256 of the body>`,
 * then one code a line, gzipped. The key carries the registry scope (edition, publication and
 * access epochs), so a reader of another scope refuses it and builds. A reader also refuses a
 * damaged blob, a changed count or digest, and any line that is not a company code (at most 10
 * digits, no leading zero), and a blob that inflates past the largest list a type may hold. A
 * refused or missing blob is never an empty list: the reader builds. Compression runs on the
 * thread pool, so a list of megabytes never stalls the API's event loop.
 *
 * The store is the queue's existing Redis (`BULLMQ_REDIS_URL`), with its own client: no new
 * infrastructure, no new secret, keys under `sitemap:`.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';

import { Redis } from 'ioredis';
import { err, ok, type Result } from 'neverthrow';

import { inPieces } from './pieces.js';
import { serviceUnavailable, type ApiError } from '../../core/errors.js';
import { pieceEnds, type InPieces } from '../../core/sitemap.js';

import type { QueueRedisHealthConfig } from '@/infra/queue/redis-health.js';

/** Why a shared blob is not used. */
export type SharedListRefusal = 'other-scope' | 'corrupt';

const FORMAT = 'v1';
const CODE = /^[1-9][0-9]{0,9}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const COUNT = /^(0|[1-9][0-9]{0,8})$/u;
/**
 * The most a blob may inflate to: the largest list a type may hold (64 parts of 50,000 codes),
 * each code of at most 10 digits and its newline, plus a header.
 */
const MAX_SHARED_CODES = 64 * 50_000;
const MAX_INFLATED_BYTES = MAX_SHARED_CODES * 11 + 1_024;

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

const digestOf = (body: string): string => createHash('sha256').update(body).digest('hex');

/** The blob of `codes` under `key`. */
export const encodeSharedList = async (key: string, codes: readonly string[]): Promise<Buffer> => {
  const body = codes.join('\n');
  return gzipAsync(
    Buffer.from(`${FORMAT} ${key} ${String(codes.length)} ${digestOf(body)}\n${body}`)
  );
};

/** The codes of a blob written under `key`, or why it is refused. */
export const decodeSharedList = async (
  key: string,
  blob: Buffer
): Promise<Result<readonly string[], SharedListRefusal>> => {
  let text: string;
  try {
    // Past the bound, inflating stops with an error: refused, never a stalled or exhausted pod.
    text = (await gunzipAsync(blob, { maxOutputLength: MAX_INFLATED_BYTES })).toString('utf8');
  } catch {
    return err('corrupt');
  }
  const newline = text.indexOf('\n');
  // The writer always ends its header with a newline, even before an empty body.
  if (newline === -1) return err('corrupt');
  const header = text.slice(0, newline).split(' ');
  const body = text.slice(newline + 1);
  const [format, blobKey, count, digest] = header;
  if (
    header.length !== 4 ||
    format !== FORMAT ||
    count === undefined ||
    !COUNT.test(count) ||
    digest === undefined ||
    !DIGEST.test(digest)
  ) {
    return err('corrupt');
  }
  // More codes than any type may hold would only fail the build's final check, again and again.
  if (Number(count) > MAX_SHARED_CODES) return err('corrupt');
  if (blobKey !== key) return err('other-scope');
  if (digestOf(body) !== digest) return err('corrupt');
  const codes = body === '' ? [] : await inPieces(codesOf(body));
  return codes?.length === Number(count) ? ok(codes) : err('corrupt');
};

/** The codes of a body, one a line; null at the first line that is none. */
function* codesOf(body: string): InPieces<string[] | null> {
  const codes: string[] = [];
  for (let start = 0; start <= body.length;) {
    if (pieceEnds(codes.length)) yield;
    const newline = body.indexOf('\n', start);
    const end = newline === -1 ? body.length : newline;
    const code = body.slice(start, end);
    if (!CODE.test(code)) return null;
    codes.push(code);
    start = end + 1;
  }
  return codes;
}

/** The shared store of sitemap lists: a missing key reads null. */
export interface SitemapShare {
  read(key: string): Promise<Result<Buffer | null, ApiError>>;
  write(key: string, blob: Buffer, ttlSeconds: number): Promise<Result<void, ApiError>>;
  close(): void;
}

const UNREACHABLE = 'the shared sitemap list store is not reachable';

/**
 * The share over the queue's Redis, with its own client (a list is megabytes: its command
 * timeout is longer than the health probe's). Errors never carry the endpoint.
 */
export const makeRedisSitemapShare = (config: QueueRedisHealthConfig): SitemapShare => {
  const redis = new Redis(config.url, {
    ...(config.username === undefined ? {} : { username: config.username }),
    password: config.password,
    tls: {
      ca: readFileSync(config.caFile),
      rejectUnauthorized: true,
      servername: new URL(config.url).hostname,
    },
    lazyConnect: true,
    disableClientInfo: true,
    enableReadyCheck: false,
    connectTimeout: 2_000,
    commandTimeout: 15_000,
    socketTimeout: 20_000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: true,
    autoResendUnfulfilledCommands: false,
    retryStrategy: () => 5_000,
  });
  // Driver errors can include the endpoint: never logged here.
  redis.on('error', () => undefined);
  return {
    async read(key) {
      try {
        return ok(await redis.getBuffer(key));
      } catch {
        return err(serviceUnavailable(UNREACHABLE));
      }
    },
    async write(key, blob, ttlSeconds) {
      try {
        await redis.set(key, blob, 'EX', ttlSeconds);
        return ok(undefined);
      } catch {
        return err(serviceUnavailable(UNREACHABLE));
      }
    },
    close() {
      redis.disconnect();
    },
  };
};
