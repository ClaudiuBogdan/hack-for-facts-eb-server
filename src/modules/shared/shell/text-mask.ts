/**
 * The number mask of `common/privacy/act-text.ts` at the GraphQL and MCP exits of the modules that
 * serve source texts: the whole rule for legislation, the identity cards alone for the parliament.
 * Both sit after every cache and read, so nothing masked is ever stored. The REST exits apply it in
 * their own handlers.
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

import { mcpToolError } from './mcp/tool-error.js';
import { invalidInput } from '../core/errors.js';

import type { KernelMcpTool } from './mcp/types.js';

/** Which texts, and how much of the rule. */
export interface MaskedTexts {
  /** The module's own GraphQL types, wherever another module returns them. */
  readonly types: RegExp;
  /** The module's root queries. */
  readonly queries: RegExp;
  readonly cardsOnly: boolean;
}

export const ACT_TEXTS: MaskedTexts = {
  types: /^(?:Legal|Mo)[A-Z]/u,
  queries: /^(?:legal|mo)[A-Z]/u,
  cardsOnly: false,
};
export const PARLIAMENT_TEXTS: MaskedTexts = {
  types: /^Parliament[A-Z]/u,
  queries: /^parliament[A-Z]/u,
  cardsOnly: true,
};

/** The scalars that carry text; ids, dates, numbers and enums do not. */
const TEXT_SCALARS: ReadonlySet<string> = new Set(['String', 'JSON']);

export const isPromise = (value: unknown): value is Promise<unknown> =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { then?: unknown }).then === 'function';

/**
 * Wraps every text field of the module's types once, in place. A field added later is covered
 * without a change here. Returns the coordinates it wrapped.
 */
export const maskTextFields = (schema: GraphQLSchema, texts: MaskedTexts): readonly string[] => {
  const { types, cardsOnly } = texts;
  const wrapped: string[] = [];
  for (const type of Object.values(schema.getTypeMap())) {
    if (!isObjectType(type) || !types.test(type.name)) continue;
    for (const field of Object.values(type.getFields())) {
      if (!TEXT_SCALARS.has(getNamedType(field.type).name) || ACT_TEXT_KEPT_KEYS.has(field.name))
        continue;
      const inner = field.resolve ?? defaultFieldResolver;
      field.resolve = (source, args, context, info): unknown => {
        const value: unknown = inner(source, args, context, info);
        const mask = (v: unknown): unknown => maskActTextDeep(v, { key: field.name, cardsOnly });
        return isPromise(value) ? value.then(mask) : mask(value);
      };
      wrapped.push(`${type.name}.${field.name}`);
    }
  }
  return wrapped;
};

/** Says nothing about whether the number exists in a text. */
const REFUSAL = 'The request holds a number that this search does not accept.';

/** The module's root queries, and the fields of its types: a member's speeches take a search too. */
const searchableFields = (schema: GraphQLSchema, { types, queries }: MaskedTexts) => {
  const query = schema.getQueryType();
  return Object.values(schema.getTypeMap())
    .filter(isObjectType)
    .flatMap((type) =>
      Object.values(type.getFields()).filter(
        (field) =>
          field.args.length > 0 &&
          (type === query ? queries.test(field.name) : types.test(type.name))
      )
    );
};

/** Refuses a search of the module whose arguments hold a number the mask would hide. */
export const refuseMaskedNumbers = (schema: GraphQLSchema, texts: MaskedTexts): void => {
  for (const field of searchableFields(schema, texts)) {
    const inner = field.resolve ?? defaultFieldResolver;
    field.resolve = (source, args: Record<string, unknown>, context, info): unknown => {
      if (inputHoldsMaskedNumber(args, texts))
        throw new GraphQLError(REFUSAL, { extensions: { code: 'BAD_USER_INPUT' } });
      return inner(source, args, context, info);
    };
  }
};

/** The tool with such a number refused and its whole answer masked (items, links, errors). */
export const withTextMasked = (tool: KernelMcpTool, texts: MaskedTexts): KernelMcpTool => ({
  ...tool,
  handler: async (args) =>
    inputHoldsMaskedNumber(args, texts)
      ? mcpToolError('error', invalidInput(REFUSAL))
      : maskActTextDeep(await tool.handler(args), { cardsOnly: texts.cardsOnly }),
});
