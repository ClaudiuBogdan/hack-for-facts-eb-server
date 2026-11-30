/**
 * The API's CNP mask on every route (owner decision of 30 Nov 2026; `common/privacy/cnp.ts` holds
 * the rule).
 *
 * - Responses: one `onSend` hook masks the serialized body (REST, GraphQL, MCP). It is added before
 *   any compression, ETag or cache header logic, so a cached or compressed body is the masked one.
 *   A body the hook cannot read (already encoded, a binary type, a stream over the cap, an unknown
 *   payload) is never passed through: the answer becomes a 500 with no-store.
 * - Inputs: a valid CNP in a URL (path or query), or in the body of a GraphQL, MCP or agent
 *   request, is refused with a 400 that says nothing about whether the code exists. Webhooks are
 *   not inputs a caller types and are left alone.
 * - Logs: a per-route count of masked runs, never a value; a refused input is not logged.
 *
 * Paths `onSend` never sees (a hijacked reply) mask on their own: the CSV exports per written chunk
 * (`campaign-admin/shell/rest/csv.ts`) and the agent through its tools' output (the kernel MCP).
 *
 * Registered once per process: the legacy app adds it at its root, and the redesign surface it
 * mounts on a child scope finds the decorator and skips.
 */

import {
  CNP_MASK_VERSION,
  inputHoldsCnp,
  maskCnpJson,
  maskCnpRuns,
} from '../common/privacy/cnp.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

const REGISTERED = 'cnpMaskRegistered';
/** The largest stream body the hook buffers to mask; a larger one fails closed. */
export const CNP_MASK_STREAM_CAP_BYTES = 64 * 1024 * 1024;
const WEBHOOK_PREFIX = '/api/v1/webhooks/';
const GRAPHQL_PATH = '/api/v1/graphql';
const MCP_PATH = '/api/v1/mcp';
const AGENT_PREFIX = '/api/v1/agent';

const REFUSAL =
  'The request carries a personal numeric code (CNP), which this API does not accept.';

const pathOf = (url: string): string => {
  const end = url.search(/[?#]/u);
  return end === -1 ? url : url.slice(0, end);
};

const decodedPath = (path: string): string => {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
};

const isBodyChecked = (path: string): boolean =>
  path === GRAPHQL_PATH ||
  path === MCP_PATH ||
  path === AGENT_PREFIX ||
  path.startsWith(`${AGENT_PREFIX}/`);

const refuse = (request: FastifyRequest, reply: FastifyReply, id: unknown): FastifyReply => {
  void reply.code(400).header('cache-control', 'no-store');
  const path = pathOf(request.url);
  if (path === GRAPHQL_PATH)
    return reply.send({
      data: null,
      errors: [{ message: REFUSAL, extensions: { code: 'BAD_USER_INPUT' } }],
    });
  if (path === MCP_PATH)
    return reply.send({
      jsonrpc: '2.0',
      id: typeof id === 'string' || typeof id === 'number' ? id : null,
      error: { code: -32602, message: REFUSAL },
    });
  return reply.send({
    ok: false,
    error: 'INVALID_INPUT',
    message: REFUSAL,
    meta: { requestId: request.id },
  });
};

type BodyMode = 'json' | 'text' | 'binary';

const modeOf = (contentType: string): BodyMode => {
  const type = (contentType.split(';')[0] ?? '').trim().toLowerCase();
  if (type === '' || type.startsWith('text/'))
    return type === 'text/event-stream' ? 'json' : 'text';
  if (type === 'application/json' || type.endsWith('+json')) return 'json';
  if (
    type === 'application/javascript' ||
    type === 'application/xml' ||
    type.endsWith('+xml') ||
    type === 'application/x-www-form-urlencoded'
  )
    return 'text';
  return 'binary';
};

const isStream = (payload: unknown): payload is NodeJS.ReadableStream =>
  typeof payload === 'object' &&
  payload !== null &&
  typeof (payload as { pipe?: unknown }).pipe === 'function' &&
  typeof (payload as { on?: unknown }).on === 'function';

/** The whole stream, or null when it errors or passes the cap. */
const collect = async (stream: NodeJS.ReadableStream): Promise<Buffer | null> => {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream as AsyncIterable<unknown>) {
      const buffer =
        typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8')
          : Buffer.isBuffer(chunk)
            ? chunk
            : chunk instanceof Uint8Array
              ? Buffer.from(chunk)
              : null;
      if (buffer === null) return null;
      size += buffer.length;
      if (size > CNP_MASK_STREAM_CAP_BYTES) {
        (stream as { destroy?: () => void }).destroy?.();
        return null;
      }
      chunks.push(buffer);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks);
};

/** The answer for a body the hook cannot read: never the body itself. */
const failClosed = (request: FastifyRequest, reply: FastifyReply, reason: string): string => {
  request.log.error(
    { route: request.routeOptions.url ?? 'unmatched', reason },
    'cnp mask: body not readable, refused'
  );
  void reply.code(500);
  for (const name of ['content-encoding', 'content-length', 'etag', 'last-modified', 'vary'])
    reply.removeHeader(name);
  void reply.header('cache-control', 'no-store');
  void reply.header('content-type', 'application/json; charset=utf-8');
  return JSON.stringify({
    ok: false,
    error: 'INTERNAL_SERVER_ERROR',
    message: 'The response could not be checked for personal codes.',
    meta: { requestId: request.id },
  });
};

const maskText = (mode: 'json' | 'text', text: string) =>
  mode === 'json' ? maskCnpJson(text) : maskCnpRuns(text);

/**
 * Masks one payload. A Buffer is read as latin1 (one char per byte): digits, quotes and
 * backslashes are ASCII and a multibyte UTF-8 byte is never one of them, so the bytes outside a
 * masked run come back unchanged.
 */
export const maskPayload = async (
  request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown
): Promise<unknown> => {
  if (payload === null || payload === undefined) return payload;
  const encoding = reply.getHeader('content-encoding');
  if (encoding !== undefined && String(encoding).toLowerCase() !== 'identity')
    return failClosed(request, reply, 'encoded');
  const mode = modeOf(String(reply.getHeader('content-type') ?? ''));

  let body: string | Buffer;
  if (typeof payload === 'string' || Buffer.isBuffer(payload)) body = payload;
  else if (isStream(payload)) {
    const collected = await collect(payload);
    if (collected === null) return failClosed(request, reply, 'stream');
    body = collected;
  } else return failClosed(request, reply, 'payload');

  if (body.length === 0) return body;
  if (mode === 'binary') return failClosed(request, reply, 'binary');

  const text = typeof body === 'string' ? body : body.toString('latin1');
  const masked = maskText(mode, text);
  if (masked.count === 0) return body;
  request.log.info(
    {
      route: request.routeOptions.url ?? 'unmatched',
      cnpMasked: masked.count,
      cnpMaskVersion: CNP_MASK_VERSION,
    },
    'cnp mask: runs masked'
  );
  reply.removeHeader('content-length');
  return typeof body === 'string' ? masked.text : Buffer.from(masked.text, 'latin1');
};

/**
 * Adds the mask to `app` (once per process tree), before the routes it covers (an instance hook
 * applies to routes added after it). Its `onSend` comes before compression whatever the order:
 * @fastify/compress attaches its `onSend` to each route, and Fastify runs instance hooks before
 * route hooks (pinned in tests/integration/cnp-mask.test.ts). Call it first anyway.
 */
export const registerCnpMask = (app: FastifyInstance): void => {
  if (app.hasDecorator(REGISTERED)) return;
  app.decorate(REGISTERED, true);

  app.addHook('onRequest', async (request, reply) => {
    const path = pathOf(request.url);
    if (path.startsWith(WEBHOOK_PREFIX)) return;
    if (
      inputHoldsCnp(decodedPath(path)) ||
      inputHoldsCnp(request.query) ||
      inputHoldsCnp(request.params)
    )
      return refuse(request, reply, null);
  });

  app.addHook('preValidation', async (request, reply) => {
    const path = pathOf(request.url);
    if (!isBodyChecked(path) || request.body === undefined || request.body === null) return;
    if (!inputHoldsCnp(request.body)) return;
    const id = typeof request.body === 'object' ? (request.body as { id?: unknown }).id : undefined;
    return refuse(request, reply, id);
  });

  app.addHook('onSend', async (request, reply, payload) => {
    try {
      return await maskPayload(request, reply, payload);
    } catch {
      return failClosed(request, reply, 'error');
    }
  });
};
