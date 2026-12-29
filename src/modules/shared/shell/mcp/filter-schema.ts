import { z } from 'zod';

import { toTypeBox } from '../../core/filters/surfaces.js';

import type { CollectionFilterSpec } from '../../core/filters/types.js';

/** Publish and validate the same collection filter fields, operators and values as REST. */
export const mcpFilterSchema = (spec: CollectionFilterSpec) =>
  // TypeBox accepts any draft URI in its type. Our generator emits only the object,
  // enum, array and scalar keywords understood by the MCP client's JSON Schema.
  z.fromJSONSchema(toTypeBox(spec) as z.core.JSONSchema.JSONSchema);

/** Opt-in after shape validation. A field without an operator would silently drop a restriction.
 * The outer filter and exclude group may be empty. An explicit in: [] still means no matches. */
export const hasEmptyMcpCondition = (filter: object): boolean =>
  Object.entries(filter).some(([field, value]: [string, unknown]) => {
    if (typeof value !== 'object' || value === null) return false;
    return field === 'exclude' ? hasEmptyMcpCondition(value) : Object.keys(value).length === 0;
  });
