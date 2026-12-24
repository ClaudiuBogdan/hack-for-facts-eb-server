// eslint-disable-next-line import-x/no-unresolved -- SDK wildcard subpath exports
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';

import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';

const errorReply = (reply: FastifyReply, status: number, code: number, message: string) =>
  reply.code(status).send({ jsonrpc: '2.0', id: null, error: { code, message } });

/** Shared by the standalone and embedded mounts, after the owning app's CORS hook. */
export const mcpHttpOptions = {
  // The list elements of a message are limited too (`http-dispatch.ts`).
  bodyLimit: 128 * 1024,
  onRequest: async (request: FastifyRequest, reply: FastifyReply) => {
    const origin = request.headers.origin;
    // Omitting the CORS response header prevents a browser from reading a response.
    // MCP additionally requires rejecting an invalid Origin before handling the request.
    if (
      origin !== undefined &&
      (URL.parse(origin)?.origin !== origin ||
        reply.getHeader('access-control-allow-origin') !== origin)
    ) {
      return errorReply(reply, 403, -32_000, 'Origin is not allowed');
    }

    const version = request.headers['mcp-protocol-version'];
    if (
      version !== undefined &&
      (typeof version !== 'string' || !SUPPORTED_PROTOCOL_VERSIONS.includes(version))
    ) {
      return errorReply(reply, 400, -32_000, 'Unsupported MCP protocol version');
    }
  },
  onSend: (_request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    void reply.header('cache-control', 'no-store');
    return Promise.resolve(payload);
  },
  errorHandler: (error: FastifyError, request: FastifyRequest, reply: FastifyReply) => {
    switch (error.code) {
      case 'FST_ERR_CTP_EMPTY_JSON_BODY':
      case 'FST_ERR_CTP_INVALID_JSON_BODY':
        return errorReply(reply, 400, -32_700, 'Parse error');
      case 'FST_ERR_CTP_INVALID_MEDIA_TYPE':
        return errorReply(reply, 415, -32_600, 'Unsupported media type');
      case 'FST_ERR_CTP_BODY_TOO_LARGE':
        return errorReply(reply, 413, -32_600, 'Request body too large');
    }
    if (error.statusCode !== undefined && error.statusCode < 500) throw error;
    request.log.error('MCP request failed');
    return errorReply(reply, 500, -32_603, 'Internal server error');
  },
};
