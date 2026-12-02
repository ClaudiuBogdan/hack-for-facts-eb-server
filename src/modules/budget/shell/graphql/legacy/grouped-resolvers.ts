import { GraphQLError, type GraphQLResolveInfo } from 'graphql';

import { noteBudgetAmount } from '@/common/privacy/budget-amounts.js';
import { numberHoldsCnp } from '@/common/privacy/cnp.js';
import {
  GRAPHQL_ERROR_CODE,
  responsePathOf,
  type ApiError,
  type NaturalPersonFormRepo,
} from '@/modules/shared/index.js';

import {
  groupedEntityAnalytics,
  groupedClassificationAnalytics,
  type GroupedAnalyticsDeps,
} from '../../../core/legacy-analytics/grouped-usecase.js';
import { maskedEntityNames } from '../../../core/legacy-analytics/served-entity-names.js';

import type { GroupedInput } from '../../../core/legacy-analytics/grouped-types.js';
import type { Result } from 'neverthrow';

// Same envelope as the legacy resolvers (doc 13 §7 delta 13): code / type / field.
const unwrap = <T>(result: Result<T, ApiError>): T => {
  if (result.isErr()) {
    const error = result.error;
    throw new GraphQLError(error.message, {
      extensions: {
        code: GRAPHQL_ERROR_CODE[error.type],
        type: error.type,
        ...(error.type === 'InvalidInput' && error.field !== undefined && { field: error.field }),
      },
    });
  }
  return result.value;
};

/** Decimal-to-Float conversion is confined to this compatibility wire boundary. */
export const makeBudgetGroupedResolvers = (
  deps: GroupedAnalyticsDeps & {
    /** The registry forms behind the name mask: an entity may be named by the directory. */
    readonly naturalPersonForms: NaturalPersonFormRepo;
    readonly entityAnalytics?: (input: GroupedInput) => ReturnType<typeof groupedEntityAnalytics>;
    readonly classificationAnalytics?: (
      input: GroupedInput
    ) => ReturnType<typeof groupedClassificationAnalytics>;
  }
): Record<string, unknown> => ({
  AggregatedLineItem: {
    amount: (
      row: { amount: number },
      _args: unknown,
      context: { reply?: object } | undefined,
      info: GraphQLResolveInfo
    ) => {
      // Only a server-computed numeric classification aggregate can vouch for its own response slot.
      if (
        context?.reply !== undefined &&
        Number.isFinite(row.amount) &&
        numberHoldsCnp(row.amount)
      ) {
        noteBudgetAmount(context.reply, responsePathOf(info.path), row.amount);
      }
      return row.amount;
    },
  },
  Query: {
    entityAnalytics: async (_: unknown, args: GroupedInput) => {
      // Both reads of the page (the native adapter, or the repository) end here: the one
      // place its entity names are served from, so the one place they are masked.
      const page = unwrap(
        await maskedEntityNames(
          deps.naturalPersonForms,
          await (deps.entityAnalytics?.(args) ?? groupedEntityAnalytics(deps, args))
        )
      );
      return {
        ...page,
        nodes: page.nodes.map((row) => ({
          ...row,
          amount: row.amount.toNumber(),
          total_amount: row.total_amount.toNumber(),
          per_capita_amount: row.per_capita_amount?.toNumber() ?? null,
        })),
      };
    },
    aggregatedLineItems: async (_: unknown, args: GroupedInput) => {
      const page = unwrap(
        await (deps.classificationAnalytics?.(args) ?? groupedClassificationAnalytics(deps, args))
      );
      return {
        ...page,
        nodes: page.nodes.map((row) => ({
          ...row,
          amount: row.amount.toNumber(),
          economic_code: row.economic_code ?? '00.00.00',
          economic_name: row.economic_name ?? 'Unknown economic classification',
        })),
      };
    },
  },
});
