import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { fromThrowable } from 'neverthrow';

import { CNP_PLACEHOLDER, maskCnpJson, type CnpMaskResult } from './cnp.js';

interface BudgetAmount {
  readonly path: readonly (string | number)[];
  readonly value: number;
}

// A reply owns its evidence, including aliases and list indexes from the executing GraphQL field.
const byReply = new WeakMap<object, BudgetAmount[]>();

export function noteBudgetAmount(reply: object, path: BudgetAmount['path'], value: number): void {
  const amounts = byReply.get(reply);
  if (amounts === undefined) byReply.set(reply, [{ path, value }]);
  else amounts.push({ path, value });
}

const parse = fromThrowable(JSON.parse as (text: string) => unknown);
const Envelope = Type.Object({ data: Type.Object({}) }, { additionalProperties: true });

function rowAt(data: object, path: BudgetAmount['path']): Record<string, unknown> | undefined {
  let row: unknown = data;
  for (const key of path.slice(0, -1)) {
    if (row === null || typeof row !== 'object' || !Object.hasOwn(row, key)) return undefined;
    row = (row as Record<string, unknown>)[key];
  }
  return row !== null && typeof row === 'object' ? (row as Record<string, unknown>) : undefined;
}

/** Preserve a trusted Float only when that same response slot still holds the exact number.
 * The ordinary mask runs first on the entire body, including text, other numbers and errors. */
export function maskBudgetGraphqlResponse(body: string, reply: object): CnpMaskResult {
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
  for (const { path, value } of amounts) {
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
      target[field] === CNP_PLACEHOLDER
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
