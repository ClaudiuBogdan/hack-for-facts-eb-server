/** Derive replay requests from saved membership, never from current source availability. */
import { err, ok, type Result } from 'neverthrow';

import {
  createInvalidInputError,
  type GroupedSeriesError,
} from '../../grouped-series/core/errors.js';

import type { FinancialMapGroupRequest } from '../../grouped-series/core/types.js';

type RecordValue = Record<string, unknown>;
interface NormalizedGroup {
  id: string;
  members: string[];
}

/** The grouped-series request rejects more groups than this. */
const MAX_FINANCIAL_MAP_GROUPS = 256;

const isRecord = (value: unknown): value is RecordValue =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const invalid = () =>
  err(createInvalidInputError('Stored financial map groups have invalid or ambiguous membership'));
const requestKey = (request: FinancialMapGroupRequest) =>
  JSON.stringify([request.groupWorkspaceId, request.groupId, request.sourceSeriesId]);

function indexRecords(values: unknown[]): Map<unknown, RecordValue[]> {
  const index = new Map<unknown, RecordValue[]>();
  for (const value of values) {
    if (!isRecord(value)) continue;
    const entries = index.get(value['id']) ?? [];
    entries.push(value);
    index.set(value['id'], entries);
  }
  return index;
}

/** The client's isFinancialPerCapita: a budget or commitments series shown per inhabitant. */
function isFinancialPerCapita(series: RecordValue | undefined): boolean {
  if (
    series === undefined ||
    (series['type'] !== 'line-items-aggregated-yearly' &&
      series['type'] !== 'commitments-analytics')
  )
    return false;
  const filter = series['filter'];
  return (
    isRecord(filter) &&
    (filter['normalization'] === 'per_capita' || filter['normalization'] === 'per_capita_euro')
  );
}

/**
 * Groups with trimmed, unique, sorted members; empty groups are left out. Undefined if ambiguous. With
 * `skipBlankIds`, a group whose id is blank is left out before the overlap check, as the client decoder does.
 */
function normalizeGroups(
  workspace: RecordValue,
  options: { skipBlankIds?: boolean } = {}
): NormalizedGroup[] | undefined {
  const groups = workspace['groups'] ?? [];
  if (!Array.isArray(groups)) return undefined;
  const normalized: NormalizedGroup[] = [];
  const ids = new Set<string>();
  const memberOwners = new Set<string>();
  for (const group of groups) {
    if (!isRecord(group) || typeof group['id'] !== 'string' || ids.has(group['id']))
      return undefined;
    ids.add(group['id']);
    const rawMembers = group['memberSirutaCodes'] ?? [];
    if (
      !Array.isArray(rawMembers) ||
      !rawMembers.every((value): value is string => typeof value === 'string')
    )
      return undefined;
    if (options.skipBlankIds === true && group['id'].trim() === '') continue;
    const members = [...new Set(rawMembers.map((value) => value.trim()).filter(Boolean))].sort();
    if (members.some((value) => memberOwners.has(value))) return undefined;
    members.forEach((value) => memberOwners.add(value));
    if (members.length === 0) continue;
    normalized.push({ id: group['id'], members });
  }
  return normalized;
}

const toRequests = (
  workspaceId: string,
  groups: NormalizedGroup[],
  sourceSeriesId: string
): FinancialMapGroupRequest[] =>
  groups.map((group) => ({
    groupWorkspaceId: workspaceId,
    groupId: group.id,
    sourceSeriesId,
    memberTerritoryCodes: group.members,
  }));

/**
 * The client's active group set, as its decoder reads it: the modern property wins even when empty, and defaults
 * apply to absent keys only. Group members are UATs, so the client asks for the set on UAT maps only. A set the
 * request could not carry is left out rather than failing the read; a blank group id skips only that group.
 */
function activeGroups(
  state: RecordValue,
  workspacesById: Map<unknown, RecordValue[]>
): { workspaceId: string; groups: NormalizedGroup[] } | undefined {
  if ((state['mapViewType'] === undefined ? 'UAT' : state['mapViewType']) !== 'UAT')
    return undefined;
  const workspaceId = Object.hasOwn(state, 'activeGroupWorkspaceId')
    ? state['activeGroupWorkspaceId']
    : state['activeGroupingId'];
  if (typeof workspaceId !== 'string' || workspaceId.trim() === '') return undefined;
  // The client takes the first workspace with the id.
  const workspace = workspacesById.get(workspaceId)?.[0];
  if (workspace === undefined) return undefined;
  const groups = normalizeGroups(workspace, { skipBlankIds: true });
  return groups === undefined ? undefined : { workspaceId, groups };
}

/** Code-unit order, the same in every locale; the client orders its requests the same way. */
const compareCodeUnits = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const sortRequests = (requests: Iterable<FinancialMapGroupRequest>): FinancialMapGroupRequest[] =>
  [...requests].sort((left, right) =>
    compareCodeUnits(JSON.stringify(left), JSON.stringify(right))
  );

/** An optional request names its source only by a canonical id: not blank and equal to its trim. */
const isCanonicalSeriesId = (id: unknown): id is string =>
  typeof id === 'string' && id !== '' && id === id.trim();

/**
 * Grouped-value requests are required: the snapshot is unusable without them, and their errors fail the save or
 * the read. Active-set requests are optional: the route bundles them when it can and drops them when it cannot.
 */
export interface SnapshotFinancialGroups {
  required: FinancialMapGroupRequest[];
  optional: FinancialMapGroupRequest[];
}

/** The combined list the route bundles, in the order the client builds it. */
export const allSnapshotFinancialGroups = (groups: SnapshotFinancialGroups) =>
  sortRequests([...groups.required, ...groups.optional]);

/**
 * Mirrors the client's buildFinancialMapGroups: the groups of per-inhabitant grouped-value series, then the
 * active group set of every enabled per-inhabitant series, added one whole series at a time, in id order, while
 * the request stays within the group limit. Modern properties win even when empty; aliases only support
 * pre-migration snapshots.
 */
export function deriveSnapshotFinancialGroups(
  state: RecordValue
): Result<SnapshotFinancialGroups, GroupedSeriesError> {
  if (!Array.isArray(state['series'])) return ok({ required: [], optional: [] });
  const series = state['series'].filter(isRecord);
  const requests = new Map<string, FinancialMapGroupRequest>();
  const rawWorkspaces = Object.hasOwn(state, 'groupWorkspaces')
    ? state['groupWorkspaces']
    : state['groupings'];

  const sourcesById = indexRecords(series);
  const workspacesById = indexRecords(Array.isArray(rawWorkspaces) ? rawWorkspaces : []);
  const membersByWorkspace = new Map<string, NormalizedGroup[]>();
  const processed = new Set<string>();

  for (const item of series) {
    if (item['type'] !== 'map-grouped-value-series' || (item['aggregation'] ?? 'sum') !== 'sum')
      continue;
    const sources = sourcesById.get(item['sourceSeriesId']) ?? [];
    if (!isFinancialPerCapita(sources[0])) continue;
    const sourceId = item['sourceSeriesId'];
    const workspaceId = Object.hasOwn(item, 'groupWorkspaceId')
      ? item['groupWorkspaceId']
      : item['groupingId'];
    if (workspaceId === undefined || workspaceId === '') continue;
    if (sources.length !== 1 || typeof sourceId !== 'string' || typeof workspaceId !== 'string')
      return invalid();
    if (rawWorkspaces !== undefined && !Array.isArray(rawWorkspaces)) return invalid();
    const workspaces = workspacesById.get(workspaceId) ?? [];
    if (workspaces.length === 0) continue;
    if (workspaces.length !== 1 || workspaces[0] === undefined) return invalid();
    const pairKey = JSON.stringify([workspaceId, sourceId]);
    if (processed.has(pairKey)) continue;
    processed.add(pairKey);
    let normalized = membersByWorkspace.get(workspaceId);
    if (normalized === undefined) {
      normalized = normalizeGroups(workspaces[0]);
      if (normalized === undefined) return invalid();
      membersByWorkspace.set(workspaceId, normalized);
    }
    for (const request of toRequests(workspaceId, normalized, sourceId)) {
      requests.set(requestKey(request), request);
      if (requests.size > MAX_FINANCIAL_MAP_GROUPS) return invalid();
    }
  }

  const required = sortRequests(requests.values());
  const optional: FinancialMapGroupRequest[] = [];
  const active = activeGroups(state, workspacesById);
  if (active !== undefined) {
    const activeSources = series
      .filter(
        (item) =>
          (item['enabled'] === undefined || item['enabled'] === true) && isFinancialPerCapita(item)
      )
      .map((item) => item['id'])
      .filter(isCanonicalSeriesId)
      .sort(compareCodeUnits);
    for (const sourceId of activeSources) {
      const added = toRequests(active.workspaceId, active.groups, sourceId).filter(
        (request) => !requests.has(requestKey(request))
      );
      if (requests.size + added.length > MAX_FINANCIAL_MAP_GROUPS) continue;
      for (const request of added) {
        requests.set(requestKey(request), request);
        optional.push(request);
      }
    }
  }

  return ok({ required, optional: sortRequests(optional) });
}
