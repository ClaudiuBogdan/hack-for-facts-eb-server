/** Synthetic aggregates behind the actual cohesion tool and shared use case. */
import { ok } from 'neverthrow';

import { serveTrial } from './serve-trial.js';
import {
  makeParliamentMcpTools,
  type ParliamentMcpDeps,
} from '../../src/modules/parliament/shell/mcp/tools.js';

import type { ParliamentGroupCohesion } from '../../src/modules/parliament/core/types.js';

const row = (
  groupName: string,
  forPct: number,
  againstPct: number,
  cohesionIndex: number | null,
  voteCount = 1
): ParliamentGroupCohesion => ({
  groupName,
  forPct,
  againstPct,
  cohesionIndex,
  voteCount,
  abstainPct: 100 - forPct - againstPct,
  absentPct: 0,
  conflictingPct: 0,
  unknownPct: 0,
});
const bills = new Map([
  ['7401', [row('Pin', 50, 50, 0), row('Vest', 0, 100, 1), row('Est', 100, 0, 1)]],
  ['7402', [row('Tei', 0, 0, null), row('Pin', 50, 50, 0)]],
  ['7403', [row('Sud', 100, 0, 1)]],
]);
const dates = ['2023-03-01', '2023-03-02'];
const repo = {
  voteKeysForBill: (key: string) => ok(bills.has(key) ? [key] : []),
  voteKeysForWindow: (chamber: string, from: string, to: string) =>
    ok({
      voteKeys: chamber === 'senat' ? dates.filter((d) => d >= from && d <= to) : [],
      overflow: false,
    }),
  cohesionForVoteKeys: (keys: string[], group?: string) => {
    const rows =
      bills.get(keys[0] ?? '') ??
      (keys.length === 2
        ? [row('Nord', 50, 50, 0, 2)]
        : [keys[0] === dates[0] ? row('Nord', 100, 0, 1) : row('Nord', 0, 100, 1)]);
    return ok(rows.filter((r) => group === undefined || r.groupName === group));
  },
};
const tools = makeParliamentMcpTools({
  repo,
  clientBaseUrl: 'https://example.test',
} as unknown as ParliamentMcpDeps).filter((t) => t.name === 'rank_parliament_vote_cohesion');
await serveTrial(tools, (result, args) => {
  const data = (
    result as
      | { structuredContent?: { ok: boolean; errorCode?: string; items?: { groupName: string }[] } }
      | undefined
  )?.structuredContent;
  return {
    code: data?.ok === true ? 'ok' : (data?.errorCode ?? 'rejected'),
    keys: Object.keys(args ?? {}),
    groups: data?.items?.map((r) => r.groupName),
  };
});
