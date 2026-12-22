/**
 * The digit mask of legislation texts (`common/privacy/act-text.ts`) at the module's GraphQL and
 * MCP exits. Both sit after every cache and read, so nothing masked is ever stored. The REST exits
 * apply it in their own handlers (`rest/routes.ts`, `rest/analytics-routes.ts`).
 */
import { defaultFieldResolver, getNamedType, isObjectType, type GraphQLSchema } from 'graphql';

import { ACT_TEXT_KEPT_KEYS, maskActTextDeep } from '@/common/privacy/act-text.js';

import type { KernelMcpTool } from '@/modules/shared/index.js';

/** The module's own GraphQL types (`LegalAct`, `MoIssue`), wherever another module returns them. */
const ACT_TYPE = /^(?:Legal|Mo)[A-Z]/u;
/** The scalars that carry text; ids, dates, numbers and enums do not. */
const TEXT_SCALARS: ReadonlySet<string> = new Set(['String', 'JSON']);

const isPromise = (value: unknown): value is Promise<unknown> =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { then?: unknown }).then === 'function';

/**
 * Wraps every text field of the module's types once, in place. A field added later is covered
 * without a change here. Returns the coordinates it wrapped.
 */
export const maskActTextFields = (schema: GraphQLSchema): readonly string[] => {
  const wrapped: string[] = [];
  for (const type of Object.values(schema.getTypeMap())) {
    if (!isObjectType(type) || !ACT_TYPE.test(type.name)) continue;
    for (const field of Object.values(type.getFields())) {
      if (!TEXT_SCALARS.has(getNamedType(field.type).name) || ACT_TEXT_KEPT_KEYS.has(field.name))
        continue;
      const inner = field.resolve ?? defaultFieldResolver;
      field.resolve = (source, args, context, info): unknown => {
        const value: unknown = inner(source, args, context, info);
        return isPromise(value) ? value.then((v) => maskActTextDeep(v)) : maskActTextDeep(value);
      };
      wrapped.push(`${type.name}.${field.name}`);
    }
  }
  return wrapped;
};

/** The tool with its whole answer masked (items, links, summary, errors). */
export const withActTextMasked = (tool: KernelMcpTool): KernelMcpTool => ({
  ...tool,
  handler: async (args) => maskActTextDeep(await tool.handler(args)),
});
