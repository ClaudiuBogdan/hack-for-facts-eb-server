import { z } from 'zod';

import { invalidInput, mcpToolError, type KernelMcpTool } from '@/modules/shared/index.js';

import { insPopulationWidgetUri } from './widgets/ins-population.gen.js';
import { comparePopulation } from '../../core/compare-population.js';

import type { AnnualPopulationAdmission } from '../../core/annual-population.js';
import type { InsRepo } from '../../core/ports.js';

const year = z.number().int().min(1000).max(9999);
const input = z.strictObject({
  fromYear: year,
  toYear: year,
  countyCode: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{1,2}$/u)
    .optional()
    .describe('County code (CJ, IS, B) for its localities. Omit for counties across Romania.'),
  expectedRevision: z
    .string()
    .regex(/^[1-9]\d{0,18}$/u)
    .optional()
    .describe('Optional meta.revisionId from a previous comparison.'),
});

export function makePopulationTool(
  repo: InsRepo,
  admission: AnnualPopulationAdmission,
  client: string
): KernelMcpTool {
  return {
    name: 'compare_ins_population',
    title: 'Population change by county or locality',
    description:
      'Map and compare population by registered domicile (populație după domiciliu) on 1 January of two years. INS POP107D county or UAT counts. Resident population is a different measure.',
    strictInput: true,
    inputShape: input.shape,
    ui: { resourceUri: insPopulationWidgetUri },
    async handler(args) {
      const kind = 'ins_population_change';
      const parsed = input.safeParse(args);
      if (!parsed.success)
        return mcpToolError(kind, invalidInput('Invalid population comparison.'));
      const { fromYear, toYear, countyCode, expectedRevision } = parsed.data;
      const result = await comparePopulation(repo, admission, {
        fromYear,
        toYear,
        ...(countyCode !== undefined && { countyCode }),
        ...(expectedRevision !== undefined && { expectedRevision }),
      });
      if (result.isErr()) return mcpToolError(kind, result.error);
      const { items, parent, paired, zeroBase, datasetCode, revisionId } = result.value;
      const scope = countyCode === undefined ? 'county' : 'locality';
      return {
        ok: true,
        kind,
        query: { fromYear, toYear, ...(countyCode !== undefined && { countyCode }) },
        items,
        link: `${client}/ins/seturi/${encodeURIComponent(datasetCode)}`,
        meta: {
          scope,
          parent,
          revisionId,
          datasetCode,
          basis: 'domicile_january_1',
          unit: 'persons',
          returned: items.length,
          paired,
          zeroBase,
          linkScope: 'dataset',
        },
        summary: `${String(paired)} of ${String(items.length)} areas have both 1 January counts (${String(fromYear)} to ${String(toYear)}). Registered domicile differs from resident population. The parent is a separate observation. Missing or ambiguous counts are null. Percentage change uses the initial count and is undefined for a zero baseline.`,
      };
    },
  };
}
