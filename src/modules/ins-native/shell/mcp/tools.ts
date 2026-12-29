/**
 * INS native module — MCP tools. Each tool calls the SAME usecase the GraphQL
 * resolver calls and returns the kernel `{ ok, kind, query?, link?, item|items,
 * meta?, summary? }` object. Naming `<verb>_ins_<noun>`.
 */

import { z } from 'zod';

import { mcpToolError, type KernelMcpTool, type McpToolOutput } from '@/modules/shared/index.js';

import { makePopulationTool } from './population.js';
import { makeInsSeriesTool } from './series.js';
import { INS_TERRITORY_LEVELS, type InsTerritoryLevel } from '../../core/types.js';
import { listDatasets, listLatestValues, listTerritories } from '../../core/usecases.js';
import { NATIVE_MAP_POPULATION_ADMISSION } from '../population/admissions.js';

import type { AnnualPopulationAdmission } from '../../core/annual-population.js';
import type { InsRepo } from '../../core/ports.js';

export interface InsMcpDeps {
  readonly repo: InsRepo;
  readonly clientBaseUrl: string;
  readonly populationAdmission?: AnnualPopulationAdmission;
}

const levelSchema = z.enum(INS_TERRITORY_LEVELS as [InsTerritoryLevel, ...InsTerritoryLevel[]]);

export const makeInsMcpTools = (deps: InsMcpDeps): readonly KernelMcpTool[] => {
  const { repo, clientBaseUrl } = deps;
  const datasetLink = (code: string): string =>
    `${clientBaseUrl}/ins/seturi/${encodeURIComponent(code)}`;
  const territoryLink = (siruta: string): string =>
    `${clientBaseUrl}/ins/teritorii/${encodeURIComponent(siruta)}`;

  const searchDatasets: KernelMcpTool = {
    name: 'search_ins_datasets',
    title: 'INS TEMPO dataset search',
    description:
      'Finds statistical datasets (serii statistice) by topic in the INS TEMPO catalog. Returns codes, titles, frequency, observed years and available geographic levels.',
    strictInput: true,
    inputShape: {
      q: z
        .string()
        .optional()
        .describe('Free text (diacritic-insensitive) over the dataset name and code.'),
      hasUatData: z
        .boolean()
        .optional()
        .describe('Filter by presence (true) or absence (false) of locality rows.'),
      hasCountyData: z
        .boolean()
        .optional()
        .describe('Filter by presence (true) or absence (false) of county rows.'),
      includeCatalogOnly: z
        .boolean()
        .optional()
        .describe('Include datasets with no served observations.'),
      limit: z.number().int().min(1).max(100).optional().describe('Max datasets (default 20).'),
    },
    async handler(args): Promise<McpToolOutput> {
      const q = typeof args['q'] === 'string' ? args['q'] : undefined;
      const res = await listDatasets(
        repo,
        {
          ...(q !== undefined && { search: q }),
          ...(typeof args['hasUatData'] === 'boolean' && { hasUatData: args['hasUatData'] }),
          ...(typeof args['hasCountyData'] === 'boolean' && {
            hasCountyData: args['hasCountyData'],
          }),
          ...(args['includeCatalogOnly'] === true && { dataStatus: [] }),
        },
        typeof args['limit'] === 'number' ? args['limit'] : 20,
        0
      );
      if (res.isErr()) return mcpToolError('ins_datasets', res.error);
      return {
        ok: true,
        kind: 'ins_datasets',
        query: {
          q,
          hasUatData: args['hasUatData'],
          hasCountyData: args['hasCountyData'],
          includeCatalogOnly: args['includeCatalogOnly'] === true,
          limit: args['limit'] ?? 20,
        },
        items: res.value.nodes.map((d) => ({
          code: d.code,
          nameRo: d.nameRo,
          nameEn: d.nameEn,
          periodicities: d.periodicities,
          yearRange: d.yearRange,
          hasLau: d.hasLau,
          hasCounty: d.hasCounty,
          hasRegion: d.hasRegion,
          hasNational: d.hasNational,
          dataStatus: d.dataStatus,
          contextPath: d.contextPath,
          link: datasetLink(d.code),
        })),
        meta: { totalCount: res.value.totalCount, returned: res.value.nodes.length },
        summary:
          res.value.totalCount === null
            ? `Returned ${String(res.value.nodes.length)} INS datasets; total unknown.`
            : `${String(res.value.totalCount)} INS datasets match.`,
      };
    },
  };

  const resolveTerritory: KernelMcpTool = {
    name: 'resolve_ins_territory',
    title: 'INS territory codes',
    description:
      'Matches a locality, county or region to the geographic codes used in INS statistics, including SIRUTA and NUTS.',
    strictInput: true,
    inputShape: {
      q: z.string().describe('Territory name (diacritic-insensitive substring).'),
      levels: z
        .array(levelSchema)
        .min(1)
        .optional()
        .describe('Restrict to levels (NATIONAL, NUTS1, NUTS2, NUTS3, LAU).'),
      limit: z.number().int().min(1).max(50).optional(),
    },
    async handler(args): Promise<McpToolOutput> {
      const q = typeof args['q'] === 'string' ? args['q'] : '';
      const levels = Array.isArray(args['levels'])
        ? (args['levels'] as InsTerritoryLevel[])
        : undefined;
      const res = await listTerritories(
        repo,
        { search: q, ...(levels !== undefined && { levels }) },
        typeof args['limit'] === 'number' ? args['limit'] : 10,
        0
      );
      if (res.isErr()) return mcpToolError('ins_territories', res.error);
      return {
        ok: true,
        kind: 'ins_territories',
        query: { q, levels },
        items: res.value.nodes.map((n) => ({
          code: n.code,
          sirutaCode: n.sirutaCode,
          level: n.level,
          nameRo: n.nameRo,
          parentCode: n.parentCode,
          parentNameRo: n.parentNameRo,
          ...(n.sirutaCode !== null && { link: territoryLink(n.sirutaCode) }),
        })),
        meta: { totalCount: res.value.totalCount },
      };
    },
  };

  const getSeries = makeInsSeriesTool({ repo, datasetLink });

  const snapshot: KernelMcpTool = {
    name: 'get_ins_territory_snapshot',
    title: 'Latest INS indicators for one place',
    description:
      'Latest default observation per INS dataset for one territory. Missing defaults and ambiguous geography can leave values unavailable. Dated comparisons and specific units use get_ins_series.',
    strictInput: true,
    inputShape: {
      datasetCodes: z.array(z.string().trim().min(1)).min(1).max(100),
      sirutaCode: z.string().optional(),
      territoryCode: z.string().optional(),
      territoryLevel: levelSchema.optional(),
    },
    async handler(args): Promise<McpToolOutput> {
      const codes = Array.isArray(args['datasetCodes']) ? (args['datasetCodes'] as string[]) : [];
      const siruta = typeof args['sirutaCode'] === 'string' ? args['sirutaCode'] : undefined;
      const tcode = typeof args['territoryCode'] === 'string' ? args['territoryCode'] : undefined;
      const level =
        typeof args['territoryLevel'] === 'string'
          ? (args['territoryLevel'] as InsTerritoryLevel)
          : undefined;
      const res = await listLatestValues(
        repo,
        {
          ...(siruta !== undefined && { sirutaCode: siruta }),
          ...(tcode !== undefined && { territoryCode: tcode }),
          ...(level !== undefined && { territoryLevel: level }),
        },
        codes,
        ['TOTAL']
      );
      if (res.isErr()) return mcpToolError('ins_snapshot', res.error);
      const returned = new Set(res.value.map(({ dataset }) => dataset.code));
      const requested = new Set(codes.map((code) => code.trim().toUpperCase()));
      const notReturned = [...requested].filter((code) => !returned.has(code));
      const withValue = res.value.filter(({ observation }) => observation?.value != null).length;
      return {
        ok: true,
        kind: 'ins_snapshot',
        query: {
          datasetCodes: codes,
          sirutaCode: siruta,
          territoryCode: tcode,
          territoryLevel: level,
        },
        ...(siruta !== undefined && { link: territoryLink(siruta) }),
        items: res.value.map((v) => ({
          datasetCode: v.dataset.code,
          nameRo: v.dataset.nameRo,
          dataStatus: v.dataset.dataStatus,
          matchStrategy: v.matchStrategy,
          geographicWitnesses: v.witnesses,
          geography: v.observation?.geography ?? null,
          period: v.observation?.period.labelRo ?? null,
          value: v.observation?.value ?? null,
          valueStatus: v.observation?.valueStatus ?? null,
          unit: v.observation?.unit.labelRo ?? null,
          scaleFactor: v.observation?.unit.scaleFactor ?? null,
          currency: v.observation?.currencyCode ?? null,
          link: datasetLink(v.dataset.code),
        })),
        meta: {
          requested: codes.length,
          // Keep the existing observation count. An observed cell can have a null value.
          withData: res.value.filter((v) => v.observation !== null).length,
          withValue,
          notReturned,
        },
        summary: `${String(withValue)} of ${String(requested.size)} distinct datasets returned a value. Each uses its own latest period.`,
      };
    },
  };

  return [
    searchDatasets,
    resolveTerritory,
    getSeries,
    snapshot,
    makePopulationTool(
      repo,
      deps.populationAdmission ?? NATIVE_MAP_POPULATION_ADMISSION,
      clientBaseUrl
    ),
  ];
};
