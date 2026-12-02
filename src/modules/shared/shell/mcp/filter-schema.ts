import { z } from 'zod';

import { toTypeBox } from '../../core/filters/surfaces.js';

import type { CollectionFilterSpec } from '../../core/filters/types.js';

/** Publish and validate the same collection filter fields, operators and values as REST. */
export const mcpFilterSchema = (spec: CollectionFilterSpec) =>
  // TypeBox accepts any draft URI in its type. Our generator emits only the object,
  // enum, array and scalar keywords understood by the MCP client's JSON Schema.
  z.fromJSONSchema(toTypeBox(spec) as z.core.JSONSchema.JSONSchema);
