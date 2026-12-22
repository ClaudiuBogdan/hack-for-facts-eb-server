import { sql, type Kysely } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  lookupAnafSecondaryLinks,
  type AnafSecondaryArgs,
  type AnafSecondaryReader,
} from '@/modules/companies/core/anaf-secondary-links.js';
import { makeAnafSecondaryReader } from '@/modules/companies/shell/repo/anaf-secondary-links.js';

import { dockerAvailable } from './setup.js';
import { getTestClients } from '../infra/test-db.js';

import type { ProdDatabase } from '@/modules/shared/index.js';

const parent = '91500000';
const branch = '91500018';
const institution = '91500026';
const large = { effectiveDate: '2025-07-01', taxpayerClass: 'LARGE' };
const medium = { effectiveDate: '2025-01-01', taxpayerClass: 'MEDIUM' };
let read: AnafSecondaryReader;

const lookup = async (cui: string, args: Omit<AnafSecondaryArgs, 'cui'> = {}) =>
  (await lookupAnafSecondaryLinks(read, { cui, ...args }))._unsafeUnwrap();

beforeAll(async () => {
  if (!dockerAvailable) {
    if (process.env['TEST_E2E_REQUIRED'] === '1') throw new Error('Disposable PostgreSQL required');
    return;
  }
  // The e2e harness created this database for this suite. There is no publication or company profile view.
  const db = getTestClients().budgetDb;
  read = makeAnafSecondaryReader(db as unknown as Kysely<ProdDatabase>);
  await sql`
    create schema core;
    create schema companies_v2;
    create table core.organizations (cui text primary key, kind text, privacy_class text);
    create table companies_v2.onrc_editions (edition_id bigint primary key, public_access_enabled boolean);
    create table companies_v2.onrc_edition_profiles (
      edition_id bigint references companies_v2.onrc_editions, cui text, legal_form text, eligibility_reason text,
      legal_person_eligibility text default 'eligible', privacy_class text default 'public',
      primary key(edition_id, cui)
    );
    create table companies_v2.anaf_secondary_links (
      effective_date date, branch_cui text, parent_cui text, taxpayer_class text, privacy_class text default 'public',
      source_url text default 'https://static.anaf.ro/list.pdf', file_sha256 text default repeat('a',64),
      page integer default 3, ordinal integer default 47, primary key(effective_date, branch_cui)
    );
    insert into core.organizations values
      ('91500000','company','public'), ('91500026','public_entity','public'),
      ('91500034','unknown','public'), ('91500042','company','public'),
      ('91500050','company','restricted'), ('91500069','company','personal_moderate'),
      ('91500077','company','public'), ('91500085','company','public'),
      ('91500093','company','public'), ('91500107','company',null);
    insert into companies_v2.onrc_editions values (1,true), (2,false), (3,true);
    insert into companies_v2.onrc_edition_profiles values
      (1,'91500077','PF',null), (3,'91500077','SRL',null),
      (1,'91500115','PFA',null), (3,'91500115','SRL',null),
      (2,'91500085','SRL',null), (2,'91500123','SRL',null),
      (1,'91500131','II',null), (1,'91500140','AF',null), (1,'91500158','IF',null),
      (1,'91500166',null,'natural_person_form');
    insert into companies_v2.onrc_edition_profiles values
      (1,'91500263',null,'legal_form_multiple_values','unresolved','public'), (3,'91500263','SRL',null,'eligible','public'),
      (1,'91500271',null,'legal_form_unresolved','unresolved','public'),
      (3,'91500280','SRL',null,'eligible','restricted'),
      (1,'91500298',null,'legal_form_multiple_values','unresolved','public');
    insert into core.organizations values ('91500298','company','public');
    insert into companies_v2.anaf_secondary_links(effective_date,branch_cui,parent_cui,taxpayer_class) values
      ('2025-07-01','91500018','91500000','large'),
      ('2025-07-01','91500034','91500000','large'),
      ('2025-07-01','91500042','91500000','large'),
      ('2025-01-01','91500018','91500026','medium'),
      ('2025-01-01','91500000','91500026','medium'),
      ('2025-01-01','91500093','91500000','medium'),
      ('2025-01-01','91500174','91500000','large'),
      ('2024-01-01','91500182','91500000','medium');
    insert into companies_v2.anaf_secondary_links(effective_date,branch_cui,parent_cui,taxpayer_class,privacy_class)
      values ('2025-07-01','91500190','91500000','large','restricted');
    insert into companies_v2.anaf_secondary_links(effective_date,branch_cui,parent_cui,taxpayer_class)
      select '2025-07-01', code, '91500000', 'large' from unnest(array[
        '91500050','91500107','91500115','91500123','91500131','91500140','91500158','91500166',
        '91500263','91500271','91500280'
      ]) code;
    insert into companies_v2.anaf_secondary_links(effective_date,branch_cui,parent_cui,taxpayer_class)
      select '2025-07-01', child, central, 'large' from (values
        ('91500204','91500069'), ('91500212','91500077'), ('91500220','91500085'),
        ('91500239','91500034'), ('91500247','91500255'), ('91500301','91500298')
      ) as pairs(child, central);
  `.execute(db);
});

describe('ANAF links on PostgreSQL', () => {
  it('keeps both roles, counts before paging and crosses the date boundary without gaps', async ({
    skip,
  }) => {
    if (!dockerAvailable) skip();
    const seen: string[] = [];
    let after: string | null = null;
    for (const hasNextPage of [true, true, false]) {
      const result = await lookup(parent, { first: hasNextPage && after === null ? 2 : 1, after });
      expect(result.selectedEditions).toEqual([large, medium]);
      expect(result.asSecondary.map((l) => l.parentCui)).toEqual([institution]);
      expect(result.asCentral.visibleObservationCount).toBe(4);
      expect(result.asCentral.pageInfo.hasNextPage).toBe(hasNextPage);
      seen.push(...result.asCentral.edges.map((e) => e.node.branchCui));
      after = result.asCentral.pageInfo.endCursor;
      expect(after).toEqual(result.asCentral.edges.at(-1)?.cursor);
    }
    expect(seen).toEqual([branch, '91500034', '91500042', '91500093']);
    const end = await lookup(parent, { after });
    expect(end.asCentral).toEqual({
      visibleObservationCount: 4,
      edges: [],
      pageInfo: { hasNextPage: false, endCursor: null },
    });
  });

  it('admits a branch without a directory row and its distinct public-entity observation', async ({
    skip,
  }) => {
    if (!dockerAvailable) skip();
    const result = await lookup(branch);
    const pdf = {
      sourceUrl: 'https://static.anaf.ro/list.pdf',
      fileSha256: 'a'.repeat(64),
      page: 3,
      fileOrdinal: 47,
    };
    expect(result.asSecondary).toEqual([
      { branchCui: branch, parentCui: parent, edition: large, pdf },
      { branchCui: branch, parentCui: institution, edition: medium, pdf },
    ]);
    expect((await lookup(institution)).asCentral.visibleObservationCount).toBe(2);
  });

  it('selects by catalogue before code, with exact, uncovered and omitted codes', async ({
    skip,
  }) => {
    if (!dockerAvailable) skip();
    const exact = await lookup(parent, { effectiveDate: large.effectiveDate });
    expect(exact.availableEditions).toEqual([
      large,
      { ...large, effectiveDate: medium.effectiveDate },
      medium,
      { ...medium, effectiveDate: '2024-01-01' },
    ]);
    expect(exact.selectedEditions).toEqual([large]);
    expect(exact.asCentral.visibleObservationCount).toBe(3);
    const unknown = await lookup(parent, { effectiveDate: '2025-06-30' });
    expect(unknown.availableEditions).toEqual(exact.availableEditions);
    expect(unknown.selectedEditions).toEqual([]);
    expect(unknown.asCentral.visibleObservationCount).toBe(0);
    expect((await lookup('91500174')).asSecondary).toEqual([]);
    expect((await lookup('91500182')).asSecondary).toEqual([]);
    const january = await lookup(parent, { effectiveDate: medium.effectiveDate });
    expect(january.asCentral.edges.map((e) => e.node.branchCui)).toEqual(['91500174', '91500093']);
  });

  it('hides restricted links, private endpoints, person forms, withdrawals and invalid parents from either direction', async ({
    skip,
  }) => {
    if (!dockerAvailable) skip();
    for (const code of [
      '91500190',
      '91500050',
      '91500107',
      '91500115',
      '91500123',
      '91500131',
      '91500140',
      '91500158',
      '91500166',
      '91500204',
      '91500212',
      '91500220',
      '91500239',
      '91500247',
      '91500263',
      '91500271',
      '91500280',
      '91500301',
    ]) {
      expect((await lookup(code)).asSecondary, code).toEqual([]);
    }
    for (const code of ['91500069', '91500077', '91500085', '91500034', '91500255', '91500298']) {
      expect((await lookup(code)).asCentral.visibleObservationCount, code).toBe(0);
    }
  });

  it('rejects a cursor from another lookup and pages on from a row hidden meanwhile', async ({
    skip,
  }) => {
    if (!dockerAvailable) skip();
    const after = (await lookup(parent, { first: 1 })).asCentral.pageInfo.endCursor;
    for (const args of [
      { cui: institution, after },
      { cui: parent, effectiveDate: large.effectiveDate, after },
      { cui: parent, after: 'bad' },
    ]) {
      expect((await lookupAnafSecondaryLinks(read, args))._unsafeUnwrapErr().type).toBe(
        'InvalidInput'
      );
    }
    const db = getTestClients().budgetDb;
    await sql`insert into companies_v2.onrc_edition_profiles values (2, ${branch}, 'SRL', null)`.execute(
      db
    );
    try {
      const next = await lookup(parent, { after });
      expect(next.asCentral.visibleObservationCount).toBe(3);
      expect(next.asCentral.edges.map((e) => e.node.branchCui)).toEqual([
        '91500034',
        '91500042',
        '91500093',
      ]);
    } finally {
      await sql`delete from companies_v2.onrc_edition_profiles where cui = ${branch}`.execute(db);
    }
  });

  it('fails closed when the withdrawal check cannot be read, even for an uncovered date', async ({
    skip,
  }) => {
    if (!dockerAvailable) skip();
    const db = getTestClients().budgetDb;
    await sql`alter table companies_v2.onrc_editions rename to unavailable`.execute(db);
    try {
      for (const effectiveDate of [null, '2025-06-30']) {
        const result = await lookupAnafSecondaryLinks(read, { cui: parent, effectiveDate });
        expect(result._unsafeUnwrapErr().type).toBe('ServiceUnavailable');
      }
    } finally {
      await sql`alter table companies_v2.unavailable rename to onrc_editions`.execute(db);
    }
  });
});
