/**
 * Guard for site-wide D6 on the kernel paths nothing calls yet: the per-flow
 * list, the counterparty network and the shared document view. The kernel
 * builds them ONLY through `makeDisclosedReadRepos`, so this drives that
 * function over a capturing database that answers every read with
 * direct-acquisition rows. With D6 enforced, no such row reaches the caller
 * and the flow SQL excludes the flow type; with it off, the documents change,
 * the flows do not: that kind never comes from the flow table.
 * Wiring one of these into a surface later cannot bypass D6 without breaking
 * this test.
 */
import { describe, expect, it } from 'vitest';

import { makeDisclosedReadRepos } from '@/modules/shared/shell/repo/supplier-disclosure-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

const PERSON = 'SECRET POPESCU ION PFA';

const flowRow = {
  flow_id: '1',
  flow_type: 'direct_acquisition',
  source_id: 'da:1',
  source_ref: null,
  payer_cui: '4305857',
  payer_name: 'COMUNA EXEMPLU',
  payer_org_id: null,
  payee_cui: '30254716',
  payee_name: PERSON,
  payee_org_id: null,
  amount_ron: '100.00',
  currency: 'RON',
  flow_date: '2025-06-02',
  flow_year: 2025,
};

const docRow = {
  doc_id: 'procurement_direct_acquisition:1',
  doc_type: 'procurement_direct_acquisition',
  title: PERSON,
  body: PERSON,
  cuis: ['30254716'],
  visibility: 'public',
  privacy_class: 'public',
};

const build = (enforced: boolean) => {
  const captured: CapturedQuery[] = [];
  const db = makeCapturingDb(captured, {
    respond: (text, parameters) => {
      if (text.includes('money_flows')) {
        // Answer only reads that do NOT exclude the DA flow type, as Postgres would.
        return parameters.includes('direct_acquisition') ? [] : [flowRow];
      }
      if (text.includes('search.documents') || text.includes('"search"."documents"')) {
        // As Postgres would: a statement that excludes the DA doc type returns no DA row.
        return /"?doc_type"? not in/u.test(text) ? [] : [docRow];
      }
      return [];
    },
  });
  return { captured, repos: makeDisclosedReadRepos(db, enforced) };
};

describe('D6 guard on the latent kernel paths, enforced', () => {
  it('listFlows serves no direct-acquisition flow and its SQL excludes the type', async () => {
    const { captured, repos } = build(true);
    const page = await repos.flowsRepo.listFlows('4305857', { direction: 'out', limit: 10 });
    expect(JSON.stringify(page)).not.toContain('SECRET');
    const typed = await repos.flowsRepo.listFlows('4305857', {
      direction: 'out',
      limit: 10,
      flowType: 'direct_acquisition',
    });
    expect(typed._unsafeUnwrap().items).toEqual([]);
    const flowReads = captured.filter((q) => q.sql.includes('money_flows'));
    expect(flowReads.length).toBeGreaterThan(0);
    for (const { sql, parameters } of flowReads) {
      expect(sql).toMatch(/"?flow_type"? not in/u);
      expect(parameters).toContain('direct_acquisition');
    }
  });

  it('the counterparty network names no direct-acquisition counterparty', async () => {
    const { repos } = build(true);
    const network = await repos.flowsRepo.getCounterpartyNetwork('4305857', 1, 10);
    expect(JSON.stringify(network)).not.toContain('SECRET');
  });

  it('the document view serves no direct-acquisition document', async () => {
    const { repos } = build(true);
    expect(JSON.stringify(await repos.documentRepo.findById(docRow.doc_id))).not.toContain(
      'SECRET'
    );
    expect(JSON.stringify(await repos.documentRepo.listByCui('4305857', 10))).not.toContain(
      'SECRET'
    );
  });
});

describe('D6 guard off', () => {
  it('passes the documents through, and still lists no direct-acquisition flow', async () => {
    const { repos } = build(false);
    const documents = await repos.documentRepo.listByCui('9920002', 10);
    expect(JSON.stringify(documents)).toContain('SECRET');
    // No read of the flow table returns the kind, whatever the gate says.
    const page = await repos.flowsRepo.listFlows('9920002', { direction: 'out', limit: 10 });
    expect(page._unsafeUnwrap().items).toEqual([]);
  });
});
