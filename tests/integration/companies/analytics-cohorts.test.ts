/** Bilingual reporting-cohort challenge. The expected cells were calculated
 * independently of the analytics engine. No record list can fit the population
 * in four pages. See docs/reviews/mcp-analytical-capabilities.md. */
import { describe, expect, it } from 'vitest';

import { makeCompanyAnalysisMcpTools } from '@/modules/companies/shell/mcp/analytics-tools.js';
import { kernelToolInputSchema } from '@/modules/shared/index.js';

import panel from '../../fixtures/mcp-eval/company-cohorts.json' with { type: 'json' };
import {
  analyticsDeps,
  company,
  fakeLabels,
  fakeReleases,
  held,
  makeInMemoryEngine,
  releaseRow,
  reported,
  statement,
  type FakeCompany,
  type FakeStatement,
} from '../../unit/companies/analytics/analytics-fixtures.js';

function population() {
  const companies: FakeCompany[] = [];
  const statements: FakeStatement[] = [];
  for (const [index, sample] of panel.samples.entries()) {
    const { county, code } = sample;
    for (let i = 0; i < 500; i++) {
      const cui = String(97000000 + index * 500 + i);
      companies.push(
        company(cui, {
          county,
          caenCode: code,
          uat: null,
          uatBasis: 'missing',
          identifiers: [
            {
              key: `J00/${cui}/2010`,
              county: [county],
              status: ['1048'],
              caen: [code],
              keys: [`rev2:${code}`],
            },
          ],
        })
      );
      for (const [year, value] of sample.turnover.entries()) {
        // Null skips the filing. 'missing' keeps a filing with an unknown value.
        if (value === null) continue;
        const employees = sample.employees[year];
        if (employees === null || employees === undefined)
          throw new Error('Missing employee control');
        // Individual observations vary in cancelling pairs around the sample
        // midpoint (thousand lei). Preserve genuine zero amounts.
        const offset = i % 2 === 0 ? i : 1 - i;
        const turnover =
          typeof value === 'number'
            ? reported(String(value * 1000 + (value === 0 ? 0 : offset)))
            : held('missing');
        statements.push(
          statement(
            2021 + year,
            cui,
            { TURNOVER: turnover, EMPLOYEES: reported(String(employees)) },
            employees === 0 ? '0' : employees < 10 ? '1-9' : '10-49'
          )
        );
      }
    }
  }
  return analyticsDeps(
    makeInMemoryEngine(companies, statements, [7]),
    fakeReleases(releaseRow(7, companies, statements)),
    fakeLabels()
  );
}

describe('reporting populations and annual financial evidence', () => {
  const tools = makeCompanyAnalysisMcpTools({
    analytics: population(),
    clientBaseUrl: 'https://fixture.invalid',
  });
  const read = tools.find((t) => t.name === 'aggregate_companies');
  if (read === undefined) throw new Error('Missing aggregate tool');
  const schema = kernelToolInputSchema(read);
  it.each(panel.cases)(
    '$id keeps the requested scope and missing values',
    async ({ ro, en, args, cells }) => {
      expect([ro, en].every((x) => x.length > 0)).toBe(true);
      const request = schema.parse(args);
      const result = await read.handler(request);
      expect(result).toMatchObject({
        ok: true,
        link: 'https://fixture.invalid/companies/analytics?editie=7',
        item: {
          metric: args.metric,
          cohortMode: args.cohortMode,
          referenceYear: args.cohortMode === 'REFERENCE_YEAR' ? args.scope.fiscalYear : null,
        },
      });
      // Cells give the county (or combined scope), fiscal year, exact sum,
      // contributors and filers. A missing value must never become a zero.
      for (const [county, fiscalYear, sum, contributors, filers] of cells) {
        const formatted =
          sum === null ? null : args.metric === 'TURNOVER' ? `${String(sum)}.00` : sum;
        const point = expect.objectContaining({
          fiscalYear,
          available: sum !== null,
          filers: String(filers),
          metric: expect.objectContaining({
            sum: formatted,
            contributors: String(contributors),
            unit: args.metric === 'TURNOVER' ? 'RON' : 'HEADCOUNT',
          }),
        });
        const points = expect.arrayContaining([point]);
        expect(result.item).toMatchObject(
          county === 'all'
            ? { points }
            : { groups: expect.arrayContaining([expect.objectContaining({ county, points })]) }
        );
      }
    }
  );
});
