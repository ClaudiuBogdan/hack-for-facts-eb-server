import { buildSchema, GraphQLError } from 'graphql';
import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { searchWords } from '@/modules/court-audits/core/search.js';
import { listCourtAuditReports } from '@/modules/court-audits/core/usecases.js';
import {
  courtAuditTypeDefs,
  makeCourtAuditResolvers,
} from '@/modules/court-audits/shell/graphql/schema.js';
import {
  makeCourtAuditRepo,
  mapReport,
} from '@/modules/court-audits/shell/repo/court-audit-repo.js';
import { serviceUnavailable, type ProdDatabase } from '@/modules/shared/index.js';

import type {
  CourtAuditReportRequest,
  CourtAuditRepository,
} from '@/modules/court-audits/core/types.js';
import type { PublicAuditReportRow } from '@/modules/court-audits/shell/db/schema.js';
import type { Kysely } from 'kysely';

// Every body, number and title here is invented.
const ROW: PublicAuditReportRow = {
  report_id: 21,
  is_follow_up: true,
  audit_type: 'compliance',
  report_number: '7',
  report_date: '2024-02-09',
  date_kind: 'follow_up',
  followed_report_number: '5',
  followed_report_date: '2021-05-03',
  title: 'Raport follow-up, UATC Lunca',
  audited_body: 'UATC Lunca',
  county: 'Valea',
  entity_cui: '1001',
  entity_name: 'COMUNA LUNCA',
  documents: [{ role: 'main_report', url: 'https://www.curteadeconturi.ro/f/21.pdf' }],
  source_url: 'https://www.curteadeconturi.ro/rapoarte-audit/21/',
  catalogue_read_on: null,
};

const fake = () => {
  const calls: CourtAuditReportRequest[] = [];
  const repo: CourtAuditRepository = {
    list: (request) => {
      calls.push(request);
      const { page, pageSize } = request;
      return Promise.resolve(
        ok({
          items: [mapReport(ROW)],
          page,
          pageSize,
          total: 1,
          counts: { all: 1, financial: 0, compliance: 0, performance: 0, other: 0, followUp: 1 },
          catalogueReadOn: '2026-06-25',
        })
      );
    },
  };
  return { repo, calls };
};

const BAD_SEARCHES = ['', 'a', '%%', 'ș ', '№', '™', 'x'.repeat(101)].map((contains) => ({
  filter: { q: { contains } },
}));

describe('court audits', () => {
  it('maps a row of the view, and refuses a value it does not know', () => {
    expect(mapReport(ROW)).toMatchObject({
      id: '21',
      auditType: 'compliance',
      entityName: 'COMUNA LUNCA',
      date: '2024-02-09',
      dateKind: 'follow_up',
      documents: [{ role: 'main_report' }],
    });
    expect(() => mapReport({ ...ROW, audit_type: 'new' })).toThrow('Unexpected value');
    expect(() => mapReport({ ...ROW, documents: [{ role: 'text' }] })).toThrow(
      'Unexpected documents'
    );
  });

  it('reads a question as words of a to z and digits, and keeps no other sign of it', () => {
    expect(searchWords('Primăria  Comunei „Lunca de Jos"')).toEqual([
      'primaria',
      'comunei',
      'lunca',
      'jos',
    ]);
    expect(searchWords('S.C. Apă-Canal SECTORUL1')).toEqual([
      'sc',
      'apa',
      'canal',
      'sectorul',
      '1',
    ]);
    expect(searchWords("100%_\\ ' or .* spital Spital")).toEqual(['100', 'or', 'spital']);
    expect(searchWords('Școala_A.I. Cuza, Őrkő')).toEqual(['scoala', 'ai', 'cuza', 'orko']);
    expect(searchWords('A.I.Cuza S.C.Apa')).toEqual(['ai', 'cuza', 'sc', 'apa']);
    expect(searchWords('de la')).toEqual(['de', 'la']);
    expect(searchWords(' %_ ')).toEqual([]);
  });

  it('checks the page, the year and the search before it reads', async () => {
    const { repo, calls } = fake();
    const list = (request: Partial<CourtAuditReportRequest>) =>
      listCourtAuditReports(repo, { filter: {}, page: 1, pageSize: 20, ...request });
    for (const bad of [
      { page: 0 },
      { pageSize: 101 },
      { filter: { year: { eq: 99 } } },
      ...BAD_SEARCHES,
    ])
      expect((await list(bad)).isErr()).toBe(true);
    expect(calls).toEqual([]);
    expect((await list({ filter: { year: { eq: 2024 } } })).isOk()).toBe(true);
    expect((await list({ filter: { q: { contains: 'Iași' } } })).isOk()).toBe(true);
    // A sign outside the basic plane counts as one.
    expect((await list({ filter: { q: { contains: `${'x'.repeat(99)}😀` } } })).isOk()).toBe(true);
  });

  it('declares valid SDL and passes only real filters on', async () => {
    expect(() =>
      buildSchema(
        `scalar CUI scalar Date type Query { a: Int }\n${courtAuditTypeDefs.replace('extend type Query', 'type Other')}`
      )
    ).not.toThrow();
    const { repo, calls } = fake();
    const page = await makeCourtAuditResolvers(repo).Query.courtAuditReports(null, {
      filter: { entityCui: { eq: '1001' }, county: null, year: { eq: null } },
      page: null,
    });
    expect(calls).toEqual([{ filter: { entityCui: { eq: '1001' } }, page: 1, pageSize: 20 }]);
    expect(page).toMatchObject({ total: 1, catalogueReadOn: '2026-06-25' });
  });

  it('says that the reports are not here yet, or that the read took too long', async () => {
    const failsWith = async (code: string) => {
      const db = {
        transaction: () => ({
          setIsolationLevel: () => ({
            execute: () => Promise.reject(Object.assign(new Error('x'), { code })),
          }),
        }),
      } as unknown as Kysely<ProdDatabase>;
      const read = await makeCourtAuditRepo(db).list({ filter: {}, page: 1, pageSize: 20 });
      return read._unsafeUnwrapErr().type;
    };
    expect(await Promise.all(['42P01', '57014', 'XX000'].map(failsWith))).toEqual([
      'ServiceUnavailable',
      'Timeout',
      'Database',
    ]);
    const failing: CourtAuditRepository = {
      list: () => Promise.resolve(err(serviceUnavailable('not yet'))),
    };
    await expect(
      makeCourtAuditResolvers(failing).Query.courtAuditReports(null, {})
    ).rejects.toThrow(GraphQLError);
  });
});
