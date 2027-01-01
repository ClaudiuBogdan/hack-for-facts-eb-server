/**
 * PNRR module — public API (plan §11). Assembles the repo, GraphQL slice, MCP
 * tools, and the cross-source contributor from a kernel Kysely instance. The app
 * registers the slice + tools and the contributor into the kernel registry.
 *
 * Importing this barrel pulls in `shell/db/schema.ts`, whose `declare module`
 * augments `ProdDatabase` with the `pnrr.*` tables (module-augmentation pattern).
 */

import './shell/db/schema.js';

import { setImmediate as nextTurn } from 'node:timers/promises';

import {
  appResource,
  type ContributorRegistry,
  type GraphqlSlice,
  type KernelMcpResource,
  type KernelMcpTool,
  type NaturalPersonFormRepo,
  type ProdDatabase,
  type SourceContributor,
} from '@/modules/shared/index.js';

import { maskedPnrrRepo } from './core/served-names.js';
import { makePnrrContributor } from './shell/contributor.js';
import { makePnrrResolvers } from './shell/graphql/resolvers.js';
import { pnrrTypeDefs } from './shell/graphql/typedefs.js';
import { makePnrrMcpTools } from './shell/mcp/tools.js';
import {
  pnrrProgressWidgetHtml,
  pnrrProgressWidgetUri,
} from './shell/mcp/widgets/pnrr-progress.gen.js';
import { makePnrrRepo } from './shell/repo/pnrr-repo.js';
import { makePnrrRestRoutes } from './shell/rest/routes.js';

import type { PnrrRepository } from './core/ports.js';
import type { PnrrExchangeRates } from './core/types.js';
import type { FastifyPluginAsync } from 'fastify';
import type { Kysely } from 'kysely';

export interface PnrrModuleDeps {
  readonly db: Kysely<ProdDatabase>;
  readonly registry: ContributorRegistry;
  /** The registry forms behind the name mask (`core/served-names`). */
  readonly naturalPersonForms: NaturalPersonFormRepo;
  /** The average exchange rates of a year, for the dashboard snapshot; absent: it has none. */
  readonly exchangeRates?: (year: number) => Promise<PnrrExchangeRates | null>;
  /** Client base URL for MCP deep links (defaults to the public site). */
  readonly clientBaseUrl?: string;
}

export interface PnrrModule {
  readonly repo: PnrrRepository;
  readonly graphqlSlice: GraphqlSlice;
  readonly graphqlResolvers: Record<string, unknown>;
  readonly mcpTools: readonly KernelMcpTool[];
  readonly mcpResources: readonly KernelMcpResource[];
  readonly restPlugin: FastifyPluginAsync;
  readonly contributor: SourceContributor;
}

export const makePnrrModule = (deps: PnrrModuleDeps): PnrrModule => {
  // The one repository every surface of the module reads through, with party names as served.
  const repo = maskedPnrrRepo(
    makePnrrRepo(deps.db, deps.exchangeRates),
    deps.naturalPersonForms,
    () => nextTurn()
  );
  const contributor = makePnrrContributor(repo);
  const clientBaseUrl = deps.clientBaseUrl ?? 'https://transparenta.eu';

  return {
    repo,
    graphqlSlice: { source: 'pnrr', typeDefs: pnrrTypeDefs },
    graphqlResolvers: makePnrrResolvers({ repo, registry: deps.registry }),
    mcpTools: makePnrrMcpTools({ repo, clientBaseUrl }),
    mcpResources: [
      appResource(clientBaseUrl, {
        name: 'pnrr-progress-widget',
        title: 'Progres raportat — Transparenta.eu',
        description:
          'Shows dated observations for one PNRR project and any supported endpoint changes.',
        uri: pnrrProgressWidgetUri,
        text: pnrrProgressWidgetHtml,
      }),
    ],
    restPlugin: makePnrrRestRoutes({ repo }),
    contributor,
  };
};

export type { PnrrRepository } from './core/ports.js';
export * from './core/types.js';
export { PNRR_FILTER_SPECS } from './core/filters.js';
export { makePnrrContributor, toProfileSlice } from './shell/contributor.js';
export { makePnrrRepo } from './shell/repo/pnrr-repo.js';
