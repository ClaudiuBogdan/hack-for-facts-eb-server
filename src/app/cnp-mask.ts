/**
 * The API's CNP mask and list of hidden names. The matching rules live in common/privacy.
 *
 * - Responses: one `onSend` hook masks the serialized body (REST, GraphQL, MCP). It is added before
 *   any compression, ETag or cache header logic, so a cached or compressed body is the masked one.
 *   A body the hook cannot read (already encoded, a binary type, a stream over the cap, an unknown
 *   payload) is never passed through: the answer becomes a 500 with no-store.
 * - Inputs: a valid CNP in a URL (path or query), or in the body of a GraphQL, MCP or agent
 *   request (also through a unicode escape or an exponent literal), is refused with a 400 that says
 *   nothing about whether the code exists. Webhooks are not inputs a caller types and are left
 *   alone. REST GET values and GraphQL queries use the list before validation.
 * - Logs: only counts and request numbers for hidden names.
 *
 * Hijacked replies bypass this hook. The CSV exports mask CNPs per written chunk
 * (`campaign-admin/shell/rest/csv.ts`). Agent tool results go through the kernel MCP.
 *
 * Registered once per process: the legacy app adds it at its root, and the redesign surface it
 * mounts on a child scope finds the decorator and skips.
 */

import { isUtf8 } from 'node:buffer';

import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { getOperationAST, Kind, OperationTypeNode, parse, print, visit } from 'graphql';
import { fromThrowable } from 'neverthrow';

import { maskBudgetGraphqlResponse } from '../common/privacy/budget-amounts.js';
import {
  CNP_MASK_VERSION,
  inputHoldsCnp,
  maskCnpForLog,
  maskCnpJson,
  maskCnpRuns,
} from '../common/privacy/cnp.js';

import type { HiddenNames } from '../common/privacy/hidden-names.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

type NameSnapshot = HiddenNames & { readonly version: string };
interface NameSource {
  read?: () => NameSnapshot;
}

declare module 'fastify' {
  interface FastifyRequest {
    hiddenNames?: NameSnapshot;
  }
}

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

/** The route Fastify matched (its pattern), else the decoded path: never the raw URL alone. */
const routeOf = (request: FastifyRequest): string =>
  request.routeOptions.url ?? decodedPath(pathOf(request.url));

/**
 * A request path as a log may keep it: no query string, percent-decoded (so an encoded code is
 * seen) and CNP-masked with no hash exception.
 */
export const cnpSafeLogPath = (url: string): string => maskCnpForLog(decodedPath(pathOf(url)));

const isBodyChecked = (path: string): boolean =>
  path === GRAPHQL_PATH ||
  path === MCP_PATH ||
  path === AGENT_PREFIX ||
  path.startsWith(`${AGENT_PREFIX}/`);

const parseVariables = fromThrowable(JSON.parse as (text: string) => unknown);
const VariablesSchema = Type.Record(Type.String(), Type.Unknown());

/** Mercurius receives GET variables as serialized JSON and POST variables as a value.
 * Leave syntax and operation errors for its normal validation. */
function rewriteGraphql(input: unknown, names: HiddenNames, get: boolean): void {
  if (typeof input !== 'object' || input === null) return;
  const body = input as Record<string, unknown>;
  const source = body['query'];
  if (typeof source !== 'string') return;
  let document;
  try {
    document = parse(source);
  } catch {
    return;
  }
  const operation = body['operationName'];
  if (
    getOperationAST(document, typeof operation === 'string' ? operation : undefined)?.operation !==
    OperationTypeNode.QUERY
  )
    return;
  const updated = visit(document, {
    [Kind.STRING]: (node) => {
      const value = names.rewriteSearch(node.value);
      return value === node.value ? undefined : { ...node, value };
    },
  });
  if (updated !== document) body['query'] = print(updated);
  const variables = body['variables'];
  if (get && typeof variables === 'string') {
    const parsed = parseVariables(variables);
    if (parsed.isOk() && Value.Check(VariablesSchema, parsed.value)) {
      const rewritten = names.rewriteSearch(parsed.value);
      if (rewritten !== parsed.value) body['variables'] = JSON.stringify(rewritten);
    }
  } else if (variables !== undefined) body['variables'] = names.rewriteSearch(variables);
}

const refuse = (request: FastifyRequest, reply: FastifyReply, id: unknown): FastifyReply => {
  void reply.code(400).header('cache-control', 'no-store');
  const path = routeOf(request);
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

/** Charsets whose digits, quotes and backslashes are single ASCII bytes. */
const UTF16_BE_BOM = Buffer.from([0xfe, 0xff]);
const UTF16_LE_BOM = Buffer.from([0xff, 0xfe]);
const ASCII_CHARSETS = new Set(['utf-8', 'utf8', 'us-ascii', 'ascii', 'iso-8859-1', 'latin1']);

const CHARSET = /charset\s*=\s*"?([^";\s]+)/giu;

const modeOf = (contentType: string): BodyMode => {
  const type = (contentType.split(';')[0] ?? '').trim().toLowerCase();
  // A body in another charset (UTF-16) cannot be read byte-wise: not passed through. Every
  // charset= the header names counts, quoted parameters included (no parameter parsing to fool).
  for (const match of contentType.matchAll(CHARSET))
    if (!ASCII_CHARSETS.has((match[1] ?? '').toLowerCase())) return 'binary';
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

/**
 * The client has already gone: its connection is closed, so no answer reaches it. A client that
 * aborts a compressed reply (a deadline, a navigation) makes the compressed stream fail, and the
 * error path sends again with the first attempt's `content-encoding` still set.
 */
const clientGone = (request: FastifyRequest, reply: FastifyReply): boolean =>
  request.raw.destroyed || reply.raw.destroyed;

/**
 * The answer for a body the hook cannot read: never the body itself. Logged as an error, unless
 * the client has already gone (then nothing is served to anyone): logged at info.
 */
const failClosed = (request: FastifyRequest, reply: FastifyReply, reason: string): string => {
  const route = request.routeOptions.url ?? 'unmatched';
  if (clientGone(request, reply))
    request.log.info({ route, reason }, 'cnp mask: client gone, refused');
  else request.log.error({ route, reason }, 'cnp mask: body not readable, refused');
  void reply.code(500);
  for (const name of [
    'content-encoding',
    'content-length',
    'content-range',
    'content-disposition',
    'accept-ranges',
    'etag',
    'last-modified',
    'vary',
  ])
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
  // A UTF-16/32 body under a text type (a BOM, or the NUL bytes of its ASCII characters): its
  // digits are not single bytes, so it cannot be read here.
  if (
    Buffer.isBuffer(body) &&
    (body.includes(0) ||
      body.subarray(0, 2).equals(UTF16_BE_BOM) ||
      body.subarray(0, 2).equals(UTF16_LE_BOM))
  )
    return failClosed(request, reply, 'charset');

  const text = typeof body === 'string' ? body : body.toString('latin1');
  const masked =
    mode === 'json' && request.routeOptions.url === GRAPHQL_PATH
      ? maskBudgetGraphqlResponse(text, reply)
      : maskText(mode, text);
  let result = body;
  if (masked.count > 0) {
    request.log.info(
      {
        route: request.routeOptions.url ?? 'unmatched',
        cnpMasked: masked.count,
        cnpMaskVersion: CNP_MASK_VERSION,
      },
      'cnp mask: runs masked'
    );
    result = typeof body === 'string' ? masked.text : Buffer.from(masked.text, 'latin1');
  }
  if (request.hiddenNames?.hasNames === true) {
    const latin = /charset\s*=\s*"?(?:iso-8859-1|latin1)/iu.test(
      String(reply.getHeader('content-type'))
    );
    if (Buffer.isBuffer(result) && !latin && !isUtf8(result))
      return failClosed(request, reply, 'charset');
    const { value, count, requestNos } = request.hiddenNames.maskBody(
      result,
      latin ? 'latin1' : 'utf8'
    );
    if (count > 0) request.log.info({ count, requestNos }, 'Names hidden');
    result = value;
  }
  if (result !== body) reply.removeHeader('content-length');
  return result;
};

/**
 * Fastify's `frameworkErrors` handler, set on both apps: a URL the router cannot decode is
 * answered outside the hooks, and the default body echoes the raw URL (a CNP in it included). This
 * one names no input, not even the request id (a caller may set it through a header).
 */
export const cnpSafeFrameworkErrors = (
  error: { readonly code?: string },
  _request: FastifyRequest,
  reply: FastifyReply
): void => {
  const badUrl = error.code === 'FST_ERR_BAD_URL';
  void reply
    .code(badUrl ? 400 : 500)
    .header('cache-control', 'no-store')
    .send({
      ok: false,
      error: badUrl ? 'INVALID_INPUT' : 'INTERNAL_SERVER_ERROR',
      message: badUrl ? 'The request URL is not valid.' : 'The request could not be routed.',
    });
};

/**
 * Adds the mask to `app` (once per process tree), before the routes it covers (an instance hook
 * applies to routes added after it). Its `onSend` comes before compression whatever the order:
 * @fastify/compress attaches its `onSend` to each route, and Fastify runs instance hooks before
 * route hooks (pinned in tests/integration/cnp-mask.test.ts). Call it first anyway.
 */
export const registerCnpMask = (app: FastifyInstance): NameSource => {
  if (app.hasDecorator(REGISTERED)) return app.getDecorator<NameSource>(REGISTERED);
  const names: NameSource = {};
  app.decorate(REGISTERED, names);
  // Pin the same snapshot for the request, its validators and its response.
  app.addHook('onRequest', (request, _reply, done) => {
    if (names.read !== undefined) request.hiddenNames = names.read();
    done();
  });

  // preValidation, after every onRequest hook: CORS has set its headers, so a browser reads the
  // refusal; schema validation (whose messages could echo a value) has not run yet. The route is
  // the one Fastify matched, so an encoded path (`/api/v1/%6dcp`) cannot skip the body check.
  app.addHook('preValidation', async (request, reply) => {
    const route = routeOf(request);
    if (route.startsWith(WEBHOOK_PREFIX)) return;
    const body =
      isBodyChecked(route) && request.body !== undefined && request.body !== null
        ? request.body
        : undefined;
    if (
      !inputHoldsCnp(decodedPath(pathOf(request.url))) &&
      !inputHoldsCnp(request.query) &&
      !inputHoldsCnp(request.params) &&
      (body === undefined || !inputHoldsCnp(body))
    ) {
      const snapshot = request.hiddenNames;
      if (snapshot?.hasSearchNames === true) {
        const get = request.method === 'GET';
        if (route === GRAPHQL_PATH) rewriteGraphql(get ? request.query : body, snapshot, get);
        else if (get) request.query = snapshot.rewriteSearch(request.query);
      }
      return;
    }
    const id = typeof body === 'object' ? (body as { id?: unknown }).id : undefined;
    return refuse(request, reply, id);
  });

  app.addHook('onSend', async (request, reply, payload) => {
    try {
      if (request.hiddenNames === undefined && names.read !== undefined)
        request.hiddenNames = names.read();
      return await maskPayload(request, reply, payload);
    } catch {
      return failClosed(request, reply, 'error');
    }
  });
  return names;
};
