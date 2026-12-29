import { Value } from '@sinclair/typebox/value';
import { z } from 'zod';

import {
  GRAPHQL_ERROR_CODE,
  hasEmptyMcpCondition,
  mcpFilterSchema,
  toTypeBox,
  type ApiError,
  type FilterInput,
  type KernelMcpTool,
  type McpToolOutput,
} from '@/modules/shared/index.js';

import { ngoProfileLink, ngoRegistryListLink } from './profile-links.js';
import { ngoRegistryFilterSpec, normalizeNgoFilters } from '../../core/filters.js';
import {
  getNgoRegistryCoverage,
  getNgoRegistryRecord,
  listNgoRegistry,
} from '../../core/usecases.js';

import type { NgoRegistryRepository } from '../../core/ports.js';

const failure = (error: ApiError): McpToolOutput => ({
  ok: false,
  kind: 'ngo_registry',
  error: error.message,
  errorType: error.type,
  errorCode: GRAPHQL_ERROR_CODE[error.type],
});
const filterSchema = toTypeBox(ngoRegistryFilterSpec);
export const makeNgoRegistryMcpTools = (
  repo: NgoRegistryRepository,
  clientBaseUrl: string
): readonly KernelMcpTool[] => [
  {
    name: 'get_ngo_registry_coverage',
    title: 'NGO registry coverage',
    description:
      'Nonprofit register (ONG) source files, import date and number of records. One organization can have several records. National completeness is unverified.',
    strictInput: true,
    inputShape: {},
    async handler() {
      const result = await getNgoRegistryCoverage(repo);
      return result.isErr()
        ? failure(result.error)
        : {
            ok: true,
            kind: 'ngo_registry_coverage',
            item: result.value,
            link: ngoProfileLink(clientBaseUrl, null),
          };
    },
  },
  {
    name: 'list_ngo_registry_records',
    title: 'NGO registry entries',
    description:
      'Lists RNONG records (registrul asociațiilor), including entries without a CUI. One snapshot, possibly several observations per organisation. Reported public utility does not establish funding. Status is as recorded.',
    strictInput: true,
    inputShape: {
      filter: mcpFilterSchema(ngoRegistryFilterSpec).optional(),
      first: z.number().int().min(1).max(100).optional(),
      after: z.string().optional(),
    },
    async handler(args) {
      const filter = args['filter'] ?? {};
      if (!Value.Check(filterSchema, filter) || hasEmptyMcpCondition(filter))
        return failure({ type: 'InvalidInput', message: 'Invalid NGO registry filter.' });
      if (normalizeNgoFilters(filter as FilterInput)['name']?.['contains'] === '')
        return failure({
          type: 'InvalidInput',
          message: 'A name fragment needs letters or digits.',
        });
      const first = typeof args['first'] === 'number' ? args['first'] : 20;
      const after = args['after'];
      const result = await listNgoRegistry(repo, {
        filter: filter as FilterInput,
        first,
        ...(typeof after === 'string' ? { after } : {}),
      });
      return result.isErr()
        ? failure(result.error)
        : {
            ok: true,
            kind: 'ngo_registry_records',
            items: result.value.items,
            summary:
              `${String(result.value.items.length)} registry observations on this page. Organisations can repeat.` +
              (result.value.next === null ? '' : ' More pages available.'),
            meta: {
              snapshot: result.value.snapshot,
              next: result.value.next,
              linkScope: 'registry_selection',
            },
            link: ngoRegistryListLink(clientBaseUrl, filter as FilterInput),
          };
    },
  },
  {
    name: 'get_ngo_registry_record',
    title: 'NGO registry entry by record ID',
    description:
      'One nonprofit registry entry (ONG) by ID, including historical records marked isCurrent=false. IDs identify observations. Purpose text and private fields are omitted.',
    strictInput: true,
    inputShape: { id: z.string().min(1).max(200) },
    async handler(args) {
      const id = typeof args['id'] === 'string' ? args['id'] : '';
      const result = await getNgoRegistryRecord(repo, id);
      return result.isErr()
        ? failure(result.error)
        : {
            ok: true,
            kind: 'ngo_registry_record',
            item: result.value,
            link:
              result.value?.snapshot.isCurrent === true
                ? ngoProfileLink(
                    clientBaseUrl,
                    result.value.organizationCui,
                    result.value.registryNumber
                  )
                : ngoRegistryListLink(
                    clientBaseUrl,
                    result.value === null
                      ? {}
                      : { registryNumber: { eq: result.value.registryNumber } }
                  ),
            meta: {
              linkScope:
                result.value?.snapshot.isCurrent === true ? 'current_profile' : 'current_registry',
            },
          };
    },
  },
];
