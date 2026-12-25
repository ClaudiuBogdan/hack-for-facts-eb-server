/**
 * Shared Kernel — MCP HTTP dispatch (foundation §6.3).
 *
 * The SDK's `StreamableHTTPServerTransport` routes through `@hono/node-server`,
 * which schedules a delayed `forceClose` that calls `socket.destroySoon()` —
 * absent on Fastify's `reply.raw` socket (and on the inject() dummy socket),
 * crashing the process with "socket.destroySoon is not a function".
 *
 * Instead each HTTP request gets a FRESH `McpServer` + in-process transport
 * (MCP lifecycle/`initialize` state is per-session, so a single shared server
 * would let one client's protocol state leak into another's). We feed the
 * request's JSON-RPC message in, capture the matching response, tear the server
 * down, and return. No sockets, no hono bridge — works under a real listen and
 * Fastify `inject()` alike.
 */

// eslint-disable-next-line import-x/no-unresolved -- SDK wildcard subpath exports
import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import type { PagedSurface, PagingDecision, PagingIdentity } from '../../core/paging-access.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

/** What one HTTP request tells the server it builds: the caller's paging identity. */
export interface McpDispatchContext {
  /** Absent on the agent path. Only the explicit account check can ask for sign-in. */
  readonly checkConnection?: () => Promise<string | undefined>;
  readonly pagingIdentity?: PagingIdentity;
  /** Called when the paging gate refuses a tool call of this request. */
  readonly onDenied?: () => void;
  /** Observes the same paging decision that will be applied to this tool call. */
  readonly onPagingDecision?: (
    surface: PagedSurface,
    args: Readonly<Record<string, unknown>>,
    decision: PagingDecision
  ) => void;
}

/** Factory for a freshly-built MCP server (kernel + module tools registered), per request. */
export type McpServerFactory = (context?: McpDispatchContext) => McpServer;

export interface McpHttpDispatcher {
  /** Dispatch one request, or acknowledge a notification or response with null. */
  dispatch(message: unknown, context?: McpDispatchContext): Promise<JsonRpcResponse | null>;
  close(): Promise<void>;
}

const invalidRequest = (): JsonRpcResponse => ({
  jsonrpc: '2.0',
  id: null,
  error: { code: -32_600, message: 'Invalid Request' },
});

/** The most list elements one message may hold over all its lists, and the most fields over all its objects. */
const MAX_PARTS = 1000;

/** The message's own id when it has a usable one: the refusal answers it. */
const idOf = (message: unknown): string | number | null => {
  const id =
    typeof message === 'object' && message !== null && 'id' in message ? message.id : undefined;
  return typeof id === 'string' || (typeof id === 'number' && Number.isSafeInteger(id)) ? id : null;
};

const tooManyParts = (message: unknown): JsonRpcResponse => ({
  jsonrpc: '2.0',
  id: idOf(message),
  error: {
    code: -32_600,
    message: `Too many list elements or fields in the request (at most ${String(MAX_PARTS)} of each)`,
  },
});

/**
 * Whether a message holds more list elements, or more fields, than one may, at any depth. It stops
 * at the first list or object that goes over, and keeps its own stack: the nesting is the caller's.
 */
const holdsTooManyParts = (message: unknown): boolean => {
  const open: unknown[] = [message];
  let elements = 0;
  let fields = 0;
  while (open.length > 0) {
    const value = open.pop();
    if (typeof value !== 'object' || value === null) continue;
    const children: unknown[] = Array.isArray(value) ? value : Object.values(value);
    if (Array.isArray(value)) elements += children.length;
    else fields += children.length;
    if (elements > MAX_PARTS || fields > MAX_PARTS) return true;
    for (const child of children) open.push(child);
  }
  return false;
};

/**
 * Build the per-request dispatcher. Each `dispatch` spins up a fresh server +
 * transport, runs one request to completion, and disposes the server — so MCP
 * session state never crosses requests. Notifications (no `id`) resolve to null.
 */
export const createMcpHttpDispatcher = (makeServer: McpServerFactory): McpHttpDispatcher => {
  let closed = false;

  return {
    async dispatch(raw: unknown, context?: McpDispatchContext): Promise<JsonRpcResponse | null> {
      if (closed)
        return { jsonrpc: '2.0', id: null, error: { code: -32_000, message: 'dispatcher closed' } };

      // Before any schema reads the message.
      if (holdsTooManyParts(raw)) return tooManyParts(raw);

      // Use the same envelope rules as the SDK. A message its protocol silently ignores
      // must never tie up a pending request until the timeout.
      const parsed = JSONRPCMessageSchema.safeParse(raw);
      if (!parsed.success) return invalidRequest();
      const message = parsed.data;
      // This stateless endpoint issues no server-to-client requests. Notifications
      // (including initialized) and client responses have no pending state to update.
      if (!('method' in message) || !('id' in message)) return null;
      const clientId = message.id;
      const server = makeServer(context);
      if (context?.checkConnection !== undefined)
        registerConnectionCheck(server, context.checkConnection);

      let resolveOnce: ((m: JsonRpcResponse | null) => void) | undefined;
      let responseTimer: ReturnType<typeof setTimeout> | undefined;

      const settle = (messageToSend: JsonRpcResponse | null): void => {
        const resolve = resolveOnce;
        if (resolve === undefined) return;
        resolveOnce = undefined;
        if (responseTimer !== undefined) {
          clearTimeout(responseTimer);
          responseTimer = undefined;
        }
        resolve(messageToSend);
      };

      const transport: Transport = {
        start: () => Promise.resolve(),
        close: () => {
          transport.onclose?.();
          return Promise.resolve();
        },
        // Capture the FIRST response for this request id (ignore server-
        // originated requests/notifications, which carry a method).
        send: (out) => {
          if (!('method' in out) && out.id === clientId) {
            settle({ ...out, id: clientId });
          }
          return Promise.resolve();
        },
      };

      try {
        await server.connect(transport);

        return await new Promise<JsonRpcResponse | null>((resolve) => {
          resolveOnce = resolve;
          responseTimer = setTimeout(() => {
            settle({
              jsonrpc: '2.0',
              id: clientId,
              error: { code: -32_000, message: 'MCP request timed out' },
            });
          }, 30_000);
          responseTimer.unref();
          transport.onmessage?.(message);
        });
      } finally {
        if (responseTimer !== undefined) clearTimeout(responseTimer);
        await server.close();
      }
    },
    close(): Promise<void> {
      closed = true;
      return Promise.resolve();
    },
  };
};

// No tool arguments, user data or account identifiers. The HTTP challenge is also
// carried in the tool error for hosts that understand Apps SDK metadata.
function registerConnectionCheck(
  server: McpServer,
  check: () => Promise<string | undefined>
): void {
  server.registerTool(
    'check_mcp_connection',
    {
      title: 'Check Transparenta.eu connection',
      description:
        'Verifies an optional Transparenta.eu account connection. Public searches need no sign-in.',
      inputSchema: z.object({}).strict(),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['profile'] }] },
    },
    async () => {
      try {
        const challenge = await check();
        if (challenge !== undefined)
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: 'Connect your Transparenta.eu account to verify sign-in.',
              },
            ],
            _meta: { 'mcp/www_authenticate': [challenge] },
          };
        return {
          content: [{ type: 'text' as const, text: 'Connected to Transparenta.eu.' }],
          structuredContent: { connected: true },
        };
      } catch {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: 'Connection check unavailable.' }],
        };
      }
    }
  );
}
