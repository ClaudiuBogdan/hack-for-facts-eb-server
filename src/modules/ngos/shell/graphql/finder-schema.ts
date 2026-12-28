import { isAuthenticated, type AuthContext } from '@/modules/auth/index.js';

import { mayUseNgoFinder, type PermissionCheck } from '../../core/finder-access.js';

import type { FastifyReply } from 'fastify';

export const ngoFinderTypeDefs = `
  extend type Query {
    "Whether the signed-in user may use the NGO finder. False for everybody else."
    ngoFinderAccess: Boolean!
  }
`;

/** What the resolvers read of the request; `auth` is absent where no sign-in is configured. */
export interface FinderContext {
  readonly auth?: AuthContext;
  readonly reply?: FastifyReply;
}

export const makeNgoFinderResolvers = (permissions: PermissionCheck | undefined) => {
  /** Every answer of the finder is private, the refusals too. */
  const allowed = (context: FinderContext): Promise<boolean> => {
    context.reply?.header('cache-control', 'private, no-store');
    const { auth } = context;
    const userId = auth !== undefined && isAuthenticated(auth) ? auth.userId : null;
    return mayUseNgoFinder(permissions, userId);
  };
  return {
    Query: {
      ngoFinderAccess: (_root: unknown, _args: unknown, context: FinderContext) => allowed(context),
    },
  };
};
