import { Value } from '@sinclair/typebox/value';
import { z } from 'zod';

import {
  GRAPHQL_ERROR_CODE,
  hasEmptyMcpCondition,
  mcpFilterSchema,
  parseCuiLiteral,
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
  PUBLIC_ENTERPRISE_CUI,
  PUBLIC_ENTERPRISE_NAME_MATCH_LIMIT,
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
    strictInput: true,
    title: 'Public enterprise search',
    description:
      'Public enterprises (companii de stat) by name, CUI or reported authority. Current members by default. currentOnly.eq=false adds historical members, without a history of control. authorityCuis.in matches current control records.',
    inputShape: {
      q: z.string().min(1).max(100).optional(),
      filter: mcpFilterSchema(publicEnterpriseListFilterSpec).optional(),
      page: z.number().int().min(1).optional(),
      pageSize: z.number().int().min(1).max(100).optional(),
    },
    async handler(args) {
      const kind = 'public_enterprises';
      const filter = args['filter'] ?? {};
      if (!Value.Check(listFilterSchema, filter) || hasEmptyMcpCondition(filter))
        return failure(kind, {
          type: 'InvalidInput',
          message: 'Invalid public-enterprise filter.',
        });
      const input = typeof args['q'] === 'string' ? args['q'].trim() : undefined;
      const code = parseCuiLiteral(input);
      if (
        (input === '' && Object.keys(filter).length === 0) ||
        (code !== null && !PUBLIC_ENTERPRISE_CUI.test(code))
      )
        return failure(kind, { type: 'InvalidInput', message: 'Expected a name or public CUI.' });
      // Some callers supply a blank placeholder alongside a real filter.
      const q = input === '' ? undefined : (code ?? input);
      const byName = q !== undefined && code === null;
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
        meta: {
          page,
          pageSize,
          total,
          ...(byName && { nameCandidateLimit: PUBLIC_ENTERPRISE_NAME_MATCH_LIMIT }),
        },
        summary:
          `${String(total)} public enterprise(s) match; page ${String(page)} shows ${String(items.length)}.` +
          (byName
            ? ` Name search considers at most ${String(PUBLIC_ENTERPRISE_NAME_MATCH_LIMIT)} identity candidates before registry filters.`
            : ''),
      };
    },
  },
  {
    name: 'get_public_enterprise_profile',
    strictInput: true,
    title: 'Public enterprise profile',
    description:
      'Public enterprise (întreprindere publică) by CUI, with AMEPIP and S1001 coverage. Reported authority can lack effective dates and does not establish an ownership percentage.',
    inputShape: { cui: z.string().min(1).max(20) },
    async handler(args) {
      const kind = 'public_enterprise_profile';
      const cui = parseCuiLiteral(args['cui']) ?? '';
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
    strictInput: true,
    title: 'Public enterprise indicators',
    description:
      'Reported AMEPIP indicators (indicatori raportați) by enterprise CUI, years.in, kpiCodes.in and sourceSheets.in. Cells keep units, decimal text and unordered version labels.',
    inputShape: {
      cui: z.string().min(1).max(20),
      filter: mcpFilterSchema(publicEnterpriseIndicatorFilterSpec).optional(),
      first: z.number().int().min(1).max(100).optional(),
      after: z.string().optional(),
    },
    async handler(args) {
      const kind = 'public_enterprise_indicators';
      const filter = args['filter'] ?? {};
      if (!Value.Check(indicatorFilterSchema, filter) || hasEmptyMcpCondition(filter))
        return failure(kind, { type: 'InvalidInput', message: 'Invalid indicator filter.' });
      const cui = parseCuiLiteral(args['cui']) ?? '';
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
        summary:
          result.value.snapshotId === null
            ? 'No current AMEPIP snapshot is available. Indicator coverage is unknown.'
            : `${String(result.value.items.length)} indicator cell(s)${result.value.next === null ? '' : '; more pages follow'}.`,
      };
    },
  },
];
