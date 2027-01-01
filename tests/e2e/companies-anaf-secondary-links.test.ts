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
      identity_observations integer default 1, primary key(edition_id, cui)
    );
    create table companies_v2.fiscal_status (cui text primary key, privacy_class text not null);
    create table core.person_codes (code text primary key);
    create table companies_v2.onrc_identity_observations (edition_id bigint, cui text, legal_form_token text);
    create function companies_v2.onrc_display_text(value text) returns text language sql immutable
      as $$ select nullif(btrim(value), '') $$;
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
      (1,'91500263',null,'legal_form_multiple_values','unresolved','public',2), (3,'91500263','SRL',null,'eligible','public',1),
      (1,'91500271',null,'legal_form_unresolved','unresolved','public',2),
      (3,'91500280','SRL',null,'eligible','restricted',1),
      (1,'91500298',null,'legal_form_multiple_values','unresolved','public',2);
    insert into core.organizations values ('91500298','company','public'), ('91500336','company','public'),
      ('91500360','company','public');
    insert into core.person_codes values ('91500352'), ('91500360');
    insert into companies_v2.fiscal_status values
      ('91500000','public'), ('91500018','public'), ('91500344','public'),
      ('91500352','public'), ('91500360','public'),
      ('91500310','restricted'), ('91500328','personal_moderate'), ('91500336','restricted');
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
        '91500263','91500271','91500280','91500310','91500328','91500352'
      ]) code;
    insert into companies_v2.anaf_secondary_links(effective_date,branch_cui,parent_cui,taxpayer_class)
      select '2025-07-01', child, central, 'large' from (values
        ('91500204','91500069'), ('91500212','91500077'), ('91500220','91500085'),
        ('91500239','91500034'), ('91500247','91500255'), ('91500301','91500298'),
        ('91500344','91500336'), ('91500379','91500360')
      ) as pairs(child, central);
  `.execute(db);
});

describe('ANAF links on PostgreSQL', () => {
  it('shows a conflict of legal-person forms alone, in both roles and any edition', async ({
    skip,
  }) => {
    if (!dockerAvailable) skip();
    const db = getTestClients().budgetDb;
    const date = '2023-01-01';
    const code = (n: number) => String(91600000 + n);
    // Each case: the forms recorded in one edition, the profile's own count of them, and whether the link shows.
    const cases: [forms: (string | null)[], recorded: number, reason: string, shown: boolean][] = [
      [['SA', 'SRL'], 2, 'legal_form_multiple_values', true],
      [['RA', ' SA ', 'RA'], 3, 'legal_form_multiple_values', true],
      [['PF', 'SRL'], 2, 'legal_form_multiple_values', false],
      [['PF', 'PFA'], 2, 'legal_form_multiple_values', false],
      [['N/A', 'SRL'], 2, 'legal_form_multiple_values', false],
      [[null, 'SRL', 'SA'], 3, 'legal_form_multiple_values', false],
      [['SA', 'SRL'], 3, 'legal_form_multiple_values', false],
      [[], 2, 'legal_form_multiple_values', false],
      [['SA', 'SRL'], 2, 'legal_form_unresolved', false],
    ];
    for (const [i, [forms, recorded, reason]] of cases.entries()) {
      // Odd codes carry the conflict as a branch, even ones as a parent; edition 1 or the later 3.
      for (const conflict of [code(i * 10 + 1), code(i * 10 + 2)]) {
        const edition = i % 2 === 0 ? 1 : 3;
        await sql`insert into companies_v2.onrc_edition_profiles
          values (${edition}, ${conflict}, null, ${reason}, 'unresolved', 'public', ${recorded})`.execute(
          db
        );
        for (const form of forms) {
          await sql`insert into companies_v2.onrc_identity_observations values (${edition}, ${conflict}, ${form})`.execute(
            db
          );
        }
      }
      await sql`insert into core.organizations values (${code(i * 10 + 2)}, 'company', 'public')`.execute(
        db
      );
      await sql`insert into companies_v2.anaf_secondary_links(effective_date, branch_cui, parent_cui, taxpayer_class)
        values (${date}, ${code(i * 10 + 1)}, ${parent}, 'large'), (${date}, ${code(i * 10 + 3)}, ${code(i * 10 + 2)}, 'large')`.execute(
        db
      );
    }
    try {
      for (const [i, [forms, , , shown]] of cases.entries()) {
        const label = JSON.stringify(forms);
        const branchSide = await lookup(code(i * 10 + 1), { effectiveDate: date });
        expect(branchSide.asSecondary.length, `branch ${label}`).toBe(shown ? 1 : 0);
        const parentSide = await lookup(code(i * 10 + 2), { effectiveDate: date });
        expect(parentSide.asCentral.visibleObservationCount, `parent ${label}`).toBe(shown ? 1 : 0);
      }
      const all = await lookup(parent, { effectiveDate: date });
      expect(all.asCentral.visibleObservationCount).toBe(cases.filter((c) => c[3]).length);
    } finally {
      await sql`delete from companies_v2.anaf_secondary_links where effective_date = ${date}`.execute(
        db
      );
      await sql`delete from companies_v2.onrc_edition_profiles where cui like '916%'`.execute(db);
      await sql`delete from companies_v2.onrc_identity_observations`.execute(db);
      await sql`delete from core.organizations where cui like '916%'`.execute(db);
    }
  });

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

  it('hides restricted links, private endpoints, non-public tax rows, listed codes, person forms, withdrawals and invalid parents from either direction', async ({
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
      '91500310',
      '91500328',
      '91500344',
      '91500352',
      '91500379',
    ]) {
      expect((await lookup(code)).asSecondary, code).toEqual([]);
    }
    for (const code of [
      '91500069',
      '91500077',
      '91500085',
      '91500034',
      '91500255',
      '91500298',
      '91500336',
      '91500360',
    ]) {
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

  it('fails closed when a check cannot be read, even for an uncovered date', async ({ skip }) => {
    if (!dockerAvailable) skip();
    const db = getTestClients().budgetDb;
    for (const [schema, table] of [
      ['companies_v2', 'onrc_editions'],
      ['companies_v2', 'fiscal_status'],
      ['core', 'person_codes'],
    ] as const) {
      await sql`alter table ${sql.id(schema, table)} rename to unavailable`.execute(db);
      try {
        for (const effectiveDate of [null, '2025-06-30']) {
          const result = await lookupAnafSecondaryLinks(read, { cui: parent, effectiveDate });
          expect(result._unsafeUnwrapErr().type, table).toBe('ServiceUnavailable');
        }
      } finally {
        await sql`alter table ${sql.id(schema, 'unavailable')} rename to ${sql.id(table)}`.execute(
          db
        );
      }
    }
  });
});
