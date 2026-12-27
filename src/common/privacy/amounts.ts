import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { fromThrowable } from 'neverthrow';

import { maskCnpJson, type CnpMaskResult } from './cnp.js';

interface Amount {
  readonly path: readonly (string | number)[];
  readonly value: unknown;
  /** The value as the mask writes it. */
  readonly masked: string;
}

/** A decimal written as text, with nothing around it. */
const DECIMAL = /^-?[0-9]+(?:\.[0-9]+)?$/u;

// A reply owns its evidence, including aliases and list indexes from the executing GraphQL field.
const byReply = new WeakMap<object, Amount[]>();

/** Notes the number that a computed field answers with. Only a number the mask would change is kept. */
export function noteAmount(reply: object, path: Amount['path'], value: unknown): void {
  if (typeof value !== 'number' && !(typeof value === 'string' && DECIMAL.test(value))) return;
  const { text, count } = maskCnpJson(JSON.stringify(value));
  if (count !== 1) return;
  const amount = { path, value, masked: text.slice(1, -1) };
  const amounts = byReply.get(reply);
  if (amounts === undefined) byReply.set(reply, [amount]);
  else amounts.push(amount);
}

const parse = fromThrowable(JSON.parse as (text: string) => unknown);
const Envelope = Type.Object({ data: Type.Object({}) }, { additionalProperties: true });

function rowAt(data: object, path: Amount['path']): Record<string, unknown> | undefined {
  let row: unknown = data;
  for (const key of path.slice(0, -1)) {
    if (row === null || typeof row !== 'object' || !Object.hasOwn(row, key)) return undefined;
    row = (row as Record<string, unknown>)[key];
  }
  return row !== null && typeof row === 'object' ? (row as Record<string, unknown>) : undefined;
}

/** Preserve a noted number only when that same response slot still holds the exact value.
 * The ordinary mask runs first on the entire body, including text, other numbers and errors. */
export function maskGraphqlResponse(body: string, reply: object): CnpMaskResult {
  const masked = maskCnpJson(body);
  const amounts = byReply.get(reply);
  if (amounts === undefined) return masked;
  byReply.delete(reply);
  if (masked.count === 0) return masked;

  const original = parse(body);
  const result = parse(masked.text);
  if (
    original.isErr() ||
    result.isErr() ||
    !Value.Check(Envelope, original.value) ||
    !Value.Check(Envelope, result.value)
  )
    return masked;
  // Re-encoding must preserve every other byte, including escapes, key order and number spelling.
  // This also rejects duplicate keys, including keys made identical by masking.
  if (JSON.stringify(result.value) !== masked.text) return masked;

  let restored = 0;
  for (const { path, value, masked: hidden } of amounts) {
    const field = path.at(-1);
    if (typeof field !== 'string') continue;
    const source = rowAt(original.value.data, path);
    const target = rowAt(result.value.data, path);
    if (
      source !== undefined &&
      target !== undefined &&
      Object.hasOwn(source, field) &&
      Object.hasOwn(target, field) &&
      source[field] === value &&
      target[field] === hidden
    ) {
      target[field] = value;
      restored++;
    }
  }
  if (restored === masked.count) return { text: body, count: 0 };
  return restored === 0
    ? masked
    : { text: JSON.stringify(result.value), count: masked.count - restored };
}
