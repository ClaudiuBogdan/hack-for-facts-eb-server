/**
 * PROC-7MR1: every contract-award answer says up to which day the awards were read from the portal
 * (`awardsAsOf`). `dataAsOf` is the release's stamp, which moves with every write: it tells whether
 * two answers belong together and is never the date of the awards.
 */
import fastifyLib, { type FastifyInstance } from 'fastify';
import { ok } from 'neverthrow';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { makeGraphQLPlugin } from '@/infra/graphql/index.js';
import {
  caRecordsTypeDefs,
  makeCaRecordsResolvers,
} from '@/modules/procurement/shell/graphql/ca-records-schema.js';
import { makeCaRecordsMcpTools } from '@/modules/procurement/shell/mcp/ca-records-tools.js';
import { makeCaRecordsRestPlugin } from '@/modules/procurement/shell/rest/ca-records-routes.js';
import {
  baseTypeDefs,
  kernelToolInputSchema,
  mergeGraphqlSlices,
  scalarResolvers,
} from '@/modules/shared/index.js';

import type { CaRecordsReader } from '@/modules/procurement/core/ca-records-ports.js';
import type { CaRecordsDeps } from '@/modules/procurement/core/ca-records-usecases.js';
import type { CaRecordRow } from '@/modules/procurement/core/ca-records.js';

const STAMP = '2026-12-27T06:26:06.000000Z';
const AWARDS = '2026-11-28';
const CODE = '14399840';
const KEY = { sourceName: 'seap', matchId: 'ca:1001:1' };
const RECORD_ID = 'seap:ca:1001:1';
const COUNTS = { recordCount: 1, valuedCount: 1, identityReviewCount: 0, undatedCount: 0 };
const RECORD: CaRecordRow = {
  ...KEY,
  contractKind: 'call_off',
  valueKind: 'awarded',
  additive: true,
  status: 'awarded',
  caHeadStatus: 'confirmed',
  amountLei: '10.00',
  nativeAmount: '10.00',
  currency: 'RON',
  fxSource: 'native_ron',
  vatBasis: 'unknown',
  amountOrigin: 'contract_view',
  flags: [],
  changeLei: null,
  changePublicationDay: null,
  awardDay: '2024-01-02',
  publicationDay: '2024-01-03',
  buyerCode: null,
  buyerPerson: null,
  buyerNameMasked: null,
  buyerCountyCode: null,
  buyerSiruta: null,
  buyerRegion: null,
  cpvCode: null,
  cpvDivision: null,
  cpvGroup: null,
  cpvClass: null,
  procedureId: null,
  noticeNo: null,
  title: 'Furnizare hartie',
  sourceUrl: null,
  winnerCount: 1,
  lotCount: 0,
  offersReceived: 4,
};

const answer = <T>(value: T) => Promise.resolve(ok(value));
const reader: CaRecordsReader = {
  dataAsOf: () => answer(STAMP),
  namesReadable: () => true,
  releaseReadable: () => true,
  publishedFloor: () => null,
  buyerCounts: () => answer(COUNTS),
  buyerKeys: () => answer([KEY]),
  awardDayOf: () => answer({ awardDay: RECORD.awardDay }),
  recordsByKeys: () => answer([RECORD]),
  winnersByKeys: () =>
    answer([
      {
        ...KEY,
        winnerOrder: 1,
        fiscalCode: CODE,
        supplierDisclosed: true,
        naming: { kind: 'company', name: 'ALFA SRL', source: 'view' },
      },
    ]),
  lotsOf: () => answer([]),
  currentKeyOf: () => answer(null),
  currentKeysOf: () => answer(new Map()),
  buyerProbe: () => answer({ person: false, maskedName: null }),
  winnerGate: () =>
    answer({
      disclosed: true,
      naming: { kind: 'company', name: 'ALFA SRL', source: 'view' },
      viewNamed: true,
    }),
  winnerKeys: () => answer({ keys: [KEY], allDisclosed: true, anyDisclosed: true }),
  keySetCounts: () => answer(COUNTS),
  keySetPage: () => answer([KEY]),
  buyerRegistryNames: () => answer(new Map([[CODE, 'COMUNA EXEMPLU']])),
  buyerPortalNames: () => answer(new Map()),
};
const deps: CaRecordsDeps = { repo: { enabled: true, snapshot: (read) => read(reader) } };

const PREFIX = '/api/v1/procurement/contract-awards';
let app: FastifyInstance;
beforeAll(async () => {
  app = fastifyLib({ logger: false });
  await app.register(
    makeGraphQLPlugin({
      schema: [
        mergeGraphqlSlices(baseTypeDefs, [{ source: 'procurement', typeDefs: caRecordsTypeDefs }])
          .typeDefs,
      ],
      resolvers: [{ ...scalarResolvers, ...makeCaRecordsResolvers(deps) }],
      isProduction: false,
      enableGraphiQL: false,
    })
  );
  await app.register(makeCaRecordsRestPlugin(deps), { prefix: PREFIX });
  await app.ready();
});
afterAll(() => app.close());

describe('the day the served awards were read', () => {
  it('stands beside the stamp on every GraphQL answer', async () => {
    const fields = 'dataAsOf awardsAsOf';
    const res = await app.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `{
          a: procurementContractAwardSummary(buyerFiscalCode: "${CODE}") { ${fields} }
          b: procurementContractAwards(buyerFiscalCode: "${CODE}") { ${fields} }
          c: procurementContractAwardWinnerSummary(winnerFiscalCode: "${CODE}") { ${fields} }
          d: procurementContractAwardsByWinner(winnerFiscalCode: "${CODE}") { ${fields} }
          e: procurementContractAward(recordId: "${RECORD_ID}") { ${fields} }
        }`,
      },
    });
    const { data } = res.json<{ data: Record<string, unknown> }>();
    expect(Object.keys(data)).toHaveLength(5);
    for (const [name, value] of Object.entries(data))
      expect(value, name).toEqual({ dataAsOf: STAMP, awardsAsOf: AWARDS });
  });

  it.each([
    `/buyer-summary?buyerFiscalCode=${CODE}`,
    `/records?buyerFiscalCode=${CODE}`,
    `/winner-summary?winnerFiscalCode=${CODE}`,
    `/winner-records?winnerFiscalCode=${CODE}`,
    `/records/lookup?recordId=${RECORD_ID}`,
  ])('stands in the meta of REST %s, and nowhere else', async (path) => {
    const body = (await app.inject(`${PREFIX}${path}`)).json<{ data: unknown; meta: unknown }>();
    expect(body.meta).toMatchObject({ dataAsOf: STAMP, awardsAsOf: AWARDS });
    expect(JSON.stringify(body.data)).not.toContain('awardsAsOf');
  });

  it('is the date that every tool names in its sentence, after the window asked for', async () => {
    const year = { from: '2024-01-01', to: '2024-12-31' };
    const asked: Record<string, Record<string, unknown>> = {
      get_procurement_contract_award_summary: { buyerFiscalCode: CODE, ...year },
      list_procurement_contract_awards: { buyerFiscalCode: CODE, ...year },
      get_procurement_contract_award_winner_summary: { winnerFiscalCode: CODE, ...year },
      list_procurement_contract_awards_by_winner: { winnerFiscalCode: CODE, ...year },
      get_procurement_contract_award: { recordId: RECORD_ID },
    };
    const tools = makeCaRecordsMcpTools(deps);
    expect(tools.map((tool) => tool.name).sort()).toEqual(Object.keys(asked).sort());
    for (const tool of tools) {
      const args = asked[tool.name] ?? {};
      expect(kernelToolInputSchema(tool).safeParse(args).success, tool.name).toBe(true);
      const output = await tool.handler(args);
      expect(output, tool.name).toMatchObject({
        ok: true,
        meta: { dataAsOf: STAMP, awardsAsOf: AWARDS },
      });
      if ('from' in args)
        expect(output.summary, tool.name).toContain('from 2024-01-01 to 2024-12-31');
      expect(output.summary, tool.name).toContain(`Awards as of ${AWARDS}.`);
      expect(output.summary, tool.name).not.toContain('2026-12-27');
    }
  });
});

describe('the number of offers of a call-off', () => {
  it('is the same, with its note, in GraphQL, REST and the tool', async () => {
    const offers = { offersReceived: 4, offersReceivedNote: 'often_framework_number' };
    const res = await app.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `{ a: procurementContractAward(recordId: "${RECORD_ID}") {
          record { offersReceived offersReceivedNote } } }`,
      },
    });
    expect(res.json()).toEqual({ data: { a: { record: offers } } });
    const rest = await app.inject(`${PREFIX}/records/lookup?recordId=${RECORD_ID}`);
    expect(rest.json()).toMatchObject({ data: { record: offers } });
    const tool = makeCaRecordsMcpTools(deps).find(
      ({ name }) => name === 'get_procurement_contract_award'
    );
    expect(await tool?.handler({ recordId: RECORD_ID })).toMatchObject({
      item: { record: offers },
    });
  });
});
