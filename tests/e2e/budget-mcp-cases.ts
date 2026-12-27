/** Synthetic questions on the pinned reporting schema. No model or source account is needed. */
import { sql, type Kysely } from 'kysely';
import { ok } from 'neverthrow';
import { expect } from 'vitest';

import { makeBudgetMcpTools } from '@/modules/budget/shell/mcp/tools.js';
import { makeBudgetRepo } from '@/modules/budget/shell/repo/budget-repo.js';
import { makeBudgetDiscoveryRepo } from '@/modules/budget/shell/repo/discovery-repo.js';

import { noNaturalPersonForms } from '../fixtures/natural-person-forms.js';

import type { ProdDatabase } from '@/modules/shared/index.js';

type Fixture = (run: (db: Kysely<ProdDatabase>) => Promise<void>) => Promise<void>;

const tool = (db: Kysely<ProdDatabase>, name: string) =>
  makeBudgetMcpTools({
    repo: makeBudgetRepo(db),
    discovery: makeBudgetDiscoveryRepo(db, noNaturalPersonForms),
    clientBaseUrl: 'https://fixture.invalid',
  }).find((entry) => entry.name === name)!;

export function registerBudgetMcpCases(
  it: (name: string, run: () => Promise<void>) => void,
  fixture: Fixture
): void {
  it('resolves an institution by CUI or Romanian name without counting a restricted match', async () =>
    fixture(async (db) => {
      await sql`insert into core.public_entities(cui,name,is_uat) values
        ('831011','COMUNA PADUREA SENINA',true),
        ('831012','Cămin cultural Comuna Pădurea Senină',false),
        ('831013','Pădurea Senină',false)`.execute(db);
      await sql`insert into core.organizations(cui,name,first_seen_source,privacy_class)
        values ('831013','Example','test','restricted')`.execute(db);
      const resolve = tool(db, 'resolve_budget_filter');
      for (const q of ['Pădurea Senină', 'padurea senina']) {
        const response = await resolve.handler({ dim: 'entity', q });
        expect(response.items).toMatchObject([
          { value: '831011', hint: 'UAT', ambiguous: true },
          { value: '831012', ambiguous: true },
        ]);
      }
      expect((await resolve.handler({ dim: 'entity', q: 'CUI: RO 831011' })).items).toMatchObject([
        { value: '831011', ambiguous: false },
      ]);
      expect((await resolve.handler({ dim: 'entity', q: '831013' })).items).toEqual([]);
      await sql`insert into budget.economic_classifications(economic_code,economic_name)
        values ('20.99.71','Bunuri si servicii de probă')`.execute(db);
      const code = await resolve.handler({ dim: 'economic', q: 'servicii de proba bunuri și' });
      expect(code.items).toMatchObject([
        { value: '20.99.71', label: 'Bunuri si servicii de probă' },
      ]);
    }));

  it('excludes masked names before limiting institution search, but retains masked CUI lookup', async () =>
    fixture(async (db) => {
      await sql`insert into core.public_entities(cui,name,is_uat)
        select (790100+i)::text, 'Brumăriu ' || i, false from generate_series(0,29) as i`.execute(
        db
      );
      await sql`insert into core.public_entities(cui,name,is_uat) values
        ('790210','Școala Gimnazială Brumăriu',false)`.execute(db);
      const hidden = new Set(Array.from({ length: 30 }, (_, i) => String(790100 + i)));
      const discovery = makeBudgetDiscoveryRepo(db, { naturalPersonCodes: async () => ok(hidden) });
      for (const q of ['brumariu', 'BRUMĂRIU']) {
        for (const limit of [1, 25]) {
          const rows = (await discovery.resolve('entity', q, limit))._unsafeUnwrap();
          expect(rows).toMatchObject([{ value: '790210', ambiguous: false }]);
        }
      }
      const exact = (await discovery.resolve('entity', 'CIF 790100', 1))._unsafeUnwrap();
      expect(exact).toMatchObject([{ value: '790100', ambiguous: false }]);
      expect(exact[0]?.label).not.toContain('Brumăriu');
    }));

  it('keeps literal prefix matches in code order even when a child has a shorter name', async () =>
    fixture(async (db) => {
      await sql`insert into budget.economic_classifications(economic_code,economic_name)
        values ('20.00.00','TITLUL II BUNURI SI SERVICII'),('20.01.01','Furnituri'),('20.09.99','Test')`.execute(
        db
      );
      const repo = makeBudgetRepo(db);
      const catalog = await repo.listEconomicClassifications({ search: '20', limit: 1 });
      if (catalog.isErr()) throw new Error('catalog unavailable');
      expect(catalog.value.items[0]?.code).toBe('20.00.00');
      const byName = await repo.listEconomicClassifications({
        search: 'servicii bunuri și',
        limit: 1,
      });
      if (byName.isErr()) throw new Error('label unavailable');
      expect(byName.value.items[0]?.code).toBe('20.00.00');
      const direct = await repo.listEconomicClassifications({ search: '20.09.99', limit: 1 });
      if (direct.isErr()) throw new Error('direct lookup unavailable');
      expect(direct.value.items[0]?.code).toBe('20.09.99');
    }));
}
