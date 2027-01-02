/**
 * The bounded read behind every transport: request check, concurrency gate, response-size budget
 * and one mapping of failures to `ApiError`. No driver text reaches a caller.
 */
import { err, ok, type Result } from 'neverthrow';

import {
  busyRetryLater,
  databaseError,
  invalidInput,
  makeConcurrencyGate,
  notFound,
  serviceUnavailable,
  timeoutError,
  type ApiError,
  type Logger,
} from '@/modules/shared/index.js';

import { EurostatError, type EurostatRepository } from './repository.js';
import { decodeRequest } from './requests.js';

import type { CatalogueOnlyCode, Input, Operation, Responses } from '../core/types.js';

/** At most 4 of the shared pool's connections, however many fields one GraphQL request repeats. */
const GATE = { maxConcurrent: 4, maxQueued: 16, queueWaitMs: 2000 } as const;
const RETRY_SECONDS = 2;
const FAILED = 'The Eurostat read failed.';

export const HTTP_MAX_BYTES = 4 * 1024 * 1024;
/** A tool answer is read by a model. */
export const MCP_MAX_BYTES = 256 * 1024;

export interface EurostatAnswer {
  readonly input: Input;
  readonly value: Responses[Operation];
  /** `value` as JSON, already measured against the budget. */
  readonly text: string;
}

/** A kernel error; `code`, when set, is the more exact name REST and GraphQL give the caller. */
export type EurostatFailure = ApiError & { readonly code?: CatalogueOnlyCode };

export interface EurostatReader {
  read(
    operation: Operation,
    raw: Readonly<Record<string, unknown>>,
    maxBytes: number
  ): Promise<Result<EurostatAnswer, EurostatFailure>>;
}

const sqlState = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;

const toFailure = (error: unknown): EurostatFailure => {
  if (error instanceof EurostatError) {
    if (error.status === 404)
      return { ...notFound(error.message), ...(error.code !== null && { code: error.code }) };
    if (error.status >= 400 && error.status < 500) return invalidInput(error.message);
    if (error.status === 503) return serviceUnavailable(error.message);
    return databaseError(FAILED, error);
  }
  switch (sqlState(error)) {
    case '57014': // query_canceled: the statement timeout
      return timeoutError('The Eurostat read took too long; narrow the request.');
    case '3F000': // invalid_schema_name
    case '42P01': // undefined_table
      return serviceUnavailable('Eurostat data is not loaded on this server.');
    default:
      return databaseError(FAILED, error);
  }
};

export const makeEurostatReader = (deps: {
  readonly repository: EurostatRepository;
  readonly logger?: Pick<Logger, 'error'>;
}): EurostatReader => {
  const gate = makeConcurrencyGate(GATE);
  return {
    async read(operation, raw, maxBytes) {
      const decoded = decodeRequest(operation, raw);
      if (decoded.isErr()) return err(decoded.error);
      const ticket = await gate.acquire();
      if (ticket.isErr())
        return err(busyRetryLater('Eurostat reads are busy; retry shortly.', RETRY_SECONDS));
      try {
        // The place stands for a connection: a wait for the loader's answer must not hold up reads.
        const value = await deps.repository.run(operation, decoded.value, () => {
          ticket.value.release();
        });
        const text = JSON.stringify(value);
        if (Buffer.byteLength(text) > maxBytes)
          return err(
            invalidInput('The answer is too large; lower the limit or add filters.', 'limit')
          );
        return ok({ input: decoded.value, value, text });
      } catch (error) {
        const mapped = toFailure(error);
        if (!(error instanceof EurostatError) || mapped.type === 'Database')
          deps.logger?.error({ err: error, operation }, '[eurostat] read failed');
        return err(mapped);
      } finally {
        ticket.value.release();
      }
    },
  };
};
