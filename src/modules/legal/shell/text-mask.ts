/**
 * The digit mask of legislation texts (`common/privacy/act-text.ts`) at the module's GraphQL and
 * MCP exits. Both sit after every cache and read, so nothing masked is ever stored. The REST exits
 * apply it in their own handlers (`rest/routes.ts`, `rest/analytics-routes.ts`).
 */
import {
  defaultFieldResolver,
  getNamedType,
  GraphQLError,
  isObjectType,
  type GraphQLSchema,
} from 'graphql';

import {
  ACT_TEXT_KEPT_KEYS,
  inputHoldsMaskedNumber,
  maskActTextDeep,
} from '@/common/privacy/act-text.js';
import { invalidInput, mcpToolError, type KernelMcpTool } from '@/modules/shared/index.js';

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
        const mask = (v: unknown): unknown => maskActTextDeep(v, { key: field.name });
        return isPromise(value) ? value.then(mask) : mask(value);
      };
      wrapped.push(`${type.name}.${field.name}`);
    }
  }
  return wrapped;
};

/** Says nothing about whether the number exists in a text. */
const REFUSAL = 'The request holds a long number that legislation search does not accept.';

/** The module's root queries. */
const ACT_QUERY = /^(?:legal|mo)[A-Z]/u;

/** Refuses a root query of the module whose arguments hold a number the mask would hide. */
export const refuseMaskedNumbers = (schema: GraphQLSchema): void => {
  for (const field of Object.values(schema.getQueryType()?.getFields() ?? {})) {
    if (!ACT_QUERY.test(field.name) || field.args.length === 0) continue;
    const inner = field.resolve ?? defaultFieldResolver;
    field.resolve = (source, args: Record<string, unknown>, context, info): unknown => {
      if (inputHoldsMaskedNumber(args))
        throw new GraphQLError(REFUSAL, { extensions: { code: 'BAD_USER_INPUT' } });
      return inner(source, args, context, info);
    };
  }
};

/** The tool with such a number refused and its whole answer masked (items, links, errors). */
export const withActTextMasked = (tool: KernelMcpTool): KernelMcpTool => ({
  ...tool,
  handler: async (args) =>
    inputHoldsMaskedNumber(args)
      ? mcpToolError('error', invalidInput(REFUSAL))
      : maskActTextDeep(await tool.handler(args)),
});
