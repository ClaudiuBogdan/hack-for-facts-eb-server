/**
 * Primarii-transparency module — MCP tools (plan §8). Each tool → the SAME usecase
 * the GraphQL resolver calls (tri-surface equivalence, §14.7); output is the kernel
 * `{ ok, kind, query?, link?, item|items?, summary? }` object. Raw/excerpt columns
 * are NEVER returned. Naming `<verb>_primarii_<noun>`.
 *
 * GRAIN GATE (§4): no tool sums `amount_ron` into a spend total; the salary amounts
 * are surfaced only as per-claim disclosure facts (not exposed by these 4 tools at
 * all — they operate on the entity/coverage grain).
 */

import { Decimal } from 'decimal.js';

import {
  hasEmptyMcpCondition,
  invalidInput,
  mcpToolError,
  type FilterInput,
  type KernelMcpTool,
  type McpToolOutput,
} from '@/modules/shared/index.js';

import {
  PRIMARII_MCP_KINDS,
  aggregatePrimariiTransparencyInput,
  getPrimariiEntityTransparencyInput,
  listPrimariiEntitiesInput,
  resolvePrimariiFiltersInput,
} from './io.js';
import {
  PRIMARII_CATEGORY,
  type PrimariiResolveDim,
  type PrimariiStatGroupBy,
} from '../../core/types.js';
import {
  getCategoryCoverage,
  getEntityTransparencyProfile,
  getTransparencyStats,
  listTransparencyEntities,
  resolveFilters,
  type PrimariiDeps,
} from '../../core/usecases.js';

export interface PrimariiMcpDeps extends PrimariiDeps {
  readonly clientBaseUrl: string;
}

const strArg = (args: Record<string, unknown>, key: string): string => {
  const v = args[key];
  return typeof v === 'string' ? v : '';
};
const intArg = (args: Record<string, unknown>, key: string, dflt: number): number => {
  const v = args[key];
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.floor(n) : dflt;
};
const filterArg = (args: Record<string, unknown>): FilterInput => {
  const v = args['filter'];
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as FilterInput) : {};
};
const filterError = (filter: FilterInput): string | null => {
  if (hasEmptyMcpCondition(filter)) return 'Each filter field needs an operator.';
  if (filter['categoryState'] !== undefined && filter['publishesCategory'] === undefined)
    return 'categoryState requires publishesCategory.in.';
  return null;
};
const n = (x: number): string => String(x);

const CHECK_SCOPE =
  'A not_found check found no evidence. The number of confirmed non-publishers is unknown.';

const RESOLVE_DIMS = new Set(['entity', 'county', 'status', 'siruta']);
const STAT_GROUP_BYS = new Set([
  'county',
  'region',
  'data_quality_status',
  'result_status',
  'entity_type',
]);

export const makePrimariiMcpTools = (deps: PrimariiMcpDeps): readonly KernelMcpTool[] => {
  // (1) Discovery
  const resolveFiltersTool: KernelMcpTool = {
    name: 'resolve_primarii_filters',
    title: 'Town hall transparency filters',
    description:
      'Matches town hall names, counties and stored status codes to disclosure filters (transparența primăriilor). The siruta option searches names and returns a CUI.',
    strictInput: true,
    inputShape: resolvePrimariiFiltersInput,
    async handler(args): Promise<McpToolOutput> {
      const dim = strArg(args, 'dim');
      if (!RESOLVE_DIMS.has(dim))
        return mcpToolError(PRIMARII_MCP_KINDS.resolve, invalidInput(`unknown dim '${dim}'`));
      const q = strArg(args, 'q');
      const res = await resolveFilters(
        deps,
        dim as PrimariiResolveDim,
        q,
        intArg(args, 'limit', 10)
      );
      if (res.isErr()) return mcpToolError(PRIMARII_MCP_KINDS.resolve, res.error);
      const top = res.value[0];
      return {
        ok: true,
        kind: PRIMARII_MCP_KINDS.resolve,
        query: { dim, q },
        items: res.value,
        summary:
          `Resolved «${q}» → ${n(res.value.length)} ${dim} match(es)` +
          (top !== undefined ? `; top: ${top.label} (${top.value}).` : '.'),
      };
    },
  };

  // (2) Query — entity transparency snapshot
  const getEntityTool: KernelMcpTool = {
    name: 'get_primarii_entity_transparency',
    title: 'Town hall disclosure profile',
    description:
      'Disclosure status and evidence counts for one town hall (primărie) by CUI. Current checks for organisation charts, staffing and salary documents, plus available headcounts and quality. Excludes personal and spending data.',
    strictInput: true,
    inputShape: getPrimariiEntityTransparencyInput,
    async handler(args): Promise<McpToolOutput> {
      const cui = strArg(args, 'cui');
      if (cui === '')
        return mcpToolError(PRIMARII_MCP_KINDS.entity, invalidInput('cui is required'));
      const res = await getEntityTransparencyProfile(deps, cui);
      if (res.isErr()) return mcpToolError(PRIMARII_MCP_KINDS.entity, res.error);
      const profile = res.value;
      if (profile === null)
        return {
          ok: true,
          kind: PRIMARII_MCP_KINDS.entity,
          query: { cui },
          summary: 'No transparency profile for this CUI.',
        };
      const s = profile.status;
      const found = profile.categories.filter((c) => c.status === 'found').length;
      const unchecked = PRIMARII_CATEGORY.filter(
        (key) => !profile.categories.some((row) => row.category === key)
      );
      const docCount = profile.documentCounts.reduce((a, c) => a + c.count, 0);
      return {
        ok: true,
        kind: PRIMARII_MCP_KINDS.entity,
        query: { cui },
        item: profile,
        meta: { uncheckedCategories: unchecked },
        summary:
          `${s.entityName}${s.county !== null ? ` (${s.county})` : ''} — transparency ${s.dataQualityStatus}, ` +
          `result ${s.resultStatus}. ` +
          (profile.categories.length === 0
            ? ''
            : `Found ${n(found)} of ${n(profile.categories.length)} recorded category checks. `) +
          (unchecked.length === 0 ? '' : `No current check for ${unchecked.join(', ')}. `) +
          `${n(docCount)} documents on file across snapshots.` +
          (profile.categories.some((row) => row.status === 'not_found') ? ` ${CHECK_SCOPE}` : ''),
      };
    },
  };

  // (3) Query — filtered list / coverage ranking
  const listEntitiesTool: KernelMcpTool = {
    name: 'list_primarii_entities',
    title: 'Municipal disclosure records',
    description:
      'Lists town halls (primării) by transparency status, including required disclosures marked missing for salaries, staffing or organisation charts. Returns a page and the filtered total. Territory filters depend on availability.',
    strictInput: true,
    inputShape: listPrimariiEntitiesInput,
    async handler(args): Promise<McpToolOutput> {
      const filter = filterArg(args);
      const problem = filterError(filter);
      if (problem !== null) return mcpToolError(PRIMARII_MCP_KINDS.list, invalidInput(problem));
      const sort = strArg(args, 'sort');
      const after = strArg(args, 'after');
      const res = await listTransparencyEntities(deps, filter, {
        first: intArg(args, 'limit', 20),
        ...(after !== '' && { after }),
        ...(sort !== '' && { sort }),
      });
      if (res.isErr()) return mcpToolError(PRIMARII_MCP_KINDS.list, res.error);
      const page = res.value;
      return {
        ok: true,
        kind: PRIMARII_MCP_KINDS.list,
        query: { filter, sort: sort !== '' ? sort : 'data_quality' },
        items: page.items,
        meta: { totalCount: page.totalCount, nextCursor: page.next },
        summary:
          `${n(page.items.length)} UAT(s) on this page; ${n(page.totalCount)} match the filter.` +
          (page.next !== null ? ' More pages available.' : '') +
          (filter['categoryState']?.['eq'] === 'not_found' ||
          filter['missingCategory'] !== undefined
            ? ` ${CHECK_SCOPE}`
            : ''),
      };
    },
  };

  // (4) Query — aggregate / coverage dashboards
  const aggregateTool: KernelMcpTool = {
    name: 'aggregate_primarii_transparency',
    title: 'Municipal disclosure coverage',
    description:
      'Groups town halls (primării) by status, type, county or available region. Category coverage is the fraction found (0–1) among recorded checks. Blocked, unknown and not found are distinct.',
    strictInput: true,
    inputShape: aggregatePrimariiTransparencyInput,
    async handler(args): Promise<McpToolOutput> {
      const groupBy = strArg(args, 'groupBy');
      const filter = filterArg(args);
      const problem = filterError(filter);
      if (problem !== null)
        return mcpToolError(PRIMARII_MCP_KINDS.aggregate, invalidInput(problem));

      if (groupBy === 'category_coverage') {
        const res = await getCategoryCoverage(deps, filter);
        if (res.isErr()) return mcpToolError(PRIMARII_MCP_KINDS.aggregate, res.error);
        // The source constrains status to these four states, one row per snapshot and category.
        const items = res.value.map((row) => ({
          ...row,
          recordedChecks: row.found + row.notFound + row.unknown + row.blocked,
        }));
        const unchecked = PRIMARII_CATEGORY.filter(
          (key) => !items.some((row) => row.category === key)
        );
        const parts = items.map(
          ({ category, found, recordedChecks }) =>
            `${category} ${n(found)}/${n(recordedChecks)} (${new Decimal(found).times(100).div(recordedChecks).toFixed(2)}%)`
        );
        return {
          ok: true,
          kind: PRIMARII_MCP_KINDS.aggregate,
          query: { groupBy, filter },
          items,
          meta: { uncheckedCategories: unchecked },
          summary:
            (parts.length === 0 ? '' : `Found among recorded checks only — ${parts.join(', ')}. `) +
            (unchecked.length === 0
              ? ''
              : `No checks in this selection for ${unchecked.join(', ')}. `) +
            (items.some((row) => row.notFound > 0)
              ? `notFound counts unsuccessful searches. The number of confirmed non-publishers is unknown.`
              : 'Blocked or unknown checks leave publication unresolved.'),
        };
      }

      if (!STAT_GROUP_BYS.has(groupBy))
        return mcpToolError(
          PRIMARII_MCP_KINDS.aggregate,
          invalidInput(`unknown groupBy '${groupBy}'`)
        );
      const res = await getTransparencyStats(deps, groupBy as PrimariiStatGroupBy, filter);
      if (res.isErr()) return mcpToolError(PRIMARII_MCP_KINDS.aggregate, res.error);
      const top = res.value[0];
      const caveat =
        groupBy === 'county'
          ? ' (county is denormalized text — best-effort; SIRUTA/region grouping requires the territory builder.)'
          : '';
      return {
        ok: true,
        kind: PRIMARII_MCP_KINDS.aggregate,
        query: { groupBy, filter },
        items: res.value,
        summary:
          `${n(res.value.length)} ${groupBy} bucket(s)` +
          (top !== undefined ? `; largest: ${top.key} (${n(top.total)} UATs)` : '') +
          `.${caveat}`,
      };
    },
  };

  return [resolveFiltersTool, getEntityTool, listEntitiesTool, aggregateTool];
};
