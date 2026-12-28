import { z, type ZodObject } from 'zod';

import type { KernelMcpTool } from './types.js';

/** One input-schema constructor shared by external MCP and the in-process agent. */
export const kernelToolInputSchema = (
  tool: Pick<KernelMcpTool, 'inputShape' | 'strictInput'>
): ZodObject<KernelMcpTool['inputShape']> => {
  const schema = z.object(tool.inputShape);
  return tool.strictInput === true ? schema.strict() : schema;
};

/** A flat tool schema admits the union of all shapes. Never discard an explicit
 * field belonging to a different shape. Return only declared names, never values. */
export const mcpShapeIssue = (
  args: Readonly<Record<string, unknown>>,
  shape: string,
  fields: Readonly<Record<string, readonly string[]>>
): { field: string; message: string } | null => {
  const options = Object.entries(fields);
  const selected = options.find(([key]) => key === shape);
  if (selected === undefined) return null; // the tool handles invalid shape names
  const issues: string[] = [];
  let first: string | undefined;
  for (const field of Object.keys(args)) {
    if (args[field] === undefined || selected[1].includes(field)) continue;
    const valid = options.filter(([, names]) => names.includes(field)).map(([key]) => key);
    if (valid.length === 0) continue; // shared fields and unknown-key validation belong to the schema
    first ??= field;
    issues.push(`${field} applies to ${valid.join(' or ')}`);
  }
  return first === undefined
    ? null
    : { field: first, message: `Incompatible with shape '${shape}'. ${issues.join('. ')}.` };
};
