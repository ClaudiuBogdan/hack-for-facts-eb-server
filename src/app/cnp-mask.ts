/**
 * The API's CNP mask and list of hidden names. The matching rules live in common/privacy.
 *
 * - Responses: one `onSend` hook masks the serialized body (REST, GraphQL, MCP). It is added before
 *   any compression, ETag or cache header logic, so a cached or compressed body is the masked one.
 *   A body the hook cannot read (already encoded, a binary type, a stream over the cap, an unknown
 *   payload) is never passed through: the answer becomes a 500 with no-store.
 *   An answer in pieces (`JsonPieces`) is masked piece by piece, the thread free between two of
 *   them, and sent once every piece is masked.
 * - Inputs: a valid CNP in a URL (path or query), or in the body of a GraphQL, MCP, agent or NGO
 *   export request (also through a unicode escape or an exponent literal), is refused with a 400 that says
 *   nothing about whether the code exists. Webhooks are not inputs a caller types and are left
 *   alone. A purchase id is a hash and is not read for digits where one is expected: the lookup
 *   route's `purchaseId`, the GraphQL variable of that name when the request uses it for the
 *   purchase alone, the purchase tool's argument. REST GET values, GraphQL queries and the NGO
 *   export use the list before validation.
 * - Logs: only counts and request numbers for hidden names.
 *
 * Hijacked replies bypass this hook. The CSV exports mask CNPs per written chunk
 * (`campaign-admin/shell/rest/csv.ts`). Agent tool results go through the kernel MCP.
 *
 * Registered once per process: the legacy app adds it at its root, and the redesign surface it
 * mounts on a child scope finds the decorator and skips.
 */

import { Readable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { Kind, parse, visit, type ASTNode } from 'graphql';

import { maskGraphqlResponse } from '../common/privacy/amounts.js';
import {
  CNP_MASK_VERSION,
  inputHoldsCnp,
  maskCnpForLog,
  maskCnpJson,
  maskCnpRuns,
  purchaseInputHoldsCnp,
  toolInputHoldsCnp,
} from '../common/privacy/cnp.js';
import { JsonPieces } from '../infra/http/json-pieces.js';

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
/** An answer in pieces from this size on is told to the log, before the cap refuses it. */
const NEAR_CAP_BYTES = 48 * 1024 * 1024;
const WEBHOOK_PREFIX = '/api/v1/webhooks/';
const GRAPHQL_PATH = '/api/v1/graphql';
const MCP_PATH = '/api/v1/mcp';
const AGENT_PREFIX = '/api/v1/agent';
/** A search by POST, like GraphQL. */
const NGO_EXPORT_PATH = '/api/v1/ngos/finder/export';
const PURCHASE_LOOKUP_PATH = '/api/v1/procurement/da/purchases/lookup';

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
  path === NGO_EXPORT_PATH ||
  path === AGENT_PREFIX ||
  path.startsWith(`${AGENT_PREFIX}/`);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** One AST node, not a list of them (the visitor hands over either). */
const nodeOf = (value: ASTNode | readonly ASTNode[] | undefined): ASTNode | undefined =>
  value !== undefined && 'kind' in value ? value : undefined;

/**
 * Whether a GraphQL document uses `$purchaseId` only as the `purchaseId` argument of
 * `procurementDaPurchase`, the field that compares it whole with stored ids. A variable's name
 * alone does not say where its value goes, so every use is read from the parsed document.
 */
const namesPurchaseOnly = (query: unknown): boolean => {
  if (typeof query !== 'string') return false;
  let uses = 0;
  let asPurchase = 0;
  try {
    visit(parse(query, { noLocation: true }), {
      enter(node, _key, parent, _path, ancestors) {
        if (node.kind !== Kind.VARIABLE || node.name.value !== 'purchaseId') return;
        const holder = nodeOf(parent);
        if (holder?.kind === Kind.VARIABLE_DEFINITION) return;
        uses += 1;
        const field = nodeOf(ancestors.at(-2));
        if (
          holder?.kind === Kind.ARGUMENT &&
          holder.name.value === 'purchaseId' &&
          field?.kind === Kind.FIELD &&
          field.name.value === 'procurementDaPurchase'
        )
          asPurchase += 1;
      },
    });
  } catch {
    return false;
  }
  return uses > 0 && uses === asPurchase;
};

/**
 * Whether a checked body holds a CNP. A purchase id named where one is expected (the `purchaseId`
 * variable of a GraphQL request that uses it for the purchase alone, the purchase tool's
 * arguments in one MCP call) is read by `purchaseInputHoldsCnp`; a batch, and everything else in
 * the body, as any input. The document is parsed only for a request that this would let through.
 */
const bodyHoldsCnp = (route: string, body: unknown): boolean => {
  if (!isRecord(body)) return inputHoldsCnp(body);
  if (route === GRAPHQL_PATH) {
    const { variables, ...rest } = body;
    if (inputHoldsCnp(rest)) return true;
    if (!inputHoldsCnp(variables)) return false;
    return purchaseInputHoldsCnp(variables) || !namesPurchaseOnly(rest['query']);
  }
  if (route === MCP_PATH && body['method'] === 'tools/call' && isRecord(body['params'])) {
    const { params, ...rest } = body;
    const { arguments: args, ...call } = params;
    return inputHoldsCnp(rest) || inputHoldsCnp(call) || toolInputHoldsCnp(call['name'], args);
  }
  return inputHoldsCnp(body);
};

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

const logCnpMasked = (request: FastifyRequest, count: number): void => {
  request.log.info(
    {
      route: request.routeOptions.url ?? 'unmatched',
      cnpMasked: count,
      cnpMaskVersion: CNP_MASK_VERSION,
    },
    'cnp mask: runs masked'
  );
};

/**
 * Masks an answer in pieces as the whole would be: a cut lies between two JSON values, and neither a
 * run of digits nor a name reaches from one value into the next. Nothing is sent before the last
 * piece is masked, so a piece that cannot be made or read still makes the whole answer a 500.
 */
const maskPieces = async (
  request: FastifyRequest,
  reply: FastifyReply,
  pieces: JsonPieces
): Promise<unknown> => {
  const names = request.hiddenNames;
  const masked: Buffer[] = [];
  const requestNos = new Set<string>();
  let [bytes, cnps, hidden] = [0, 0, 0];
  try {
    for await (const piece of pieces as AsyncIterable<string>) {
      const cnp = maskCnpJson(piece);
      cnps += cnp.count;
      let { text } = cnp;
      if (names?.hasNames === true) {
        const found = names.mask(text);
        hidden += found.count;
        for (const requestNo of found.requestNos) requestNos.add(requestNo);
        text = found.value;
      }
      const buffer = Buffer.from(text, 'utf8');
      bytes += buffer.length;
      if (bytes > CNP_MASK_STREAM_CAP_BYTES) {
        pieces.destroy();
        return failClosed(request, reply, 'stream');
      }
      masked.push(buffer);
      await nextTurn();
      // Nobody waits for the rest any more: neither made nor masked.
      if (reply.raw.destroyed) {
        pieces.destroy();
        return failClosed(request, reply, 'stream');
      }
    }
  } catch {
    return failClosed(request, reply, 'stream');
  }
  if (bytes >= NEAR_CAP_BYTES)
    request.log.warn(
      {
        route: request.routeOptions.url ?? 'unmatched',
        bytes,
        capBytes: CNP_MASK_STREAM_CAP_BYTES,
      },
      'cnp mask: answer in pieces near its cap'
    );
  if (cnps > 0) logCnpMasked(request, cnps);
  if (hidden > 0) request.log.info({ count: hidden, requestNos: [...requestNos] }, 'Names hidden');
  void reply.header('content-length', bytes);
  return Readable.from(masked, { objectMode: false });
};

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
  if (payload instanceof JsonPieces && mode === 'json' && routeOf(request) !== GRAPHQL_PATH)
    return maskPieces(request, reply, payload);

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
      ? maskGraphqlResponse(text, reply)
      : maskText(mode, text);
  let result = body;
  if (masked.count > 0) {
    logCnpMasked(request, masked.count);
    result = typeof body === 'string' ? masked.text : Buffer.from(masked.text, 'latin1');
  }
  if (request.hiddenNames?.hasNames === true) {
    const whole = typeof result === 'string' ? result : result.toString('utf8');
    const { value, count, requestNos } = request.hiddenNames.mask(whole);
    if (count > 0) request.log.info({ count, requestNos }, 'Names hidden');
    if (value !== whole) result = typeof result === 'string' ? value : Buffer.from(value, 'utf8');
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
    const queryHoldsCnp =
      route === PURCHASE_LOOKUP_PATH
        ? purchaseInputHoldsCnp(request.query)
        : inputHoldsCnp(request.query);
    if (
      !inputHoldsCnp(decodedPath(pathOf(request.url))) &&
      !queryHoldsCnp &&
      !inputHoldsCnp(request.params) &&
      (body === undefined || !bodyHoldsCnp(route, body))
    ) {
      // GraphQL has no mutations here, so all of its strings may be read as a search.
      const names = request.hiddenNames;
      if (names?.hasSearchNames === true) {
        if (request.method === 'GET') request.query = names.rewriteSearch(request.query);
        else if (route === GRAPHQL_PATH || route === NGO_EXPORT_PATH)
          request.body = names.rewriteSearch(request.body);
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
