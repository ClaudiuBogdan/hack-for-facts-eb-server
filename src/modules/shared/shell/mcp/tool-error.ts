import { GRAPHQL_ERROR_CODE, type ApiError } from '../../core/errors.js';

import type { McpToolOutput } from './types.js';

/** Keep typed failures for the transport's public error mapping. Never copy a cause. */
export const mcpToolError = (kind: string, error: ApiError): McpToolOutput => ({
  ok: false,
  kind,
  errorType: error.type,
  errorCode: GRAPHQL_ERROR_CODE[error.type],
  error: error.message,
  ...(error.type === 'ServiceUnavailable' &&
    error.retryAfterSeconds !== undefined && { retryAfterSeconds: error.retryAfterSeconds }),
});
