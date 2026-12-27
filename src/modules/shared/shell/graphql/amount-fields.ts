/**
 * Amounts that the server computes are numbers. Such a field notes the value it answers with, so
 * that the response keeps it exactly (`common/privacy/amounts.ts`): every value of a listed sum,
 * and the decimals of any Float. The amount of one record is not computed here and is not noted.
 */
import {
  defaultFieldResolver,
  getNullableType,
  isObjectType,
  isScalarType,
  type GraphQLSchema,
} from 'graphql';

import { noteAmount } from '@/common/privacy/amounts.js';
import { numberHoldsCnp } from '@/common/privacy/cnp.js';

import { responsePathOf } from './resolvers.js';
import { isPromise } from '../text-mask.js';

/** Sums over many records. Add one only for a real case. */
const SUMS: ReadonlySet<string> = new Set([
  'AggregatedLineItem.amount',
  'CompanyAnalysisMetricAggregate.sum',
]);

/** Whether the match is in the decimals alone. */
const onlyInDecimals = (value: unknown): boolean =>
  typeof value === 'number' && numberHoldsCnp(value) && !numberHoldsCnp(Math.trunc(value));

/** Wraps every such field of the final schema once, in place. */
export const noteAmounts = (schema: GraphQLSchema): void => {
  for (const type of Object.values(schema.getTypeMap())) {
    if (!isObjectType(type)) continue;
    for (const field of Object.values(type.getFields())) {
      const scalar = getNullableType(field.type);
      const isSum = SUMS.has(`${type.name}.${field.name}`);
      if (!isSum && !(isScalarType(scalar) && scalar.name === 'Float')) continue;
      const inner = field.resolve ?? defaultFieldResolver;
      field.resolve = (source, args, context: { reply?: object } | undefined, info): unknown => {
        const value: unknown = inner(source, args, context, info);
        const reply = context?.reply;
        if (reply === undefined) return value;
        const note = (amount: unknown): unknown => {
          if (isSum || onlyInDecimals(amount)) noteAmount(reply, responsePathOf(info.path), amount);
          return amount;
        };
        return isPromise(value) ? value.then(note) : note(value);
      };
    }
  }
};
