/** `POST /api/v1/ngos/finder/export`: the route with a fake list and record, and the composed app. */
import fastifyLib, { type FastifyInstance } from 'fastify';
import { err, ok } from 'neverthrow';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { registerCnpMask } from '@/app/cnp-mask.js';
import { HIDDEN_SEARCH_WORD, makeHiddenNames } from '@/common/privacy/hidden-names.js';
import { createTestAuthProvider } from '@/modules/auth/index.js';
import {
  ngoFinderFilterSpec,
  type NgoFinderQuestion,
  type NgoFinderRow,
} from '@/modules/ngos/core/finder.js';
import { makeNgoFinderExportRoutes } from '@/modules/ngos/shell/rest/finder-export-routes.js';
import { databaseError, type FilterInput } from '@/modules/shared/index.js';

import { buildAllSourcesApp } from '../fixtures/all-sources-app.js';

import type { NgoFinderExportRecord } from '@/modules/ngos/core/finder-export.js';

const ROW: NgoFinderRow = {
  id: 'org-7',
  sortNumber: 7,
  registryNumber: '7/A/2001',
  registrationDate: null,
  name: 'ASOCIAȚIA EXEMPLU',
  nameWithheld: false,
  category: 'association',
  status: 'Inregistrat',
  publicUtility: true,
  countyCode: 'CJ',
  county: 'CLUJ',
  locality: 'Huedin',
  cui: '1000001',
  entryCount: 1,
  conflicts: [],
  statementState: 'filed',
  income: [
    { fiscalYear: 2025, amount: '1200', suspected: false, sourceUrl: null, sourceRowNumber: 3 },
  ],
  incomeTrend: null,
  activity: 'active',
  activityReason: null,
  signals: [
    {
      kind: 'tax_registration',
      value: 'tax_active',
      fiscalYear: null,
      asOf: '2026-11-05',
      source: 'tax_office',
      sourceUrl: null,
    },
  ],
  relation: 'group_1',
  outOfFocus: 'mutual_aid',
};
const URL_PATH = '/api/v1/ngos/finder/export';
const { provider, tokens, userIds } = createTestAuthProvider();
const apps: FastifyInstance[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const setup = async (
  options: { total?: number; recordFails?: boolean; hiddenName?: string } = {}
) => {
  const { total = 1, recordFails = false, hiddenName } = options;
  /** What happened, in order. */
  const steps: string[] = [];
  const questions: NgoFinderQuestion[] = [];
  const records: NgoFinderExportRecord[] = [];
  const app = fastifyLib();
  apps.push(app);
  if (hiddenName !== undefined) {
    const names = makeHiddenNames([{ requestNo: '2027-001', name: hiddenName, context: null }]);
    registerCnpMask(app).read = () => ({ ...names, version: '1' });
  }
  await app.register(
    makeNgoFinderExportRoutes({
      authProvider: provider,
      finder: {
        permissions: { hasPermission: ({ userId }) => Promise.resolve(userId === userIds.user1) },
        exports: {
          add: (record) => {
            steps.push('record');
            records.push(record);
            return Promise.resolve(recordFails ? err(databaseError('no')) : ok(undefined));
          },
        },
      },
      repo: {
        page: () => Promise.reject(new Error('not the list')),
        approvedCodes: () => Promise.reject(new Error('not the check')),
        all: (question, limit) => {
          steps.push('read');
          questions.push(question);
          expect(limit).toBe(50_000);
          return Promise.resolve(
            ok({
              totalCount: total,
              outOfFocusCount: 1,
              rows: total > limit || question.hideOutOfFocus ? [] : [ROW],
              loadedYears: [2025, 2024, 2023],
              snapshot: {
                id: 'edition-2',
                sourceDeclaredDate: '2026-11-01',
                importedAt: '2026-11-03T08:00:00Z',
                capturedAt: '2026-11-02T08:00:00Z',
                refreshOverdue: false,
                acceptedAt: null,
                recordCount: 5,
                isCurrent: true,
                sourceUrl: 'https://rnong.just.ro/registru-ong',
                coverageBasis: 'provided_artifact',
                nationalCompleteness: 'unverified',
              },
            })
          );
        },
      },
    }),
    { prefix: '/api/v1/ngos' }
  );
  const send = (payload: unknown, token: string | null = tokens.user1, address = '192.0.2.1') =>
    app.inject({
      method: 'POST',
      url: URL_PATH,
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': address,
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
    });
  return { send, steps, questions, records };
};
const FORBIDDEN = { ok: false, error: 'FORBIDDEN', message: 'Requires a permission.' };

describe('the export of the NGO finder', () => {
  it('records the export before it answers with the file', async () => {
    const { send, steps, questions, records } = await setup();
    const filter: FilterInput = {
      name: { contains: 'Șansă' },
      locality: { contains: 'Huedin' },
      registryNumber: { eq: '1/A/2001' },
      countyCode: { eq: 'CJ' },
      activity: { in: ['active'] },
    };
    const response = await send({ filter, includeNeighbours: true });
    expect(response.statusCode).toBe(200);
    expect(steps).toEqual(['read', 'record']);
    expect(questions).toEqual([
      {
        filter: { ...filter, name: { contains: 'sansa' }, locality: { contains: 'huedin' } },
        includeNeighbours: true,
        hideOutOfFocus: false,
      },
    ]);
    // What was typed freely is recorded only as used.
    expect(records).toEqual([
      {
        userId: userIds.user1,
        filters: {
          name: true,
          locality: true,
          registryNumber: true,
          countyCode: { eq: 'CJ' },
          activity: { in: ['active'] },
          includeNeighbours: true,
        },
        rowCount: 1,
        dataEdition: 'edition-2',
      },
    ]);
    expect(response.headers).toMatchObject({
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="ong-registru-2026-11-02.csv"',
      'cache-control': 'private, no-store',
    });
    expect(response.body.split('\r\n')).toEqual([
      expect.stringMatching(/^\uFEFFNumăr în registru,Data în registru,/u),
      '7/A/2001,,ASOCIAȚIA EXEMPLU,Asociație,Inregistrat,da,CLUJ,Huedin,1000001,,Activă,,da,2025,1200,,,,,,,,,activă,2026-11-05,ajutor reciproc',
      '',
    ]);
  });

  it('puts the notes above the same table when they are asked for', async () => {
    const { send, records } = await setup();
    const filter = { name: { contains: 'Șansă' } };
    const table = (await send({ filter, includeNotes: false })).body.slice(1);
    const { body } = await send({ filter, includeNotes: true });
    expect(body).toMatch(/^\uFEFF# Organizații din Registrul național ONG/u);
    expect(body).toContain('\r\n# Filtre: denumire: Șansă\r\n# Exportat la 20');
    expect(body.endsWith(`\r\n${table}`)).toBe(true);
    expect(records).toHaveLength(2);
    expect(records[1]).toEqual(records[0]);
  });

  it("uses the user's own list for the file, and records only that its filter was used", async () => {
    const { send, questions, records } = await setup();
    const filter = { relation: { in: ['group_1'] } };
    const list = { ownList: [['1000001'], []], ownListLabels: ['membru', 'rețea'] };
    const { body } = await send({ filter, ...list });
    const { ownList } = list;
    expect(questions).toEqual([
      { filter, includeNeighbours: false, hideOutOfFocus: false, ownList },
    ]);
    expect(body).toContain(',Relația cu lista mea,Grup (după tip sau nume)\r\n7/A/2001,');
    expect(body.endsWith(',membru,ajutor reciproc\r\n')).toBe(true);
    await send(list);
    expect(records.map((record) => record.filters)).toEqual([{ relation: true }, {}]);
    expect(JSON.stringify(records)).not.toMatch(/1000001|membru|rețea|group/u);
  });

  it('records the value of a filter only where it has a fixed list', async () => {
    const { send, records } = await setup();
    const fixed = {
      countyCode: { eq: 'B' },
      category: { eq: 'foundation' },
      status: { in: ['Inregistrat', 'In Lichidare', 'Radiat', 'Dizolvata'] },
      publicUtility: { eq: false },
      incomeTrend: { eq: 'rising' },
      activity: { eq: 'active' },
    };
    const typed = {
      name: { contains: 'exemplu' },
      locality: { contains: 'huedin' },
      registryNumber: { eq: '9/A/2001' },
      cui: { eq: '9000009' },
      income: { gte: '9000009' },
      relation: { eq: 'none' },
    };
    const filter = { ...fixed, ...typed };
    // A new filter needs its place in one of the two groups.
    const all = ngoFinderFilterSpec.fields.map((field) => field.name);
    expect(new Set(Object.keys(filter))).toEqual(new Set(all));
    await send({ filter, ownList: [], ownListLabels: [] });
    const used = Object.fromEntries(Object.keys(typed).map((field) => [field, true]));
    expect(records.map((record) => record.filters)).toEqual([{ ...fixed, ...used }]);
    // At the API these three are texts: a word that is not on the list is not recorded.
    const words = { countyCode: { eq: 'Xyz' }, category: { eq: 'Xyz' } };
    await send({ filter: { ...words, status: { in: ['Radiat', 'Xyz'] } } });
    expect(records[1]?.filters).toEqual({ countyCode: true, category: true, status: true });
  });

  it('hides marked rows and their column when asked, and records it', async () => {
    const { send, questions, records } = await setup();
    const { body } = await send({ hideOutOfFocus: true });
    expect(questions).toEqual([{ filter: {}, includeNeighbours: false, hideOutOfFocus: true }]);
    expect(records.map(({ filters }) => filters)).toEqual([{ hideOutOfFocus: true }]);
    expect(body.endsWith(',Starea la ANAF,La data\r\n')).toBe(true);
    expect((await send({})).body).toContain(',Grup (după tip sau nume)\r\n7/A/2001,');
  });

  it('gives no file without a record', async () => {
    const { send } = await setup({ recordFails: true });
    const response = await send({});
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      ok: false,
      error: 'SERVICE_UNAVAILABLE',
      message: 'The export could not be recorded.',
    });
  });

  it("applies the API's general checks of a request body", async () => {
    const { send, questions, steps } = await setup({ hiddenName: 'Exemplescu Hadasa' });
    await send({ filter: { name: { contains: 'hadasa EXEMPLESCU' } } });
    expect(questions).toEqual([
      {
        filter: { name: { contains: HIDDEN_SEARCH_WORD } },
        includeNeighbours: false,
        hideOutOfFocus: false,
      },
    ]);
    steps.length = 0;
    const response = await send({ filter: { name: { contains: '1800101401237' } } });
    expect([response.statusCode, steps]).toEqual([400, []]);
    expect(response.body).not.toContain('1800101401237');
  });

  it('refuses a list that is too long, and records nothing', async () => {
    const { send, records } = await setup({ total: 50_001 });
    const response = await send({});
    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual({
      ok: false,
      error: 'TOO_MANY_ROWS',
      message: 'Too many rows for one file.',
      rowCount: 50_001,
      limit: 50_000,
    });
    expect(records).toEqual([]);
  });

  it('refuses everybody else alike, before the request is looked at', async () => {
    const { send, steps } = await setup();
    for (const token of [null, tokens.user2, tokens.expired, 'garbage'])
      for (const payload of [{}, 'not json', { filter: { cui: { eq: 'x' } } }]) {
        const response = await send(payload, token);
        expect(response.statusCode).toBe(403);
        expect(response.json()).toEqual(FORBIDDEN);
        expect(response.headers['cache-control']).toBe('private, no-store');
      }
    expect(steps).toEqual([]);
  });

  it('refuses a wrong request without reading', async () => {
    const { send, steps } = await setup();
    for (const [payload, message] of [
      [{ filter: { cui: { eq: 'x' } } }, 'cui must have 2 to 10 digits'],
      [{ includeNeighbours: true }, 'includeNeighbours needs countyCode'],
      [{ filter: { colour: { eq: 'red' } } }, 'The request is not valid.'],
      [{ filter: { activity: { eq: 'sleeping' } } }, 'The request is not valid.'],
      [{ includeNotes: 'yes' }, 'The request is not valid.'],
      [{ ownList: [['1000001']] }, 'The request is not valid.'],
      [{ ownListLabels: ['membru'] }, 'The request is not valid.'],
      [{ ownList: [['1000001']], ownListLabels: ['a', 'b'] }, 'The request is not valid.'],
      [{ ownList: [['1000001']], ownListLabels: [''] }, 'The request is not valid.'],
      [{ ownList: [['1000001']], ownListLabels: ['x'.repeat(41)] }, 'The request is not valid.'],
      [{ ownList: [['x']], ownListLabels: ['membru'] }, 'ownList is not valid'],
      [{ filter: { relation: { eq: 'none' } } }, 'relation needs ownList'],
      ['[]', 'The request is not valid.'],
    ] as const) {
      const response = await send(payload);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ ok: false, error: 'INVALID_INPUT', message });
    }
    expect(steps).toEqual([]);
  });

  it('stops a caller who asks for many files', async () => {
    const { send, records } = await setup();
    const statuses = [];
    for (let n = 0; n < 6; n++) statuses.push((await send({})).statusCode);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    expect(records).toHaveLength(5);
    expect((await send({}, tokens.user1, '192.0.2.2')).statusCode).toBe(200);
  });

  it('is open in the composed app for a user with the permission', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        Response.json({ id: userIds.user1, private_metadata: { permissions: ['ngos:advanced'] } })
      )
    );
    const app = await buildAllSourcesApp(true, undefined, {
      NGO_FINDER_ENABLED: 'true',
      CLERK_SECRET_KEY: 'sk_test_none',
    });
    apps.push(app);
    const response = await app.inject({
      method: 'POST',
      url: URL_PATH,
      headers: { authorization: `Bearer ${tokens.user1}` },
      payload: { filter: { cui: { eq: 'x' } } },
    });
    expect([response.statusCode, response.json<{ message: string }>().message]).toEqual([
      400,
      'cui must have 2 to 10 digits',
    ]);
  });

  it('refuses alike in the composed app, whether the finder is on or off', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('no route')));
    for (const NGO_FINDER_ENABLED of ['true', undefined]) {
      const settings = { NGO_FINDER_ENABLED, CLERK_SECRET_KEY: 'sk_test_none' };
      const app = await buildAllSourcesApp(true, undefined, settings);
      apps.push(app);
      const response = await app.inject({
        method: 'POST',
        url: URL_PATH,
        headers: { authorization: `Bearer ${tokens.user1}`, origin: 'http://localhost:3000' },
        payload: {},
      });
      expect([response.statusCode, response.json()]).toEqual([403, FORBIDDEN]);
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.headers['access-control-expose-headers']).toContain('content-disposition');
    }
  });
});
