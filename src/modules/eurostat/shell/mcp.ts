/**
 * Eurostat MCP tools, over the same reads as REST and GraphQL. The zod shapes describe the
 * arguments to a host; `decodeRequest` (in the reader) stays the rule. Callers are rate limited
 * by the `/api/v1/mcp` route.
 */
import { z } from 'zod';

import { invalidInput, mcpToolError, type KernelMcpTool } from '@/modules/shared/index.js';

import { MCP_MAX_BYTES, type EurostatReader } from './reader.js';
import { DEFAULT_LIMIT, MAX_LIMIT } from './requests.js';

import type { Operation, Responses } from '../core/types.js';

const publication = z
  .string()
  .regex(/^[0-9a-f]{64}$/u)
  .optional()
  .describe(
    'Release id: publication or fullPublication of a search_eurostat_datasets answer. Omit for the latest catalog, which may hold no values. Keep the same id in every call about one dataset.'
  );
const code = z.string().min(1).max(64).describe('Dataset code from search_eurostat_datasets.');
const filters = z
  .record(z.string().min(1).max(64), z.string().min(1).max(128))
  .describe('Axis name to member code, e.g. {"geo":"RO","unit":"PC_GDP"}.');
const period = z.string().min(4).max(16).optional().describe('One period, e.g. 2024 or 2024-Q1.');
const page = {
  limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  after: z
    .number()
    .int()
    .min(0)
    .default(0)
    .describe('The next value of the previous page. Send its publication too.'),
};

const CELLS =
  'A null value with status=missing means Eurostat has no value there, never zero. flag holds the Eurostat flags (p provisional, e estimated, b break in series).';

/** How to get from a catalog without values to the release that has them. */
const FIND_VALUES =
  'available=false means the release that was read has no values for the dataset. If fullPublication in the search answer is not null and differs from publication, search again with publication set to fullPublication (omit q to list the datasets with values first), then send that id to the other Eurostat tools. Otherwise read the values at sourceUrl.';

const LINKS =
  'datasetUrl opens this release on Transparenta.eu. sourceUrl opens Eurostat. Use metadata.unofficialRo for an unofficial Romanian translation when present.';

/** Use the actual release, including a catalogue without observations. */
function withDatasetLinks(value: Responses[Operation], base?: string): object {
  if (base === undefined || base === '') return value;
  const page = (code: string) =>
    new URL(`/eurostat/${encodeURIComponent(code)}?publication=${value.publication}`, base).href;
  if ('searchVersion' in value) {
    return { ...value, items: value.items.map((hit) => ({ ...hit, datasetUrl: page(hit.code) })) };
  }
  if ('metadata' in value && 'code' in value) return { ...value, datasetUrl: page(value.code) };
  return value;
}

export const makeEurostatMcpTools = (
  reader: EurostatReader,
  clientBaseUrl?: string
): readonly KernelMcpTool[] => {
  const tool = (
    operation: Operation,
    summary: string,
    definition: Pick<KernelMcpTool, 'name' | 'title' | 'description' | 'inputShape'>
  ): KernelMcpTool => ({
    ...definition,
    strictInput: true,
    async handler(args) {
      const kind = `eurostat_${operation}`;
      const answer = await reader.read(operation, args, MCP_MAX_BYTES);
      if (answer.isErr()) return mcpToolError(kind, answer.error);
      const { input, value } = answer.value;
      const item =
        operation === 'search' || operation === 'describe'
          ? withDatasetLinks(value, clientBaseUrl)
          : value;
      if (item !== value && Buffer.byteLength(JSON.stringify(item)) > MCP_MAX_BYTES)
        return mcpToolError(
          kind,
          invalidInput('The answer is too large; lower the limit.', 'limit')
        );
      return { ok: true, kind, query: input, item, summary };
    },
  });

  return [
    tool('search', `Datasets of one published Eurostat release. ${FIND_VALUES}`, {
      name: 'search_eurostat_datasets',
      title: 'Search Eurostat datasets',
      description: `Finds Eurostat datasets (statistici europene) by code or title words in the published catalog. Reports whether the values are available here and links to the official page. ${LINKS} The latest catalog can be newer than the latest release with values. ${FIND_VALUES} A null hasRomania or hasUnion means not known.`,
      inputShape: {
        searchVersion: z
          .string()
          .max(64)
          .optional()
          .describe('Send the first page’s searchVersion with publication when paging.'),
        q: z.string().max(200).optional().describe('Dataset code or title words. Omit to browse.'),
        publication,
        ...page,
      },
    }),
    tool('describe', 'Structure and source of one Eurostat dataset in one published release.', {
      name: 'describe_eurostat_dataset',
      title: 'Describe a Eurostat dataset',
      description: `${LINKS} One Eurostat dataset: its axes, periods, series and missing-value counts, source link and whether its values are available here. Read it before asking for series. If available=false, search again with publication set to the fullPublication of search_eurostat_datasets.`,
      inputShape: { code, publication },
    }),
    tool('members', 'Member codes of one axis. next is null on the last page.', {
      name: 'list_eurostat_dimension_values',
      title: 'List Eurostat dimension values',
      description:
        'The member codes of one axis (geo, unit, na_item, …) of a Eurostat dataset, for use as filters.',
      inputShape: {
        code,
        axis: z
          .string()
          .min(1)
          .max(64)
          .describe('Axis name from describe_eurostat_dataset, or time for the periods.'),
        publication,
        ...page,
      },
    }),
    tool('series', `Series of one published release. ${CELLS}`, {
      name: 'get_eurostat_series',
      title: 'Get Eurostat series',
      description: `Values over time of a Eurostat dataset for the given axis filters. ${CELLS} Each series has its own unit; do not add series together.`,
      inputShape: { code, filters: filters.optional(), period, publication, ...page },
    }),
    tool('compare', `Two series that differ only by geography. ${CELLS}`, {
      name: 'compare_eurostat_series',
      title: 'Compare Eurostat geographies',
      description:
        'Compares one Eurostat series with the same series of a peer geography, e.g. RO with EU27_2020. The filters must pin every axis, geo included, to one member.',
      inputShape: {
        code,
        filters,
        peer: z.string().min(1).max(128).describe('The geo member to compare with.'),
        period,
        publication,
      },
    }),
  ];
};
