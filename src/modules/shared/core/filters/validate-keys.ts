import { err, ok, type Result } from 'neverthrow';

import { invalidInput, type ApiError } from '../errors.js';

import type { CollectionFilterSpec } from './types.js';

/** A day as `YYYY-MM-DD` that the calendar has. */
export const isCalendarDate = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value) || value.startsWith('0000-'))
    return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
};

const booleanValue = (v: unknown) => typeof v === 'boolean' || v === 'true' || v === 'false';
const scalar = (value: unknown) => typeof value === 'string' || typeof value === 'number';
const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Open filter objects need the same field and operator names as the declared
 * collection. Value coercion and domain checks stay with the existing readers.
 * Opt in before any normalization that removes virtual fields.
 */
export const validateFilterKeys = (
  spec: CollectionFilterSpec,
  input: unknown
): Result<void, ApiError> => {
  const check = (fields: unknown, excluding: boolean): Result<void, ApiError> => {
    if (!record(fields)) return err(invalidInput('Expected a filter object', 'filter'));
    for (const [name, value] of Object.entries(fields)) {
      if (name === 'exclude' && !excluding) {
        const result = check(value, true);
        if (result.isErr()) return result;
        continue;
      }
      const field = spec.fields.find((f) => f.name === name);
      if (field === undefined || (excluding && field.exclude !== true)) {
        const available = spec.fields
          .filter((f) => !excluding || f.exclude === true)
          .map((f) => f.name);
        return err(
          invalidInput(
            available.length === 0
              ? 'This filter has no exclusions'
              : `Supported filters: ${available.join(', ')}`,
            'filter'
          )
        );
      }
      const keys: readonly string[] = field.composite?.map((m) => m.name) ?? field.ops;
      if (!record(value) || Object.keys(value).some((key) => !keys.includes(key)))
        return err(invalidInput(`${name} expects a filter object with: ${keys.join(', ')}`, name));
      if (field.composite !== undefined) continue;
      const eq = value['eq'];
      if (eq !== undefined && !(field.type === 'bool' ? booleanValue(eq) : scalar(eq)))
        return err(invalidInput(`${name}.eq expects one value`, name));
      if (value['isNull'] !== undefined && !booleanValue(value['isNull']))
        return err(invalidInput(`${name}.isNull expects a boolean`, name));
      const list = value['in'];
      if (list !== undefined && (!Array.isArray(list) || !list.every(scalar)))
        return err(invalidInput(`${name}.in expects an array of values`, name));
      if (value['prefix'] !== undefined && typeof value['prefix'] !== 'string')
        return err(invalidInput(`${name}.prefix expects text`, name));
      const range = value['between'];
      if (range === undefined) continue;
      if (!record(range) || Object.keys(range).some((k) => k !== 'from' && k !== 'to'))
        return err(invalidInput(`${name}.between accepts from and to`, name));
      const { from, to } = range;
      if (field.type !== 'date') {
        if ((from !== undefined && !scalar(from)) || (to !== undefined && !scalar(to)))
          return err(invalidInput(`${name}.between expects scalar bounds`, name));
        continue;
      }
      if (
        (from !== undefined && !isCalendarDate(from)) ||
        (to !== undefined && !isCalendarDate(to))
      )
        return err(invalidInput('Use a calendar date (YYYY-MM-DD) for each supplied bound', name));
      if (from !== undefined && to !== undefined && from > to)
        return err(invalidInput('from must not be later than to', name));
    }
    return ok(undefined);
  };
  return check(input, false);
};
