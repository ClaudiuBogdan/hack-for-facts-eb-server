/** Real Parliament handlers, synthetic public facts, isolated stdio transport. */
import { appendFileSync, writeFileSync } from 'node:fs';

// eslint-disable-next-line import-x/no-unresolved -- SDK wildcard export
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ok } from 'neverthrow';

import {
  makeParliamentMcpTools,
  type ParliamentMcpDeps,
} from '../../src/modules/parliament/shell/mcp/tools.js';
import { createMcpHttpDispatcher } from '../../src/modules/shared/index.js';
import { createKernelMcpServer } from '../../src/modules/shared/shell/mcp/server.js';

const people = [
  ['701', 'Ana Miron', 'ana miron'],
  ['702', 'Ana Miron', 'ana miron'],
  ['703', 'Ștefan Țurcanu', 'stefan turcanu'],
  ['704', 'Vera Dorneanu', 'vera dorneanu'],
  ['705', 'Mara Vâlceanu', 'mara valceanu'],
].map(([personId, canonicalName, normalizedName]) => ({ personId, canonicalName, normalizedName }));
const members = [
  ['701', '1:2024:17'],
  ['702', '2:2024:12'],
  ['703', '2:2024:35'],
  ['703', '2:2020:78'],
  ['704', '1:2024:21'],
  ['704', '1:2016:42'],
  ['705', '2:2024:39'],
  ['705', '2:2020:49'],
].map(([personId, mandateKey]) => ({
  personId,
  mandateKey,
  legislature: mandateKey?.split(':')[1],
  fullName: people.find((p) => p.personId === personId)?.canonicalName,
  chamber: mandateKey?.startsWith('1:') === true ? 'senat' : 'camera_deputatilor',
}));
const controls = [
  ['2:2024:35', 'Q51', 'question', 'Biblioteci'],
  ['2:2024:35', 'I52', 'interpellation', 'Drumuri'],
  ['2:2020:78', 'Q31', 'question', 'Irigații'],
  ['1:2024:21', 'Q87', 'question', 'Păduri'],
  ['1:2016:42', 'I19', 'interpellation', 'Poduri'],
].map(([mandateKey, itemKey, controlType, title]) => ({
  mandateKey,
  itemKey,
  controlType,
  title,
  sourceUrl: 'https://example.test/control/' + String(itemKey),
}));
const votes = [
  ['2:2024:35', 'V81', 'pentru'],
  ['2:2024:35', 'V80', 'abtinere'],
  ['2:2020:78', 'V44', 'impotriva'],
  ['1:2016:42', 'V28', 'pentru'],
  ['2:2024:39', 'V105', 'pentru', '2025-05-10'],
  ['2:2020:49', 'V103', 'impotriva', '2022-05-10'],
].map(([key, voteKey, choice, voteDate]) => ({
  key,
  vote: {
    voteKey,
    choice,
    positionStatus: 'confirmed',
    ...(voteDate !== undefined && { voteDate, chamber: 'camera_deputatilor', title: 'Biblioteci' }),
  },
}));
const repo = {
  searchPersonsByName: (q: string, limit: number) =>
    ok(
      q.trim() === ''
        ? []
        : people.filter((p) => p.normalizedName?.includes(q.trim()) === true).slice(0, limit)
    ),
  findPerson: (id: string) => ok(people.find((p) => p.personId === id) ?? null),
  listPersonMandates: (id: string) => ok(members.filter((m) => m.personId === id)),
  findMember: (key: string) => ok(members.find((m) => m.mandateKey === key) ?? null),
  listMemberControlItems: (key: string, { pageSize }: { pageSize: number }) =>
    ok({ rows: controls.filter((c) => c.mandateKey === key).slice(0, pageSize) }),
  listMemberVotes: (key: string, { first }: { first: number }) =>
    ok({
      items: votes
        .filter((v) => v.key === key)
        .slice(0, first)
        .map((v) => v.vote),
    }),
  listMemberSpeeches: () => ok({ rows: [] }),
  listMemberInitiatives: () => ok({ rows: [] }),
};
const tools = makeParliamentMcpTools({
  repo,
  clientBaseUrl: 'https://example.test',
} as unknown as ParliamentMcpDeps).filter(
  (t) => t.name === 'resolve_parliament_filters' || t.name === 'get_parliament_member_activity'
);
const dispatcher = createMcpHttpDispatcher(() => createKernelMcpServer(tools));
const transport = new StdioServerTransport();
let calls = 0;
const handle = async (message: Parameters<NonNullable<typeof transport.onmessage>>[0]) => {
  if (!('method' in message && 'id' in message)) return;
  const call = message.method === 'tools/call';
  const response =
    call && ++calls > 4
      ? {
          jsonrpc: '2.0' as const,
          id: message.id,
          result: { isError: true, content: [{ type: 'text', text: 'Stop' }] },
        }
      : await dispatcher.dispatch(message);
  if (response === null) return;
  if (message.method === 'tools/list') writeFileSync('listed', String(tools.length));
  if (call) {
    const data = (
      response.result as
        | {
            structuredContent?: {
              ok: boolean;
              items?: { value: string }[];
              item?: {
                votes: { voteKey: string; mandateKey?: string }[];
                control: { itemKey: string; sourceUrl: string }[];
                mandates?: { mandateKey: string; link: string }[];
              };
              link?: string;
              query?: unknown;
            };
          }
        | undefined
    )?.structuredContent;
    const label =
      data?.ok !== true
        ? null
        : {
            query: data.query,
            ids: data.items?.map((i) => i.value),
            votes: data.item?.votes.map(({ voteKey, mandateKey }) => ({ voteKey, mandateKey })),
            mandates: data.item?.mandates?.map(({ mandateKey, link }) => ({ mandateKey, link })),
            control: data.item?.control.map(({ itemKey, sourceUrl }) => ({ itemKey, sourceUrl })),
            link: data.link,
          };
    appendFileSync('events.jsonl', JSON.stringify([message.params?.['name'], label]) + '\n');
  }
  await transport.send(response as Parameters<typeof transport.send>[0]);
};
let queue = Promise.resolve();
transport.onmessage = (message) => {
  queue = queue
    .then(() => handle(message))
    .catch(() => {
      process.exitCode = 1;
      return transport.close();
    });
};
await transport.start();
