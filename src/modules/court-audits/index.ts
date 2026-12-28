/**
 * The audit reports of Curtea de Conturi (docs/server-redesign/17-court-audits.md), over one scraper view.
 * "Court of Accounts" is never CCR: that is the Constitutional Court.
 */
import './shell/db/schema.js';

import { courtAuditTypeDefs, makeCourtAuditResolvers } from './shell/graphql/schema.js';
import { makeCourtAuditRepo } from './shell/repo/court-audit-repo.js';

import type { GraphqlSlice, ProdDatabase } from '@/modules/shared/index.js';
import type { Kysely } from 'kysely';

export const makeCourtAuditsModule = (deps: { db: Kysely<ProdDatabase> }) => ({
  graphqlSlice: {
    source: 'court-audits',
    typeDefs: courtAuditTypeDefs,
  } satisfies GraphqlSlice,
  graphqlResolvers: makeCourtAuditResolvers(makeCourtAuditRepo(deps.db)),
});
