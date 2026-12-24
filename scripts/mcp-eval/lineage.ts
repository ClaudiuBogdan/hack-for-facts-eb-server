/** Real lineage assembly with synthetic act edges and deliberately different bill keys. */
import { ok } from 'neverthrow';

import { serveTrial } from './serve-trial.js';
import {
  makeParliamentMcpTools,
  type ParliamentMcpDeps,
} from '../../src/modules/parliament/shell/mcp/tools.js';

const linked = (
  voteKey: string,
  billKey: string,
  chamber: string,
  role: string,
  pentru: number | null,
  impotriva: number
) => ({
  billKey: chamber === 'senat' ? '7100' : billKey,
  role,
  resolutionStatus: 'linked',
  confidenceLabel: 'high',
  vote: {
    voteKey,
    billKey,
    chamber,
    voteDate: '2023-03-16',
    outcome: null,
    tally: { pentru, impotriva, abtinere: 0, nuAVotat: 2, present: null },
  },
});
const repeated = linked('cdep:815', '7300', 'camera_deputatilor', 'final_adoption', 70, 5);
const votes = new Map([
  ['91004', [repeated, repeated]],
  [
    '91001',
    [
      linked('senat:812', 'senat:73-2023', 'senat', 'final_adoption', 61, 14),
      linked('cdep:813', '7100', 'camera_deputatilor', 'final_adoption', 168, 45),
    ],
  ],
  ['91002', [linked('cdep:814', '7200', 'camera_deputatilor', 'procedural', null, 0)]],
]);
const bills = new Map([
  ['91001', ['7100']],
  ['91002', ['7200']],
  ['91004', ['7300', 'senat:76-2023']],
]);
const repo = {
  billsForActId: (id: string) => ok((bills.get(id) ?? []).map((billKey) => ({ billKey }))),
  votesForActId: (id: string) => ok(votes.get(id) ?? []),
  ballotResolution: () => ok({ total: 77, resolved: 75 }),
};
const tools = makeParliamentMcpTools({
  repo,
  clientBaseUrl: 'https://example.test',
} as unknown as ParliamentMcpDeps).filter((tool) => tool.name === 'get_parliament_law_lineage');
await serveTrial(tools, (result, args) => {
  const data = (
    result as
      | {
          structuredContent?: {
            ok: boolean;
            errorCode?: string;
            item?: { votes: { voteKey: string }[] };
          };
        }
      | undefined
  )?.structuredContent;
  const input = args as { roles?: unknown } | undefined;
  return {
    code: data?.ok === true ? 'ok' : (data?.errorCode ?? 'rejected'),
    keys: Object.keys(input ?? {}),
    all: Array.isArray(input?.roles) && input.roles.includes('all'),
    votes: data?.item?.votes.map((v) => v.voteKey),
  };
});
