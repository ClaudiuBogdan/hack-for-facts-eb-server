/**
 * Companies — the companies sitemap statement as text. The real-schema test
 * (`tests/integration/shared/sitemap-lists.pg.test.ts`) runs it against the real views, where the
 * evaluator always answers `sql-v1` with every status known, the IFRS view one form, and the
 * runtime reads every view: so the statement's copies of the mappers' fail-closed checks, and
 * its IFRS switch, can only be pinned here, each built from the module's own constants.
 */
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import { describe, expect, it } from 'vitest';

import {
  COMPANY_FINANCIAL_METRICS,
  COMPANY_METRIC_STATUSES,
  COMPANY_QUALIFICATION_EVALUATOR,
  COMPANY_REPORTING_FORMS,
} from '@/modules/companies/core/types.js';
import { companiesStatement } from '@/modules/companies/shell/repo/sitemap-keys.js';

import type { ProdDatabase } from '@/modules/shared/index.js';

const db = new Kysely<ProdDatabase>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (kysely) => new PostgresIntrospector(kysely),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});
const textOf = (ifrs: boolean) =>
  companiesStatement('7', { ifrs }).compile(db).sql.replace(/\s+/gu, ' ');
const compiled = companiesStatement('7', { ifrs: true }).compile(db);
const text = textOf(true);

describe('the companies sitemap statement', () => {
  it('takes no parameter: a cursor statement carries its values as literals', () => {
    expect(compiled.parameters).toEqual([]);
    expect(text).toContain(`p.edition_id = '7'::bigint`);
  });

  it('reads a typed year as assessed only as the page mapper does', () => {
    expect(text).toContain(`q.evaluator_version = '${COMPANY_QUALIFICATION_EVALUATOR}'`);
    const known = COMPANY_METRIC_STATUSES.map((status) => `'${status}'`).join(', ');
    for (const metric of COMPANY_FINANCIAL_METRICS) {
      expect(text, metric).toContain(`"q"."${metric}_status" in (${known})`);
    }
    expect(text).toContain(`(q.net_result_status = 'reported') = (q.net_result_value is not null)`);
    expect(text).toContain(
      `(q.net_result_value is null or q.net_result_value::text ~ '^-?[0-9]+([.][0-9]+)?$')`
    );
  });

  it('reads an IFRS-file year of a form the mapper knows, and only while the page can read it', () => {
    const forms = COMPANY_REPORTING_FORMS.map((form) => `'${form}'`).join(', ');
    expect(text).toContain(`v.reporting_form in (${forms})`);
    expect(text).toContain('from companies_v2.ifrs_form_financials v where true and');
    expect(textOf(false)).toContain('from companies_v2.ifrs_form_financials v where false and');
    expect(textOf(false).replace(' where false and', ' where true and')).toBe(text);
  });
});
