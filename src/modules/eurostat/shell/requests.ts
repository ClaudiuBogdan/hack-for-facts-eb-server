/**
 * The one request contract of the Eurostat reads. REST, GraphQL and MCP each hand their raw
 * arguments to `decodeRequest`, so the same request is accepted or refused on all three.
 */
import { Type, type TObject } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { err, ok, type Result } from 'neverthrow';

import { invalidInput, type ApiError } from '@/modules/shared/index.js';

import { rangeOf } from '../core/periods.js';

import type { Input, Operation } from '../core/types.js';

export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;
export const MAX_FILTERS = 20;
/** PostgreSQL `int4`: a series ordinal and an offset both fit. */
const MAX_AFTER = 2_147_483_647;
/** The longest `filters` text a query string may carry. */
const MAX_FILTERS_TEXT = 4096;

/** No control characters: PostgreSQL text and jsonb refuse NUL. */
const PLAIN = '^[^\\u0000-\\u001F\\u007F]+$';

const Publication = Type.String({ pattern: '^[0-9a-f]{64}$' });
const Snapshot = Type.String({ pattern: '^[0-9a-f]{64}$' });
const Code = Type.String({ pattern: '^[A-Z0-9_$-]{1,64}$' });
const Axis = Type.String({ pattern: '^[a-z][a-z0-9_]{0,63}$' });
const Member = Type.String({ minLength: 1, maxLength: 128, pattern: PLAIN });
const Period = Type.String({ pattern: '^(?:LTAA|[0-9]{4}[0-9A-Z_-]{0,12})$' });
/** An end of a range. `rangeOf` checks that it has dates. */
const Bound = Type.String({ pattern: '^[0-9]{4}[0-9A-Z-]{0,6}$' });
const Text = Type.String({ minLength: 1, maxLength: 200, pattern: PLAIN });
const filters = (minProperties: number) =>
  Type.Record(Axis, Member, {
    minProperties,
    maxProperties: MAX_FILTERS,
    additionalProperties: false,
  });

const pin = { publication: Type.Optional(Publication) };
/** One dataset, and the exact cached version of it when the caller has one. */
const dataset = { ...pin, snapshot: Type.Optional(Snapshot), code: Code };
const page = {
  limit: Type.Integer({ minimum: 1, maximum: MAX_LIMIT }),
  after: Type.Integer({ minimum: 0, maximum: MAX_AFTER }),
};
const strict = { additionalProperties: false };

const REQUESTS: Readonly<Record<Operation, TObject>> = {
  search: Type.Object(
    {
      ...pin,
      searchVersion: Type.Optional(Type.Union([Type.Literal('original'), Publication])),
      q: Type.Optional(Text),
      ...page,
    },
    strict
  ),
  describe: Type.Object({ ...dataset }, strict),
  members: Type.Object(
    { ...dataset, axis: Axis, filters: Type.Optional(filters(0)), ...page },
    strict
  ),
  series: Type.Object(
    {
      ...dataset,
      filters: Type.Optional(filters(0)),
      period: Type.Optional(Period),
      fromPeriod: Type.Optional(Bound),
      toPeriod: Type.Optional(Bound),
      ...page,
    },
    strict
  ),
  compare: Type.Object(
    { ...dataset, filters: filters(1), peer: Member, period: Type.Optional(Period) },
    strict
  ),
  explorer: Type.Object({ ...pin }, strict),
};

export const OPERATIONS = Object.keys(REQUESTS) as readonly Operation[];

/**
 * A route's query keys, for Fastify and the paging registry. Values stay unconstrained: Fastify
 * would otherwise coerce or drop them before `decodeRequest` can refuse them.
 */
export const querystringOf = (operation: Operation) => ({
  type: 'object',
  properties: Object.fromEntries(
    Object.keys(REQUESTS[operation].properties).map((key) => [key, {}])
  ),
});

/** Checks raw arguments. Null and an empty search text mean absent; nothing else is guessed. */
export const decodeRequest = (
  operation: Operation,
  raw: Readonly<Record<string, unknown>>
): Result<Input, ApiError> => {
  const { properties } = REQUESTS[operation];
  const input: Record<string, unknown> = Object.hasOwn(properties, 'limit')
    ? { limit: DEFAULT_LIMIT, after: 0 }
    : {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null || (key === 'q' && value === '')) continue;
    input[key] = key === 'code' && typeof value === 'string' ? value.toUpperCase() : value;
  }

  const fault = Value.Errors(REQUESTS[operation], input).First();
  if (fault !== undefined) {
    // An unknown name is the caller's text: refused, never echoed.
    const field = fault.path.split('/')[1] ?? '';
    return Object.hasOwn(properties, field)
      ? err(invalidInput(`Missing or invalid ${field}.`, field))
      : err(invalidInput('Unsupported argument.'));
  }
  // The current release can change between two pages; one list must come from one release.
  if (
    typeof input['after'] === 'number' &&
    input['after'] > 0 &&
    input['publication'] === undefined
  )
    return err(
      invalidInput('A later page needs the publication returned with the first one.', 'publication')
    );
  const request = input as Input;
  const range = rangeOf(request.fromPeriod, request.toPeriod);
  if (range.isErr()) return err(invalidInput(range.error.message, range.error.field));
  if (range.value !== null && request.period !== undefined)
    return err(invalidInput('Pass either period, or fromPeriod and toPeriod.', 'period'));
  return ok(request);
};

const INTEGER = /^(?:0|[1-9][0-9]{0,9})$/u;

const parseJson = (text: string): unknown => {
  try {
    // eslint-disable-next-line no-restricted-syntax -- bounded text; decodeRequest checks the value
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Reads a parsed query string into raw arguments: integers, and `filters` as a JSON object. */
export const decodeQuery = (query: unknown): Result<Record<string, unknown>, ApiError> => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries((query ?? {}) as Record<string, unknown>)) {
    if (typeof value !== 'string')
      return err(invalidInput('Each query parameter may appear only once.'));
    if (key === 'limit' || key === 'after') {
      if (!INTEGER.test(value)) return err(invalidInput(`${key} must be an integer.`, key));
      out[key] = Number(value);
    } else if (key === 'filters') {
      const parsed = value.length <= MAX_FILTERS_TEXT ? parseJson(value) : undefined;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
        return err(invalidInput('filters must be a JSON object of axis to member.', key));
      out[key] = parsed;
    } else out[key] = value;
  }
  return ok(out);
};
