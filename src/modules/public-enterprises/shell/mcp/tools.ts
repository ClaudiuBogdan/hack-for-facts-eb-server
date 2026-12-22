import { Value } from '@sinclair/typebox/value';
import { z } from 'zod';

import {
  GRAPHQL_ERROR_CODE,
  mcpFilterSchema,
  toTypeBox,
  type ApiError,
  type FilterInput,
  type KernelMcpTool,
  type McpToolOutput,
} from '@/modules/shared/index.js';

import {
  publicEnterpriseIndicatorFilterSpec,
  publicEnterpriseListFilterSpec,
} from '../../core/filters.js';
import {
  getPublicEnterpriseProfile,
  listPublicEnterpriseIndicators,
  searchPublicEnterprises,
  type PublicEnterpriseDeps,
} from '../../core/usecases.js';

const failure = (kind: string, error: ApiError): McpToolOutput => ({
  ok: false,
  kind,
  error: error.message,
  errorType: error.type,
  errorCode: GRAPHQL_ERROR_CODE[error.type],
});
const listFilterSchema = toTypeBox(publicEnterpriseListFilterSpec);
const indicatorFilterSchema = toTypeBox(publicEnterpriseIndicatorFilterSpec);

/**
 * Source names and statuses are as reported; organization is null when the identity is withheld.
 */
export const makePublicEnterpriseMcpTools = (
  deps: PublicEnterpriseDeps
): readonly KernelMcpTool[] => [
  {
    name: 'search_public_enterprises',
    title: 'Public enterprise search',
    description:
      'Finds Romanian public enterprises (companii de stat) by name or CUI in AMEPIP and S1001. Membership and controlling authority filters apply. Results default to current entries. Historical entries are optional.',
    inputShape: {
      q: z.string().min(1).max(100).optional(),
      filter: mcpFilterSchema(publicEnterpriseListFilterSpec).optional(),
      page: z.number().int().min(1).optional(),
      pageSize: z.number().int().min(1).max(100).optional(),
    },
    async handler(args) {
      const kind = 'public_enterprises';
      const filter = args['filter'] ?? {};
      if (!Value.Check(listFilterSchema, filter))
        return failure(kind, {
          type: 'InvalidInput',
          message: 'Invalid public-enterprise filter.',
        });
      const q = typeof args['q'] === 'string' ? args['q'] : undefined;
      const page = typeof args['page'] === 'number' ? args['page'] : 1;
      const pageSize = typeof args['pageSize'] === 'number' ? args['pageSize'] : 20;
      const result = await searchPublicEnterprises(deps, {
        filter: filter as FilterInput,
        page,
        pageSize,
        ...(q === undefined ? {} : { q }),
      });
      if (result.isErr()) return failure(kind, result.error);
      const { items, total } = result.value;
      return {
        ok: true,
        kind,
        query: { q: q ?? null, filter, page, pageSize },
        items,
        meta: { page, pageSize, total },
        summary: `${String(total)} public enterprise(s) match; page ${String(page)} shows ${String(items.length)}.`,
      };
    },
  },
  {
    name: 'get_public_enterprise_profile',
    title: 'Public enterprise profile',
    description:
      'Registry membership and controlling authorities for a public enterprise by CUI, with AMEPIP, S1001 and JSON-APT coverage. Only public-enterprise register entries qualify. Indicators and statements are separate.',
    inputShape: { cui: z.string().min(1).max(20) },
    async handler(args) {
      const kind = 'public_enterprise_profile';
      const cui = typeof args['cui'] === 'string' ? args['cui'] : '';
      const result = await getPublicEnterpriseProfile(deps, cui);
      if (result.isErr()) return failure(kind, result.error);
      const profile = result.value;
      return {
        ok: true,
        kind,
        query: { cui },
        item: profile,
        summary:
          profile === null
            ? `${cui} is not a public enterprise anchor.`
            : `${cui} is ${profile.isCurrentMember ? 'a current' : 'a historical'} public enterprise (${String(profile.registryObservations.length)} current observation(s), ${String(profile.authorityEdges.length)} control edge(s)).`,
      };
    },
  },
  {
    name: 'list_public_enterprise_indicators',
    title: 'Public enterprise indicators',
    description:
      'Reported AMEPIP indicators (indicatori raportați) by enterprise CUI, year and source sheet. Returns original cells and exact decimal text. Cursors depend on both the filter and the current AMEPIP snapshot.',
    inputShape: {
      cui: z.string().min(1).max(20),
      filter: mcpFilterSchema(publicEnterpriseIndicatorFilterSpec).optional(),
      first: z.number().int().min(1).max(100).optional(),
      after: z.string().optional(),
    },
    async handler(args) {
      const kind = 'public_enterprise_indicators';
      const filter = args['filter'] ?? {};
      if (!Value.Check(indicatorFilterSchema, filter))
        return failure(kind, { type: 'InvalidInput', message: 'Invalid indicator filter.' });
      const cui = typeof args['cui'] === 'string' ? args['cui'] : '';
      const first = typeof args['first'] === 'number' ? args['first'] : 100;
      const after = args['after'];
      const result = await listPublicEnterpriseIndicators(deps, {
        cui,
        filter: filter as FilterInput,
        first,
        ...(typeof after === 'string' ? { after } : {}),
      });
      if (result.isErr()) return failure(kind, result.error);
      return {
        ok: true,
        kind,
        query: { cui, filter, first },
        items: result.value.items,
        meta: { next: result.value.next, snapshotId: result.value.snapshotId },
        summary: `${String(result.value.items.length)} indicator cell(s)${result.value.next === null ? '' : '; more pages follow'}.`,
      };
    },
  },
];
