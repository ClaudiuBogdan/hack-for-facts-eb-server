/**
 * Companies unit tests — usecases over MOCKED ports (no DB). Covers: CUI
 * normalization at the boundary, the financials trajectory (precision-safe
 * decimal/bigint deltas), the Meili-primary→pg-fallback list path + caveats, the
 * resolve dimensions, and the public-money injection from the kernel FlowsRepo
 * (payee/`in`) — never the companies repo.
 */

import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import {
  noRegistryEvidence,
  type CompanyRegistryEnvelope,
} from '@/modules/companies/core/registry.js';
import {
  exactDecimalDiff,
  isWithheldCompanyIdentifier,
  makeCompanyFinancials,
  makeCompanyFinancialsAssessed,
  makeCompanyFinancialsServed,
  makeCompanyList,
  makeCompanyProfile,
  makeCompanyProfileData,
  diffRegistryEditions,
  makeCompanyRegistrationDiff,
  makeCompanyPublicMoney,
  makeCompanyResolve,
  type CompanyUsecaseDeps,
} from '@/modules/companies/core/usecases.js';
import { makeCompaniesContributor } from '@/modules/companies/shell/contributor.js';
import { databaseError } from '@/modules/shared/core/errors.js';

import {
  POLICY_SHA,
  assessedQualification,
  notAssessedQualification,
  statementSource,
} from './qualification-fixtures.js';
import {
  MOVED_SCOPE,
  PUBLISHED_SCOPE,
  UNAVAILABLE_SCOPE,
  UNPUBLISHED_SCOPE,
  recheckOf,
} from './registry-fixtures.js';
import { stubRepo as sharedStubRepo } from './repo-fixtures.js';

import type { CompaniesRepository, CompanyProfileData } from '@/modules/companies/core/ports.js';
import type {
  CompanyFinancialYear,
  CompanyIfrsFormYear,
  CompanyLongFormStatement,
  CompanyReportingFormMark,
  CompanyRegistrationDiffData,
  CompanyRegistrationEditionSide,
  CompanyRegistrationField,
  CompanyStatementQualification,
} from '@/modules/companies/core/types.js';
import type { ApiError, FlowsRepo } from '@/modules/shared/index.js';

/** Unwrap an ok Result in tests (throws if err — surfaces the failure clearly). */
const unwrap = <T>(r: Result<T, ApiError>): T => {
  if (r.isErr()) throw new Error(`expected ok, got ${r.error.type}: ${r.error.message}`);
  return r.value;
};

/**
 * What sql-v1 states for an admitted, non-held statement: a present value is
 * reported, an absent one missing, and the net is profit − loss with an
 * absent side as 0 (missing when both are absent).
 */
const evaluated = (
  turnover: string | null,
  employees: string | null,
  netProfit: string | null,
  netLoss: string | null
): CompanyStatementQualification => {
  const status = (value: string | null) => (value === null ? 'missing' : 'reported');
  const noNet = netProfit === null && netLoss === null;
  return assessedQualification(
    {
      employees: status(employees),
      net_loss: status(netLoss),
      net_profit: status(netProfit),
      net_result: noNet ? 'missing' : 'reported',
      turnover: status(turnover),
    },
    noNet ? null : exactDecimalDiff(netProfit ?? '0', netLoss ?? '0')
  );
};

const finYear = (
  year: number,
  turnover: string | null,
  employees: string | null,
  netProfit: string | null = null,
  netLoss: string | null = null
): CompanyFinancialYear => ({
  year,
  sourceSystem: year >= 2019 ? 'anaf' : 'mfp',
  turnover,
  netProfit,
  netLoss,
  employees,
  source: statementSource(year),
  qualification: evaluated(turnover, employees, netProfit, netLoss),
  reportingForm: null,
  formEvidence: null,
  summary: {
    turnover,
    netProfit,
    netLoss,
    totalRevenue: null,
    totalExpenses: null,
    grossProfit: null,
    grossLoss: null,
    receivables: null,
    currentAssets: null,
    fixedAssets: null,
    cashAndBank: null,
    prepaidExpenses: null,
    deferredIncome: null,
    subscribedCapital: null,
    inventories: null,
    debts: null,
    provisions: null,
    totalEquity: null,
    patrimonyRegie: null,
  },
  lines: null,
});

const profileData = (cui: string): CompanyProfileData => ({
  cui,
  orgId: '1517396',
  name: 'DEDEMAN SRL',
  nameSource: 'onrc_edition',
  legalForm: 'SRL',
  codInmatriculare: 'J1992002621040',
  registrationDate: '1992-11-05',
  registrationDatePresent: true,
  headlineStatus: { code: '1048', label: 'funcțiune', labelSource: 'api_nomenclature' },
  statusFlags: [],
  territory: null,
  address: { display: '', county: 'Bacău', locality: null },
  registry: noRegistryEvidence(PUBLISHED_SCOPE),
  fiscal: {
    vatPayer: true,
    declaredFiscallyInactive: false,
    mainCaenCode: '4752',
    mainCaenRev: null,
    registeredName: null,
    asOf: '2026-05-18',
  },
  caenActivities: [],
  representatives: [],
  financials: [finYear(2024, '12294042595.00', '12313')],
  euBranches: [],
  asOf: { onrc: '2026-05-18', anaf: '2026-05-18' },
});

/** The shared port stub, whose profile seek answers DEDEMAN by default. */
const stubRepo = (over: Partial<CompaniesRepository> = {}): CompaniesRepository =>
  sharedStubRepo({ getProfileData: vi.fn(async () => ok(profileData('2816464'))), ...over });

/** A name hit as the repo returns it (spine-validated, label attributed). */
const nameHit = (cui: string, label: string) => ({
  dim: 'name' as const,
  value: cui,
  label,
  cui,
  confidence: 1,
  labelSource: 'core_organization' as const,
});
const regnumHit = (cui: string, label: string) => ({
  dim: 'regnum' as const,
  value: cui,
  label,
  cui,
  confidence: null,
  labelSource: 'onrc_edition' as const,
});

const stubFlows = (over: Partial<FlowsRepo> = {}): FlowsRepo => ({
  getFlowSummary: vi.fn(async () =>
    ok({
      direction: 'in' as const,
      count: 0,
      knownAmountCount: 0,
      totalAmountRon: '0',
      minYear: null,
      maxYear: null,
      byFlowType: [],
      byYear: [],
    })
  ),
  getTopCounterparties: vi.fn(async () => ok([])),
  getIncomingMoney: vi.fn(async () =>
    ok({
      summary: {
        direction: 'in' as const,
        count: 0,
        knownAmountCount: 0,
        totalAmountRon: '0',
        minYear: null,
        maxYear: null,
        byFlowType: [],
        byYear: [],
      },
      topPayers: [],
      directPurchasesThrough: null,
    })
  ),
  listFlows: vi.fn(async () => ok({ items: [], next: null })),
  getCounterpartyNetwork: vi.fn(async () => ok({ rootCui: '', depth: 0, nodes: [], edges: [] })),
  aggregateFlows: vi.fn(async () => ok([])),
  ...over,
});

const deps = (
  over: { repo?: Partial<CompaniesRepository>; flows?: Partial<FlowsRepo> } = {}
): CompanyUsecaseDeps => ({
  repo: stubRepo(over.repo),
  flowsRepo: stubFlows(over.flows),
  meili: null,
});

describe('makeCompanyProfile', () => {
  it('normalizes the CUI (RO prefix + non-digits) before the repo seek', async () => {
    const getProfileData = vi.fn(async () => ok(profileData('2816464')));
    const d = deps({ repo: { getProfileData } });
    const res = await makeCompanyProfile(d, 'RO 2816464');
    expect(res.isOk()).toBe(true);
    // One pinned registry scope rides along to the repo; the snapshot serves
    // its latest year with its form, so it asks for the marks.
    expect(getProfileData).toHaveBeenCalledWith('2816464', PUBLISHED_SCOPE, { formMarks: true });
  });

  it('rejects a non-normalizable CUI with InvalidInput (no repo round-trip)', async () => {
    const getProfileData = vi.fn();
    const d = deps({ repo: { getProfileData: getProfileData as never } });
    const res = await makeCompanyProfile(d, 'not-a-cui!!');
    expect(res.isErr()).toBe(true);
    expect((res as { error: ApiError }).error.type).toBe('InvalidInput');
    expect(getProfileData).not.toHaveBeenCalled();
  });

  it('injects public money from the kernel FlowsRepo as payee, not the repo', async () => {
    const getIncomingMoney = vi.fn(async () =>
      ok({
        summary: {
          direction: 'in' as const,
          count: 3,
          knownAmountCount: 3,
          totalAmountRon: '1816445170.99',
          minYear: 2019,
          maxYear: 2024,
          byFlowType: [
            {
              flowType: 'direct_acquisition',
              count: 3,
              knownAmountCount: 3,
              totalAmountRon: '1816445170.99',
            },
          ],
          byYear: [
            {
              year: 2024,
              flowType: 'direct_acquisition',
              count: 2,
              knownAmountCount: 2,
              totalAmountRon: '1000000000.00',
            },
            {
              year: 2019,
              flowType: 'direct_acquisition',
              count: 1,
              knownAmountCount: 1,
              totalAmountRon: '816445170.99',
            },
          ],
        },
        topPayers: [
          {
            ...{ cui: '9930002', name: 'PAYER TEST', flowType: 'direct_acquisition' },
            ...{ totalAmountRon: '1816445170.99', flowCount: 3 },
          },
        ],
        directPurchasesThrough: '2026-11-30',
      })
    );
    const d = deps({ flows: { getIncomingMoney } });
    const res = await makeCompanyProfile(d, '2816464');
    expect(res.isOk()).toBe(true);
    const pm = (
      res as {
        value: {
          publicMoney: {
            totalRon: string;
            flowCount: number;
            byYear: { year: number | null; knownAmountCount: number }[];
            byFlowType: { flowType: string }[];
            topPayers: Record<string, unknown>[];
          } | null;
        };
      }
    ).value.publicMoney;
    expect(pm?.flowCount).toBe(3);
    expect(pm?.totalRon).toBe('1816445170.99');
    // H4: byYear carries a populated year (was always null); byFlowType is the rollup.
    expect(pm?.byYear[0]?.year).toBe(2024);
    expect(pm?.byYear.map((bucket) => bucket.knownAmountCount)).toEqual([2, 1]);
    expect(pm?.byFlowType[0]?.flowType).toBe('direct_acquisition');
    expect(pm?.topPayers).toEqual([
      {
        ...{ cui: '9930002', name: 'PAYER TEST', flowType: 'direct_acquisition' },
        ...{ totalRon: '1816445170.99', count: 3 },
      },
    ]);
    expect(getIncomingMoney).toHaveBeenCalledWith('2816464', 50);
  });

  it('has no total for public money of more than one kind, and keeps the sum of each', async () => {
    const kind = (flowType: string, totalAmountRon: string) => ({
      ...{ flowType, count: 1, knownAmountCount: 1, totalAmountRon },
    });
    const d = deps({
      flows: {
        getIncomingMoney: vi.fn(async () =>
          ok({
            summary: {
              direction: 'in' as const,
              ...{ count: 2, knownAmountCount: 2, totalAmountRon: null },
              ...{ minYear: 2024, maxYear: 2024, byYear: [] },
              byFlowType: [kind('pnrr_commitment', '512.30'), kind('pnrr_payment', '305.70')],
            },
            topPayers: [],
            directPurchasesThrough: null,
          })
        ),
      },
    });
    const money = (await makeCompanyPublicMoney(d, '2816464'))._unsafeUnwrap();
    expect(money).toMatchObject({
      ...{ totalRon: null, flowCount: 2 },
      byFlowType: [
        { flowType: 'pnrr_commitment', totalRon: '512.30' },
        { flowType: 'pnrr_payment', totalRon: '305.70' },
      ],
    });
  });

  it('reads public money in one kernel read, never the summary and counterparty pair', async () => {
    // The pair ran 4 statements over the same flows at once, on 4 pool connections.
    const getFlowSummary = vi.fn();
    const getTopCounterparties = vi.fn();
    const d = deps({
      flows: {
        getFlowSummary: getFlowSummary as never,
        getTopCounterparties: getTopCounterparties as never,
      },
    });
    expect((await makeCompanyPublicMoney(d, '2816464')).isOk()).toBe(true);
    expect((await makeCompanyProfile(d, '2816464')).isOk()).toBe(true);
    expect(getFlowSummary).not.toHaveBeenCalled();
    expect(getTopCounterparties).not.toHaveBeenCalled();
    expect(d.flowsRepo.getIncomingMoney).toHaveBeenCalledTimes(2);
  });

  it('passes the read error of public money through', async () => {
    const getIncomingMoney = vi.fn(async () => err(databaseError('getIncomingMoney failed')));
    const res = await makeCompanyPublicMoney(deps({ flows: { getIncomingMoney } }), '2816464');
    expect(res.isErr()).toBe(true);
    expect((res as { error: ApiError }).error.message).toBe('getIncomingMoney failed');
  });

  it('returns null public money when the company is not a flows payee', async () => {
    const res = await makeCompanyProfile(deps(), '2816464');
    expect((res as { value: { publicMoney: unknown } }).value.publicMoney).toBeNull();
  });

  it('gives the period of the direct purchases, also without public money', async () => {
    const empty = (await stubFlows().getIncomingMoney('9920001', 50))._unsafeUnwrap();
    const kind = (flowType: string) => ({
      ...{ flowType, count: 1, knownAmountCount: 1, totalAmountRon: '5.00' },
    });
    const snapshotOf = async (kinds: readonly string[]) => {
      const byFlowType = kinds.map(kind);
      const summary = { ...empty.summary, count: kinds.length, byFlowType };
      const getIncomingMoney = vi.fn(async () =>
        ok({ ...empty, summary, directPurchasesThrough: '2026-11-30' })
      );
      const d = deps({ flows: { getIncomingMoney } });
      return (await makeCompanyProfile(d, '9920001'))._unsafeUnwrap();
    };
    const period = { from: '2018-01-01', through: '2026-11-30' };
    const none = await snapshotOf([]);
    expect(none?.publicMoney).toBeNull();
    expect(none?.directPurchaseCoverage).toEqual({ ...period, state: 'NONE_SHOWN' });
    const contracts = await snapshotOf(['procurement_contract']);
    expect(contracts?.directPurchaseCoverage).toEqual({ ...period, state: 'NONE_SHOWN' });
    const sold = await snapshotOf(['procurement_contract', 'direct_acquisition']);
    expect(sold?.directPurchaseCoverage).toEqual({ ...period, state: 'COVERED' });
  });

  it('gives no period while the release counts no purchase at all', async () => {
    const snapshot = (await makeCompanyProfile(deps(), '9920001'))._unsafeUnwrap();
    expect(snapshot?.directPurchaseCoverage).toBeNull();
  });

  it('returns null when the company does not exist', async () => {
    const d = deps({ repo: { getProfileData: vi.fn(async () => ok(null)) } });
    const res = await makeCompanyProfile(d, '999');
    expect((res as { value: unknown }).value).toBeNull();
  });
});

describe('makeCompanyFinancials long-format-only statements (metadata beside the typed history)', () => {
  const longForm = (year: number): CompanyLongFormStatement => ({
    year,
    sourceSystem: 'mfp',
    filerClass: 'ir',
    sourceSnapshotId: `mfp:situatii_financiare_${String(year)}:${String(year)}:r${String(year)}`,
    resourceUrl: null,
  });

  it('a CUI with only long-format statements answers years [] with them (latest/trajectory null)', async () => {
    const d = deps({
      repo: { getLongFormOnlyStatements: vi.fn(async () => ok([longForm(2013), longForm(2012)])) },
    });
    expect(unwrap(await makeCompanyFinancials(d, '1590082'))).toEqual({
      years: [],
      latest: null,
      trajectory: null,
      longFormOnly: [longForm(2013), longForm(2012)],
      ifrsFormYears: [],
    });
  });

  it('typed years are served exactly as before, the long-format years beside them', async () => {
    const typed = [
      finYear(2024, '29692697896.00', '7207'),
      finYear(2011, '16565465973.00', '22052'),
    ];
    const d = deps({
      repo: {
        getFinancials: vi.fn(async () => ok(typed)),
        getLongFormOnlyStatements: vi.fn(async () => ok([longForm(2012)])),
      },
    });
    const out = unwrap(await makeCompanyFinancials(d, '1590082'));
    expect(out?.years).toEqual(typed);
    expect(out?.latest).toEqual(typed[0]);
    expect(out?.longFormOnly).toEqual([longForm(2012)]);
  });

  it('null only when both are known empty; an unreadable ledger stays visible as unknown', async () => {
    expect(unwrap(await makeCompanyFinancials(deps(), '1590082'))).toBeNull();
    const unknown = deps({ repo: { getLongFormOnlyStatements: vi.fn(async () => ok(null)) } });
    expect(unwrap(await makeCompanyFinancials(unknown, '1590082'))).toEqual({
      years: [],
      latest: null,
      trajectory: null,
      longFormOnly: null,
      ifrsFormYears: [],
    });
  });

  it('a failed long-format read fails the answer (never a partial "none")', async () => {
    const d = deps({
      repo: {
        getLongFormOnlyStatements: vi.fn(async () =>
          err({ type: 'Database' as const, message: 'getLongFormOnlyStatements failed' })
        ),
      },
    });
    expect((await makeCompanyFinancials(d, '1590082')).isErr()).toBe(true);
  });
});

describe('makeCompanyFinancials IFRS-form series (PRIV-ZVPV)', () => {
  /** The layout every `finYear` fixture carries (`statementSource`). */
  const LAYOUT = 'b2'.repeat(32);
  const OTHER_LAYOUT = 'd5'.repeat(32);

  const ifrsYear = (
    year: number,
    over: Partial<CompanyIfrsFormYear> = {}
  ): CompanyIfrsFormYear => ({
    year,
    sourceSystem: 'mfp',
    reportingForm: 'ifrs',
    formEvidence: 'mfp_filer_class_ir',
    turnover: '14764836448',
    netProfit: '2399947986',
    netLoss: '0',
    netResult: '2399947986',
    employees: '13322',
    sourceUrl: `https://data.gov.ro/dataset/s/resource/r${String(year)}/download/web_ir.txt`,
    sourceSnapshotId: `mfp:situatii_financiare_${String(year)}:${String(year)}:r${String(year)}`,
    sourceRowNumber: '57',
    statementProfileHash: 'c4'.repeat(32),
    metricRuleVersion: 'anaf-bilant-metric-v1',
    ...over,
  });
  const mark = (
    year: number,
    over: Partial<CompanyReportingFormMark> = {}
  ): CompanyReportingFormMark => ({
    year,
    sourceSystem: year >= 2019 ? 'anaf' : 'mfp',
    statementProfileHash: LAYOUT,
    reportingForm: 'ifrs',
    formEvidence: 'anaf_statement_layout',
    ...over,
  });
  const onLayout = (year: CompanyFinancialYear, hash: string | null): CompanyFinancialYear => ({
    ...year,
    source: { ...year.source, statementProfileHash: hash },
  });
  const financials = async (
    typed: readonly CompanyFinancialYear[],
    series: {
      years: readonly CompanyIfrsFormYear[];
      marks: readonly CompanyReportingFormMark[];
    } | null,
    longForm: readonly CompanyLongFormStatement[] | null = []
  ) =>
    unwrap(
      await makeCompanyFinancials(
        deps({
          repo: {
            getFinancials: vi.fn(async () => ok(typed)),
            getIfrsFormSeries: vi.fn(async () => ok(series)),
            getLongFormOnlyStatements: vi.fn(async () => ok(longForm)),
          },
        }),
        '1590082'
      )
    );
  const REFUSED = {
    employeesDelta: null,
    employeesDeltaReason: 'reporting_form_changed',
    netResultDelta: null,
    netResultDeltaReason: 'reporting_form_changed',
    turnoverDelta: null,
    turnoverDeltaReason: 'reporting_form_changed',
  };

  it('serves the IFRS-file years beside the typed history, never inside it', async () => {
    const typed = [
      finYear(2011, '16565465973.00', '22052', '3757000000.00', '0.00'),
      finYear(2010, '13952000000.00', '24662', '1799000000.00', '0.00'),
    ];
    const ifrs = [ifrsYear(2018), ifrsYear(2017)];
    const out = await financials(typed, { years: ifrs, marks: [] });
    expect(out?.ifrsFormYears).toEqual(ifrs);
    // The typed history, its latest year and its comparison never see them.
    expect(out?.years.map((y) => y.year)).toEqual([2011, 2010]);
    expect(out?.latest?.year).toBe(2011);
    expect(out?.trajectory).toMatchObject({
      fromYear: 2010,
      toYear: 2011,
      turnoverDelta: '2613465973.00',
      turnoverDeltaReason: null,
      employeesDelta: '-2610',
      netResultDelta: '1958000000.00',
    });
  });

  it('marks a typed year by its year, publisher and layout, and leaves every other year unmarked', async () => {
    const typed = [
      finYear(2024, '1100.00', '12'),
      onLayout(finYear(2023, '1000.00', '10'), OTHER_LAYOUT),
      finYear(2022, '900.00', '9'),
      onLayout(finYear(2021, '800.00', '8'), null),
      finYear(2020, '700.00', '7'),
    ];
    const out = await financials(typed, {
      years: [],
      marks: [
        mark(2024),
        mark(2023), // another layout that year
        mark(2022, { sourceSystem: 'mfp' }), // another publisher
        mark(2021, { statementProfileHash: null }), // an unknown layout never matches
      ],
    });
    expect(out?.years.map((y) => [y.year, y.reportingForm, y.formEvidence])).toEqual([
      [2024, 'ifrs', 'anaf_statement_layout'],
      [2023, null, null],
      [2022, null, null],
      [2021, null, null],
      [2020, null, null],
    ]);
    expect(out?.latest?.reportingForm).toBe('ifrs');
    // Nothing else of the statement changes.
    expect({ ...out?.years[0], reportingForm: null, formEvidence: null }).toEqual(typed[0]);
  });

  it('refuses every delta across a change of form, in either direction', async () => {
    const latest = finYear(2024, '1100.00', '12', '60.00', '0.00');
    const prior = finYear(2023, '1000.00', '10');
    // IFRS-form latest, unmarked prior.
    const fromUnmarked = await financials([latest, onLayout(prior, OTHER_LAYOUT)], {
      years: [],
      marks: [mark(2024)],
    });
    expect(fromUnmarked?.trajectory).toEqual({ fromYear: 2023, toYear: 2024, ...REFUSED });
    // Unmarked latest, IFRS-form prior.
    const toUnmarked = await financials([onLayout(latest, OTHER_LAYOUT), prior], {
      years: [],
      marks: [mark(2023)],
    });
    expect(toUnmarked?.trajectory).toEqual({ fromYear: 2023, toYear: 2024, ...REFUSED });
  });

  it('compares two IFRS-form typed years; a held net result keeps its own reason', async () => {
    const latest: CompanyFinancialYear = {
      ...finYear(2025, '1100.00', '12', '120.00', '30.00'),
      // Profit and loss are both present; the evaluator holds the net (the 464d layout).
      qualification: assessedQualification({ net_result: 'held_profile' }, null),
    };
    const prior = finYear(2024, '1000.00', '10', '50.00', '0.00');
    const out = await financials([latest, prior], { years: [], marks: [mark(2025), mark(2024)] });
    expect(out?.years.map((y) => y.reportingForm)).toEqual(['ifrs', 'ifrs']);
    expect(out?.trajectory).toEqual({
      fromYear: 2024,
      toYear: 2025,
      turnoverDelta: '100.00',
      turnoverDeltaReason: null,
      employeesDelta: '2',
      employeesDeltaReason: null,
      netResultDelta: null,
      netResultDeltaReason: 'latest_not_reported',
    });
  });

  it('refuses a comparison that jumps over IFRS-file years', async () => {
    const typed = [finYear(2017, '1100.00', '12'), finYear(2011, '1000.00', '10')];
    const between = [2016, 2015, 2014, 2013, 2012].map((year) => ifrsYear(year));
    expect((await financials(typed, { years: between, marks: [] }))?.trajectory).toEqual({
      fromYear: 2011,
      toYear: 2017,
      ...REFUSED,
    });
    // IFRS-file years outside the compared pair change nothing.
    const outside = [ifrsYear(2019), ifrsYear(2018), ifrsYear(2010)];
    expect((await financials(typed, { years: outside, marks: [] }))?.trajectory).toMatchObject({
      turnoverDelta: '100.00',
      turnoverDeltaReason: null,
    });
    // An unreadable list is not a list of years: the same pair is compared as before.
    const unreadable = await financials(typed, null);
    expect(unreadable?.ifrsFormYears).toBeNull();
    expect(unreadable?.trajectory).toMatchObject({
      fromYear: 2011,
      toYear: 2017,
      turnoverDelta: '100.00',
      turnoverDeltaReason: null,
      employeesDelta: '2',
      employeesDeltaReason: null,
    });
  });

  it('two IFRS-marked years stay comparable with IFRS-file years between them', async () => {
    // The years between are on the same form as both ends: no change of form.
    const typed = [finYear(2020, '1100.00', '12'), finYear(2014, '1000.00', '10')];
    const out = await financials(typed, {
      years: [ifrsYear(2016), ifrsYear(2015)],
      marks: [mark(2020), mark(2014)],
    });
    expect(out?.years.map((y) => y.reportingForm)).toEqual(['ifrs', 'ifrs']);
    expect(out?.trajectory).toMatchObject({
      fromYear: 2014,
      toYear: 2020,
      turnoverDelta: '100.00',
      turnoverDeltaReason: null,
      employeesDelta: '2',
      employeesDeltaReason: null,
    });
  });

  it('the long-format ledger also witnesses an IFRS-file year between the compared years', async () => {
    const typed = [finYear(2017, '1100.00', '12'), finYear(2011, '1000.00', '10')];
    const ledger = (year: number, filerClass: string | null): CompanyLongFormStatement => ({
      year,
      sourceSystem: 'mfp',
      filerClass,
      sourceSnapshotId: `mfp:situatii_financiare_${String(year)}:${String(year)}:r1`,
      resourceUrl: null,
    });
    const refused = { fromYear: 2011, toYear: 2017, ...REFUSED };
    // The views are not readable, the ledger is: its class `ir` year is enough.
    expect((await financials(typed, null, [ledger(2015, 'ir')]))?.trajectory).toEqual(refused);
    // Readable views that omit a year the ledger lists: still a jump over it.
    expect(
      (await financials(typed, { years: [], marks: [] }, [ledger(2014, 'ir')]))?.trajectory
    ).toEqual(refused);
    // Only the IFRS file's class counts, and only strictly between the two years.
    for (const statements of [
      [ledger(2015, 'bl'), ledger(2014, null)],
      [ledger(2018, 'ir'), ledger(2011, 'ir'), ledger(2017, 'ir'), ledger(2010, 'ir')],
    ]) {
      expect((await financials(typed, null, statements))?.trajectory).toMatchObject({
        turnoverDelta: '100.00',
        turnoverDeltaReason: null,
      });
    }
    // Neither list readable: nothing is known, the pair is compared as before.
    expect((await financials(typed, null, null))?.trajectory).toMatchObject({
      turnoverDelta: '100.00',
      turnoverDeltaReason: null,
    });
  });

  it('views not readable: the list is unknown, no year is marked, the comparison is as before', async () => {
    const typed = [finYear(2024, '1100.00', '12'), onLayout(finYear(2023, '1000.00', '10'), null)];
    const out = await financials(typed, null);
    expect(out?.ifrsFormYears).toBeNull();
    expect(out?.years.map((y) => y.reportingForm)).toEqual([null, null]);
    expect(out?.trajectory).toMatchObject({ turnoverDelta: '100.00', turnoverDeltaReason: null });
  });

  it('a failed series read fails the answer (never a partial "none")', async () => {
    const d = deps({
      repo: {
        getIfrsFormSeries: vi.fn(async () =>
          err({ type: 'Database' as const, message: 'getIfrsFormSeries failed' })
        ),
      },
    });
    expect((await makeCompanyFinancials(d, '1590082')).isErr()).toBe(true);
  });

  it('answers null only when nothing is known to exist', async () => {
    expect(await financials([], { years: [], marks: [] })).toBeNull();
    // An IFRS-file year is a long-format-only statement: none of those, none of these.
    expect(await financials([], null)).toBeNull();
    const longForm: CompanyLongFormStatement = {
      year: 2013,
      sourceSystem: 'mfp',
      filerClass: 'ir',
      sourceSnapshotId: 'mfp:situatii_financiare_2013:2013:r2013',
      resourceUrl: null,
    };
    expect(await financials([], { years: [ifrsYear(2013)], marks: [] }, [longForm])).toEqual({
      years: [],
      latest: null,
      trajectory: null,
      longFormOnly: [longForm],
      ifrsFormYears: [ifrsYear(2013)],
    });
    // Unknown ledger, readable views: the figures are still served.
    expect(
      (await financials([], { years: [ifrsYear(2013)], marks: [] }, null))?.ifrsFormYears
    ).toEqual([ifrsYear(2013)]);
  });
});

describe('makeCompanyFinancials trajectory (precision-safe)', () => {
  it('computes decimal turnover + bigint employee deltas without floats', async () => {
    const getFinancials = vi.fn(async () =>
      ok([
        finYear(2024, '12294042595.00', '12313', '1636814708.00'),
        finYear(2023, '11545530630.00', '12113', '1534733147.00'),
      ])
    );
    const d = deps({ repo: { getFinancials } });
    const res = await makeCompanyFinancials(d, '2816464');
    expect(res.isOk()).toBe(true);
    const f = (
      res as {
        value: {
          latest: { year: number } | null;
          trajectory: {
            turnoverDelta: string | null;
            employeesDelta: string | null;
            netResultDelta: string | null;
          } | null;
        };
      }
    ).value;
    expect(f.latest?.year).toBe(2024);
    expect(f.trajectory?.turnoverDelta).toBe('748511965.00'); // 12294042595.00 - 11545530630.00
    expect(f.trajectory?.employeesDelta).toBe('200'); // 12313 - 12113
    expect(f.trajectory?.netResultDelta).toBe('102081561.00');
  });

  it('null trajectory with a single year', async () => {
    const d = deps({ repo: { getFinancials: vi.fn(async () => ok([finYear(2024, '1', '1')])) } });
    const res = await makeCompanyFinancials(d, '2816464');
    expect((res as { value: { trajectory: unknown } }).value.trajectory).toBeNull();
  });

  const trajectoryOf = async (
    latest: CompanyFinancialYear,
    prior: CompanyFinancialYear
  ): Promise<{ turnoverDelta: string | null; netResultDelta: string | null } | null> => {
    const d = deps({ repo: { getFinancials: vi.fn(async () => ok([latest, prior])) } });
    return unwrap(await makeCompanyFinancials(d, '2816464'))?.trajectory ?? null;
  };
  const withNet = (
    year: number,
    netProfit: string | null,
    netLoss: string | null,
    turnover: string | null = null
  ): CompanyFinancialYear => finYear(year, turnover, null, netProfit, netLoss);

  it('keeps reported precision beyond two places: never truncated or rounded (CD-16)', async () => {
    // The old 2dp scaler dropped the third digit: 1.009 − 1.001 came out 0.00.
    const t = await trajectoryOf(
      withNet(2024, '10.005', '0.00', '1.009'),
      withNet(2023, '0', '2.5', '1.001')
    );
    expect(t?.turnoverDelta).toBe('0.008');
    // (10.005 − 0) − (0 − 2.5) at the larger scale.
    expect(t?.netResultDelta).toBe('12.505');
  });

  it('subtracts exactly past 2^53 and keeps 2dp formatting for 2dp inputs', async () => {
    const t = await trajectoryOf(
      withNet(2024, null, null, '9007199254740993.01'),
      withNet(2023, null, null, '1.00')
    );
    expect(t?.turnoverDelta).toBe('9007199254740992.01');
    expect(exactDecimalDiff('5', '3')).toBe('2.00');
    expect(exactDecimalDiff('0.5', '1')).toBe('-0.50');
    expect(exactDecimalDiff('-0.00', '0')).toBe('0.00');
    expect(exactDecimalDiff('300000000000000.123456', '0.1')).toBe('300000000000000.023456');
  });

  it('answers null, never a throw or a guess, for a value that is not a plain decimal', async () => {
    expect(exactDecimalDiff('NaN', '1.00')).toBeNull();
    expect(exactDecimalDiff('1.00', 'Infinity')).toBeNull();
    expect(exactDecimalDiff('1e3', '1')).toBeNull();
    const t = await trajectoryOf(
      withNet(2024, null, null, 'NaN'),
      withNet(2023, null, null, '1.00')
    );
    expect(t?.turnoverDelta).toBeNull();
  });

  it('a reported 0/0 is a zero net result, null/null is no result, 0/loss is the loss', async () => {
    expect(
      (await trajectoryOf(withNet(2024, '0.00', '0.00'), withNet(2023, '0.00', '500.00')))
        ?.netResultDelta
    ).toBe('500.00');
    expect(
      (await trajectoryOf(withNet(2024, '0.00', '0.00'), withNet(2023, null, null)))?.netResultDelta
    ).toBeNull();
    expect(
      (await trajectoryOf(withNet(2024, '0.00', '120.50'), withNet(2023, '0.00', '0.00')))
        ?.netResultDelta
    ).toBe('-120.50');
  });
});

describe('makeCompanyFinancials trajectory under sql-v1 qualification (CD-14)', () => {
  const trajectory = async (
    latest: CompanyFinancialYear,
    prior: CompanyFinancialYear
  ): Promise<Record<string, unknown> | null> => {
    const d = deps({ repo: { getFinancials: vi.fn(async () => ok([latest, prior])) } });
    const t = unwrap(await makeCompanyFinancials(d, '2816464'))?.trajectory ?? null;
    return t === null ? null : { ...t };
  };
  const prior = finYear(2023, '1000.00', '10', '50.00', '0.00');

  it('drops only the held metric: a held turnover keeps the employee and net deltas', async () => {
    const latest = finYear(2024, '300000000000000', '12', '60.00', '0.00');
    const held: CompanyFinancialYear = {
      ...latest,
      qualification: assessedQualification({ turnover: 'held_observation' }, '60.00', {
        holdReason: 'reviewed: source keying error',
      }),
    };
    expect(await trajectory(held, prior)).toMatchObject({
      employeesDelta: '2',
      employeesDeltaReason: null,
      netResultDelta: '10.00',
      netResultDeltaReason: null,
      turnoverDelta: null,
      turnoverDeltaReason: 'latest_not_reported',
    });
    // The original stays on the year, untouched.
    expect(held.turnover).toBe('300000000000000');
  });

  it('uses the evaluator net, never a local profit − loss (464d: profit reported, net held)', async () => {
    const latest: CompanyFinancialYear = {
      ...finYear(2024, '1100.00', '10', '120.00', null),
      qualification: assessedQualification(
        { gross_loss: 'held_profile', net_loss: 'missing', net_result: 'held_profile' },
        null
      ),
    };
    expect(await trajectory(latest, prior)).toMatchObject({
      netResultDelta: null,
      netResultDeltaReason: 'latest_not_reported',
      turnoverDelta: '100.00',
    });
    // And the net value is the evaluator's, whatever the raw components say.
    const odd: CompanyFinancialYear = {
      ...finYear(2024, '1100.00', '10', '999.00', '1.00'),
      qualification: assessedQualification({}, '70.00'),
    };
    expect((await trajectory(odd, prior))?.['netResultDelta']).toBe('20.00');
  });

  it('never uses a statement that is not assessed or whose qualification is unavailable', async () => {
    for (const reason of ['qualification_unavailable', 'no_active_policy', 'policy_unqualified']) {
      const unassessed: CompanyFinancialYear = {
        ...finYear(2024, '1100.00', '11', '60.00', '0.00'),
        qualification: notAssessedQualification(reason),
      };
      expect(await trajectory(unassessed, prior)).toMatchObject({
        employeesDelta: null,
        employeesDeltaReason: 'not_assessed',
        netResultDelta: null,
        turnoverDelta: null,
        turnoverDeltaReason: 'not_assessed',
      });
      expect(await trajectory(prior, unassessed)).toMatchObject({
        turnoverDeltaReason: 'not_assessed',
      });
    }
  });

  it('refuses to compare years evaluated under different policies', async () => {
    const latest: CompanyFinancialYear = {
      ...finYear(2024, '1100.00', '11', '60.00', '0.00'),
      qualification: assessedQualification({}, '60.00', { policySha256: 'c3'.repeat(32) }),
    };
    expect(POLICY_SHA).not.toBe('c3'.repeat(32));
    expect(await trajectory(latest, prior)).toMatchObject({
      employeesDeltaReason: 'policy_incompatible',
      netResultDeltaReason: 'policy_incompatible',
      turnoverDelta: null,
      turnoverDeltaReason: 'policy_incompatible',
    });
  });

  it('a held prior year names itself', async () => {
    const heldPrior: CompanyFinancialYear = {
      ...prior,
      qualification: assessedQualification({ employees: 'held_observation' }, '50.00'),
    };
    expect(
      await trajectory(finYear(2024, '1100.00', '11', '60.00', '0.00'), heldPrior)
    ).toMatchObject({
      employeesDelta: null,
      employeesDeltaReason: 'prior_not_reported',
      turnoverDelta: '100.00',
    });
  });
});

describe('makeCompanyFinancials rechecks the parent after every read', () => {
  const CUI = '1590082';
  const TYPED = [finYear(2024, '1100.00', '12'), finYear(2023, '1000.00', '10')];
  const LEDGER: CompanyLongFormStatement = {
    year: 2015,
    sourceSystem: 'mfp',
    filerClass: 'ir',
    sourceSnapshotId: 'mfp:situatii_financiare_2015:2015:r1',
    resourceUrl: null,
  };
  const FLAG = {
    year: 2024,
    flagCode: 'negative_where_unexpected',
    metricName: 'turnover',
    severity: 'warning',
    numericValue: '-1200.00',
    thresholdValue: '0.00',
  };
  const HOLDS = recheckOf(PUBLISHED_SCOPE);
  /**
   * The organization of the CUI is known and not public. Like the real check,
   * the recheck names it only when the CUI is among the returned ones.
   */
  const privateParent = (scope: CompanyRegistryEnvelope | null = PUBLISHED_SCOPE) =>
    vi.fn(async (_scope: CompanyRegistryEnvelope, cuis: readonly string[]) =>
      ok(
        recheckOf(
          scope,
          cuis.filter((c) => c === CUI)
        )
      )
    );
  type Reads = Pick<
    CompaniesRepository,
    'getFinancials' | 'getLongFormOnlyStatements' | 'getIfrsFormSeries'
  >;
  /** Reads that answer `rows` on the listed attempts and nothing afterwards. */
  const servedOn = (attempts: number): Reads & { calls: () => number } => {
    let calls = 0;
    return {
      calls: () => calls,
      getFinancials: vi.fn(async () => {
        calls += 1;
        return ok(calls <= attempts ? TYPED : []);
      }),
      getLongFormOnlyStatements: vi.fn(async () => ok([])),
      getIfrsFormSeries: vi.fn(async () => ok({ years: [], marks: [] })),
    };
  };

  it('captures one scope, reads, then asks once whether the parent is still public', async () => {
    const order: string[] = [];
    const captureRegistryScope = vi.fn(async () => {
      order.push('capture');
      return ok(PUBLISHED_SCOPE);
    });
    const confirmRegistryScope = vi.fn(async () => {
      order.push('confirm');
      return ok(HOLDS);
    });
    const read = (name: string, value: unknown) =>
      vi.fn(async () => {
        order.push(name);
        return ok(value);
      });
    const out = unwrap(
      await makeCompanyFinancials(
        deps({
          repo: {
            captureRegistryScope,
            confirmRegistryScope,
            getFinancials: read('typed', TYPED) as never,
            getLongFormOnlyStatements: read('ledger', [LEDGER]) as never,
            getIfrsFormSeries: read('series', { years: [], marks: [] }) as never,
          },
        }),
        CUI
      )
    );
    expect(out?.years.map((y) => y.year)).toEqual([2024, 2023]);
    expect(order[0]).toBe('capture');
    expect(order.at(-1)).toBe('confirm');
    expect([...order.slice(1, -1)].sort()).toEqual(['ledger', 'series', 'typed']);
    expect(confirmRegistryScope).toHaveBeenCalledTimes(1);
    expect(confirmRegistryScope).toHaveBeenCalledWith(PUBLISHED_SCOPE, [CUI]);
  });

  it('each kind of served row makes the CUI part of the recheck', async () => {
    const ifrsOnly = { years: [{ year: 2016 } as CompanyIfrsFormYear], marks: [] };
    for (const repo of [
      { getFinancials: vi.fn(async () => ok(TYPED)) },
      { getLongFormOnlyStatements: vi.fn(async () => ok([LEDGER])) },
      { getIfrsFormSeries: vi.fn(async () => ok(ifrsOnly)) },
    ]) {
      const confirmRegistryScope = vi.fn(async () => ok(HOLDS));
      unwrap(await makeCompanyFinancials(deps({ repo: { ...repo, confirmRegistryScope } }), CUI));
      expect(confirmRegistryScope).toHaveBeenCalledWith(PUBLISHED_SCOPE, [CUI]);
    }
  });

  it('a CUI whose organization was never public answers exactly as a CUI with no organization', async () => {
    // The reads withhold every row under a non-public organization. Whatever
    // is known or unknown about the empty parts, the answer is the one a CUI
    // with no organization gets, never a refusal that tells the two apart.
    const cases: readonly {
      ledger: readonly CompanyLongFormStatement[] | null;
      series: { years: readonly CompanyIfrsFormYear[]; marks: readonly never[] } | null;
    }[] = [
      { ledger: [], series: { years: [], marks: [] } },
      { ledger: [], series: null },
      { ledger: null, series: { years: [], marks: [] } },
      { ledger: null, series: null },
    ];
    for (const { ledger, series } of cases) {
      const reads = {
        getFinancials: vi.fn(async () => ok([])),
        getLongFormOnlyStatements: vi.fn(async () => ok(ledger)),
        getIfrsFormSeries: vi.fn(async () => ok(series)),
      };
      const withoutOrganization = await makeCompanyFinancials(deps({ repo: reads }), CUI);
      const nonPublic = await makeCompanyFinancials(
        deps({ repo: { ...reads, confirmRegistryScope: privateParent() } }),
        CUI
      );
      expect(nonPublic.isOk()).toBe(true);
      expect(unwrap(nonPublic)).toEqual(unwrap(withoutOrganization));
    }
  });

  it('rows read before the organization stopped being public are never returned', async () => {
    const reads = servedOn(1);
    const captureRegistryScope = vi.fn(async () => ok(PUBLISHED_SCOPE));
    // The first recheck finds the organization non-public; so would any later one.
    const confirmRegistryScope = privateParent();
    const res = await makeCompanyFinancials(
      deps({ repo: { ...reads, captureRegistryScope, confirmRegistryScope } }),
      CUI
    );
    // The second attempt reads nothing (the reads now withhold) and that is the answer.
    expect(unwrap(res)).toBeNull();
    expect(reads.calls()).toBe(2);
    expect(captureRegistryScope).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(res)).not.toContain('1100.00');
  });

  it('a parent still non-public with rows still served is refused, never answered', async () => {
    const reads = servedOn(99);
    const res = await makeCompanyFinancials(
      deps({ repo: { ...reads, confirmRegistryScope: privateParent() } }),
      CUI
    );
    expect(res.isErr() && res.error.type).toBe('ServiceUnavailable');
    expect(reads.calls()).toBe(2);
    expect(JSON.stringify(res)).not.toContain('1100.00');
  });

  it('a publication that moved during the read is read again once', async () => {
    const reads = servedOn(99);
    const confirmRegistryScope = vi
      .fn()
      .mockResolvedValueOnce(ok(recheckOf(MOVED_SCOPE)))
      .mockResolvedValue(ok(HOLDS));
    const out = unwrap(
      await makeCompanyFinancials(deps({ repo: { ...reads, confirmRegistryScope } }), CUI)
    );
    expect(out?.years).toHaveLength(2);
    expect(reads.calls()).toBe(2);
  });

  it('an unreadable registry still serves the statements and still checks the organization', async () => {
    const confirmRegistryScope = vi.fn(async () => ok(recheckOf(null)));
    const d: CompanyUsecaseDeps = {
      repo: sharedStubRepo(
        { getFinancials: vi.fn(async () => ok(TYPED)), confirmRegistryScope },
        UNAVAILABLE_SCOPE
      ),
      flowsRepo: deps().flowsRepo,
      meili: null,
    };
    expect(unwrap(await makeCompanyFinancials(d, CUI))?.years).toHaveLength(2);
    expect(confirmRegistryScope).toHaveBeenCalledWith(UNAVAILABLE_SCOPE, [CUI]);
    // And refuses when that check finds the organization non-public.
    const refused = await makeCompanyFinancials(
      {
        ...d,
        repo: sharedStubRepo(
          {
            getFinancials: vi.fn(async () => ok(TYPED)),
            confirmRegistryScope: privateParent(null),
          },
          UNAVAILABLE_SCOPE
        ),
      },
      CUI
    );
    expect(refused.isErr() && refused.error.type).toBe('ServiceUnavailable');
  });

  it('a failed capture, a failed read and a failed recheck are errors, never an answer', async () => {
    const boom = { type: 'Database' as const, message: 'boom' };
    for (const repo of [
      { captureRegistryScope: vi.fn(async () => err(boom)) },
      { getFinancials: vi.fn(async () => err(boom)) },
      { getLongFormOnlyStatements: vi.fn(async () => err(boom)) },
      { getIfrsFormSeries: vi.fn(async () => err(boom)) },
      {
        getFinancials: vi.fn(async () => ok(TYPED)),
        confirmRegistryScope: vi.fn(async () => err(boom)),
      },
    ]) {
      const res = await makeCompanyFinancials(deps({ repo: repo }), CUI);
      expect(res.isErr() && res.error.message).toBe('boom');
    }
  });

  describe('with what the transport decides again (the GraphQL answer)', () => {
    it('names the scope it was read under and the CUI whose rows it carries', async () => {
      const served = unwrap(
        await makeCompanyFinancialsServed(
          deps({ repo: { getFinancials: vi.fn(async () => ok(TYPED)) } }),
          `RO${CUI}`
        )
      );
      expect(served.financials?.years).toHaveLength(2);
      expect(served.scope).toBe(PUBLISHED_SCOPE);
      expect(served.servedCuis).toEqual([CUI]);
    });

    it('an answer with no row of the CUI names no CUI, known or unknown parts alike', async () => {
      for (const ledger of [[], null]) {
        const served = unwrap(
          await makeCompanyFinancialsServed(
            deps({ repo: { getLongFormOnlyStatements: vi.fn(async () => ok(ledger)) } }),
            CUI
          )
        );
        expect(served.financials?.years ?? []).toEqual([]);
        expect(served.servedCuis).toEqual([]);
      }
    });

    it('after a move it names the scope of the attempt it answers from', async () => {
      const captureRegistryScope = vi
        .fn()
        .mockResolvedValueOnce(ok(PUBLISHED_SCOPE))
        .mockResolvedValue(ok(MOVED_SCOPE));
      // The registry now reads MOVED_SCOPE: the first pin moved, the second holds.
      const confirmRegistryScope = vi.fn(async () => ok(recheckOf(MOVED_SCOPE)));
      const served = unwrap(
        await makeCompanyFinancialsServed(
          deps({ repo: { ...servedOn(99), captureRegistryScope, confirmRegistryScope } }),
          CUI
        )
      );
      expect(captureRegistryScope).toHaveBeenCalledTimes(2);
      expect(served.financials?.years).toHaveLength(2);
      expect(served.scope).toBe(MOVED_SCOPE);
      expect(confirmRegistryScope).toHaveBeenLastCalledWith(MOVED_SCOPE, [CUI]);
    });

    it('the plain answer is the same statements, without the scope', async () => {
      const repo = { getFinancials: vi.fn(async () => ok(TYPED)) };
      const served = unwrap(await makeCompanyFinancialsServed(deps({ repo }), CUI));
      expect(unwrap(await makeCompanyFinancials(deps({ repo }), CUI))).toEqual(served.financials);
    });
  });

  describe('with the quality assessment (the MCP answer)', () => {
    const assessment = { assessedYears: [2024], assessedAt: '2026-06-30', flags: [FLAG] };

    it('the one recheck waits for the assessment to answer, inside the same pin', async () => {
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const confirmRegistryScope = vi.fn(async () => ok(HOLDS));
      const getFinancialQualityAssessment = vi.fn(async () => {
        await held;
        return ok(assessment);
      });
      const captureRegistryScope = vi.fn(async () => ok(PUBLISHED_SCOPE));
      const pending = makeCompanyFinancialsAssessed(
        deps({
          repo: {
            captureRegistryScope,
            getFinancials: vi.fn(async () => ok(TYPED)),
            getFinancialQualityAssessment,
            confirmRegistryScope,
          },
        }),
        `RO${CUI}`
      );
      await vi.waitFor(() => {
        expect(getFinancialQualityAssessment).toHaveBeenCalledTimes(1);
      });
      // The repo receives the normalized CUI, like every per-CUI path.
      expect(getFinancialQualityAssessment).toHaveBeenCalledWith(CUI);
      await new Promise((resolve) => setImmediate(resolve));
      // The assessment has not answered: nothing was asked about the parent yet.
      expect(confirmRegistryScope).not.toHaveBeenCalled();
      release();
      const out = unwrap(await pending);
      expect(out.financials?.years).toHaveLength(2);
      expect(out.qualityAssessment).toEqual(assessment);
      expect(captureRegistryScope).toHaveBeenCalledTimes(1);
      expect(confirmRegistryScope).toHaveBeenCalledTimes(1);
      expect(confirmRegistryScope).toHaveBeenCalledWith(PUBLISHED_SCOPE, [CUI]);
    });

    it('the assessment read starts only after the statements answered', async () => {
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const getFinancials = vi.fn(async () => {
        await held;
        return ok(TYPED);
      });
      const getFinancialQualityAssessment = vi.fn(async () => ok(assessment));
      const pending = makeCompanyFinancialsAssessed(
        deps({ repo: { getFinancials, getFinancialQualityAssessment } }),
        CUI
      );
      await vi.waitFor(() => {
        expect(getFinancials).toHaveBeenCalledTimes(1);
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(getFinancialQualityAssessment).not.toHaveBeenCalled();
      release();
      expect(unwrap(await pending).qualityAssessment).toEqual(assessment);
      expect(getFinancialQualityAssessment).toHaveBeenCalledTimes(1);
    });

    it('a failed assessment is null beside the statements, not an error', async () => {
      const out = unwrap(
        await makeCompanyFinancialsAssessed(
          deps({
            repo: {
              getFinancials: vi.fn(async () => ok(TYPED)),
              getFinancialQualityAssessment: vi.fn(async () =>
                err({ type: 'Database' as const, message: 'boom' })
              ),
            },
          }),
          CUI
        )
      );
      expect(out.financials?.years).toHaveLength(2);
      expect(out.qualityAssessment).toBeNull();
    });

    it('flags of the CUI beside an answer with no statement row still recheck the parent', async () => {
      // The ledger is unknown, so the answer is the empty object, not null:
      // the flags would ride on it, and they are rows of this CUI.
      const reads = {
        getFinancials: vi.fn(async () => ok([])),
        getLongFormOnlyStatements: vi.fn(async () => ok(null)),
        getFinancialQualityAssessment: vi.fn(async () => ok(assessment)),
      };
      const confirmRegistryScope = privateParent();
      const res = await makeCompanyFinancialsAssessed(
        deps({ repo: { ...reads, confirmRegistryScope } }),
        CUI
      );
      expect(confirmRegistryScope).toHaveBeenCalledWith(PUBLISHED_SCOPE, [CUI]);
      expect(res.isErr() && res.error.type).toBe('ServiceUnavailable');
      expect(JSON.stringify(res)).not.toContain('negative_where_unexpected');
    });

    it('no statement at all reads no assessment and asks about no CUI', async () => {
      const confirmRegistryScope = privateParent();
      const getFinancialQualityAssessment = vi.fn(async () => ok(assessment));
      const out = unwrap(
        await makeCompanyFinancialsAssessed(
          deps({ repo: { getFinancialQualityAssessment, confirmRegistryScope } }),
          CUI
        )
      );
      expect(out).toEqual({ financials: null, qualityAssessment: null });
      // Nothing to assess: the read is not started, whatever the CUI's organization is.
      expect(getFinancialQualityAssessment).not.toHaveBeenCalled();
      expect(confirmRegistryScope).toHaveBeenCalledWith(PUBLISHED_SCOPE, []);
    });

    it('an invalid CUI is refused before any read', async () => {
      const captureRegistryScope = vi.fn(async () => ok(PUBLISHED_SCOPE));
      const getFinancialQualityAssessment = vi.fn(async () => ok(assessment));
      const d = deps({ repo: { captureRegistryScope, getFinancialQualityAssessment } });
      for (const res of [
        await makeCompanyFinancialsAssessed(d, 'not-a-cui'),
        await makeCompanyFinancialsServed(d, 'not-a-cui'),
      ]) {
        expect(res.isErr() && res.error.type).toBe('InvalidInput');
      }
      expect(captureRegistryScope).not.toHaveBeenCalled();
      expect(getFinancialQualityAssessment).not.toHaveBeenCalled();
    });

    it('a failed statements read reads no assessment', async () => {
      const getFinancialQualityAssessment = vi.fn(async () => ok(assessment));
      const res = await makeCompanyFinancialsAssessed(
        deps({
          repo: {
            getFinancials: vi.fn(async () => err({ type: 'Database' as const, message: 'boom' })),
            getFinancialQualityAssessment,
          },
        }),
        CUI
      );
      expect(res.isErr() && res.error.type).toBe('Database');
      expect(getFinancialQualityAssessment).not.toHaveBeenCalled();
    });
  });
});

describe('diffRegistryEditions (pure two-edition observation-set diff)', () => {
  type Values = Partial<Record<CompanyRegistrationField, readonly [string, string][]>>;
  const side = (
    editionId: string,
    date: string,
    inEdition: boolean,
    values: Values = {}
  ): CompanyRegistrationEditionSide => {
    const of = (field: CompanyRegistrationField) =>
      (values[field] ?? []).map(([key, display]) => ({ key, display }));
    return {
      editionId,
      sourcePublishedAt: date,
      inEdition,
      values: {
        legalName: of('legalName'),
        legalForm: of('legalForm'),
        county: of('county'),
        locality: of('locality'),
      },
      valuesComplete: true,
    };
  };
  const ACME: Values = {
    legalName: [['ACME S.R.L.', 'ACME S.R.L.']],
    legalForm: [['SRL', 'SRL']],
    county: [['IS', 'Iași']],
    locality: [['95060', 'Iași']],
  };
  const data = (
    earlier: CompanyRegistrationEditionSide | null,
    later: CompanyRegistrationEditionSide | null
  ): CompanyRegistrationDiffData => ({ registry: PUBLISHED_SCOPE, later, earlier });

  it('UNCHANGED when both editions show identical public value sets; carries both editions', () => {
    const d = diffRegistryEditions(
      data(side('6', '2026-05-06', true, ACME), side('7', '2026-07-08', true, ACME))
    );
    expect(d).toMatchObject({
      status: 'unchanged',
      reason: null,
      changes: [],
      fromEditionId: '6',
      toEditionId: '7',
      fromCaptureDate: '2026-05-06',
      toCaptureDate: '2026-07-08',
    });
  });

  it('CHANGED lists exactly the moved fields, reporting the editions’ display values', () => {
    const d = diffRegistryEditions(
      data(
        side('6', '2026-05-06', true, ACME),
        side('7', '2026-07-08', true, {
          ...ACME,
          legalName: [['ACME TRADING S.R.L.', 'ACME TRADING S.R.L.']],
          county: [['CJ', 'Cluj']],
        })
      )
    );
    expect(d.status).toBe('changed');
    expect(d.changes).toEqual([
      { field: 'legalName', from: 'ACME S.R.L.', to: 'ACME TRADING S.R.L.' },
      { field: 'county', from: 'Iași', to: 'Cluj' },
    ]);
  });

  it('compares exact public display text (no normalization damper invents sameness)', () => {
    const d = diffRegistryEditions(
      data(
        side('6', '2026-05-06', true, ACME),
        side('7', '2026-07-08', true, { ...ACME, legalName: [['Acme S.R.L.', 'Acme S.R.L.']] })
      )
    );
    expect(d.status).toBe('changed');
  });

  it('absent -> value transitions are changes (from: null)', () => {
    const noForm: Values = { ...ACME, legalForm: [] };
    const d = diffRegistryEditions(
      data(side('6', '2026-05-06', true, noForm), side('7', '2026-07-08', true, ACME))
    );
    expect(d.changes).toEqual([{ field: 'legalForm', from: null, to: 'SRL' }]);
  });

  it('APPEARED / DISAPPEARED only between two editions, as profile presence (no legal inference)', () => {
    expect(
      diffRegistryEditions(
        data(side('6', '2026-05-06', false), side('7', '2026-07-08', true, ACME))
      ).status
    ).toBe('appeared');
    expect(
      diffRegistryEditions(
        data(side('6', '2026-05-06', true, ACME), side('7', '2026-07-08', false))
      ).status
    ).toBe('disappeared');
  });

  it('the FIRST edition is not comparable — never an appearance or a disappearance', () => {
    const present = diffRegistryEditions(data(null, side('7', '2026-07-08', true, ACME)));
    expect(present).toMatchObject({ status: 'not_comparable', reason: 'first_edition' });
    const absent = diffRegistryEditions(data(null, side('7', '2026-07-08', false)));
    expect(absent).toMatchObject({ status: 'not_comparable', reason: 'not_in_edition' });
  });

  it('NOT_COMPARABLE when the CUI has no profile in either edition, or no edition is published', () => {
    expect(
      diffRegistryEditions(data(side('6', '2026-05-06', false), side('7', '2026-07-08', false)))
    ).toMatchObject({ status: 'not_comparable', reason: 'not_in_either_edition' });
    expect(
      diffRegistryEditions({ registry: UNPUBLISHED_SCOPE, later: null, earlier: null })
    ).toMatchObject({ status: 'not_comparable', reason: 'registry_unpublished' });
  });

  it('AMBIGUOUS when a field holds several public values on a side and the sets differ', () => {
    const d = diffRegistryEditions(
      data(
        side('6', '2026-05-06', true, ACME),
        side('7', '2026-07-08', true, {
          ...ACME,
          legalName: [
            ['ACME S.R.L.', 'ACME S.R.L.'],
            ['CANIFORT PREST SRL', 'CANIFORT PREST SRL'],
          ],
        })
      )
    );
    expect(d.status).toBe('ambiguous');
    expect(d.changes).toEqual([]);
    // Identical multi-value sets on both sides are simply unchanged.
    const both = {
      ...ACME,
      legalName: [
        ['A', 'A'],
        ['B', 'B'],
      ] as [string, string][],
    };
    expect(
      diffRegistryEditions(
        data(side('6', '2026-05-06', true, both), side('7', '2026-07-08', true, both))
      ).status
    ).toBe('unchanged');
  });
});

describe('makeCompanyRegistrationDiff', () => {
  it('normalizes the CUI and returns the computed diff under the pinned scope', async () => {
    const getRegistrationDiffData = vi.fn(async () =>
      ok({
        registry: PUBLISHED_SCOPE,
        earlier: {
          editionId: '6',
          sourcePublishedAt: '2026-05-06',
          inEdition: false,
          values: { legalName: [], legalForm: [], county: [], locality: [] },
          valuesComplete: true,
        },
        later: {
          editionId: '7',
          sourcePublishedAt: '2026-07-08',
          inEdition: true,
          values: {
            legalName: [{ key: 'NOVA S.R.L.', display: 'NOVA S.R.L.' }],
            legalForm: [],
            county: [],
            locality: [],
          },
          valuesComplete: true,
        },
      })
    );
    const d = deps({ repo: { getRegistrationDiffData: getRegistrationDiffData } });
    const res = await makeCompanyRegistrationDiff(d, 'RO2816464');
    expect(res.isOk()).toBe(true);
    expect(res._unsafeUnwrap().status).toBe('appeared');
    expect(getRegistrationDiffData).toHaveBeenCalledWith('2816464', PUBLISHED_SCOPE);
  });

  it('rejects an invalid CUI without touching the repo', async () => {
    const getRegistrationDiffData = vi.fn();
    const d = deps({ repo: { getRegistrationDiffData: getRegistrationDiffData } });
    const res = await makeCompanyRegistrationDiff(d, 'not-a-cui');
    expect(res.isErr()).toBe(true);
    expect(getRegistrationDiffData).not.toHaveBeenCalled();
  });
});

describe('makeCompanyList', () => {
  it('normalizes filter.cui (eq + in) at the boundary', async () => {
    const listCompanies = vi.fn(async () => ok({ rows: [], total: 0, estimated: false }));
    const d = deps({ repo: { listCompanies } });
    await makeCompanyList(d, {
      filter: { cui: { in: ['RO2816464', '4505500'] } },
      sort: 'name',
      page: { page: 1, pageSize: 20 },
    });
    const calls = listCompanies.mock.calls as unknown as [{ cui: { in: string[] } }][];
    const passed = calls[0]?.[0];
    expect(passed?.cui.in).toEqual(['2816464', '4505500']);
  });

  it('rejects an un-normalizable cui filter value', async () => {
    const res = await makeCompanyList(deps(), {
      filter: { cui: { eq: 'xx' } },
      sort: 'name',
      page: { page: 1, pageSize: 20 },
    });
    expect(res.isErr()).toBe(true);
  });

  it('q ANDs the resolved CUIs into filter.cui.in and runs listCompanies (filters + pagination apply); carries the degraded caveat', async () => {
    const resolveByName = vi.fn(async () =>
      ok({ hits: [nameHit('2816464', 'DEDEMAN SRL')], degraded: true })
    );
    const listCompanies = vi.fn(async () =>
      ok({
        rows: [
          {
            cui: '2816464',
            orgId: '1',
            name: 'DEDEMAN SRL',
            nameSource: 'onrc_edition' as const,
            legalForm: 'SRL',
            headlineStatus: null,
            county: 'Bacău',
            vatPayer: true,
            declaredFiscallyInactive: false,
            registrationDate: null,
            registrationDatePresent: false,
            registryCuiState: 'in_edition' as const,
            hasActiveObservation: true,
            statusBasis: 'multiple_values' as const,
            countyBasis: 'single_observation' as const,
            recordedDateBasis: 'missing' as const,
          },
        ],
        total: 1,
        estimated: false,
      })
    );
    const d = deps({ repo: { resolveByName, listCompanies } });
    const res = await makeCompanyList(d, {
      filter: { status: { in: ['1048'] } },
      q: 'dedeman',
      sort: 'name',
      page: { page: 1, pageSize: 20 },
    });
    expect(res.isOk()).toBe(true);
    expect(resolveByName).toHaveBeenCalled();
    const calls = listCompanies.mock.calls as unknown as [
      { cui: { in: string[] }; status: { in: string[] } },
    ][];
    const passed = calls[0]?.[0];
    expect(passed?.cui.in).toEqual(['2816464']); // name-resolved CUIs ANDed in
    expect(passed?.status.in).toEqual(['1048']); // original filter preserved
    expect(unwrap(res).caveats[0]).toContain('degraded');
    // Name resolution and the page read share ONE pinned scope, echoed back.
    expect((resolveByName.mock.calls[0] as unknown[])[3]).toBe(PUBLISHED_SCOPE);
    expect((listCompanies.mock.calls[0] as unknown[])[3]).toBe(PUBLISHED_SCOPE);
    expect(unwrap(res).registry).toBe(PUBLISHED_SCOPE);
    expect(unwrap(res).scopeKey).toBe('onrc:published:7:3:11');
  });

  it('q with no name matches returns an empty page (does not list everything)', async () => {
    const resolveByName = vi.fn(async () => ok({ hits: [], degraded: false }));
    const listCompanies = vi.fn(async () => ok({ rows: [], total: 0, estimated: false }));
    const d = deps({ repo: { resolveByName, listCompanies } });
    const res = await makeCompanyList(d, {
      filter: {},
      q: 'zzzznomatch',
      sort: 'name',
      page: { page: 1, pageSize: 20 },
    });
    expect(unwrap(res).total).toBe(0);
    expect(listCompanies).not.toHaveBeenCalled();
  });

  it('discloses name-candidate truncation: a full-cap resolve marks the total estimated + caveat (D6)', async () => {
    const cappedHits = Array.from({ length: 50 }, (_, i) =>
      nameHit(String(1000 + i), `CO ${String(i)}`)
    );
    const resolveByName = vi.fn(async () => ok({ hits: cappedHits, degraded: false }));
    const listCompanies = vi.fn(async () => ok({ rows: [], total: 50, estimated: false }));
    const d = deps({ repo: { resolveByName, listCompanies } });
    const res = await makeCompanyList(d, {
      filter: {},
      q: 'popular name',
      sort: 'name',
      page: { page: 1, pageSize: 20 },
    });
    expect(resolveByName).toHaveBeenCalledWith('popular name', 50, null, PUBLISHED_SCOPE); // repo clamps at 50 — never ask for more
    expect(unwrap(res).totalEstimated).toBe(true);
    expect(unwrap(res).caveats.some((c) => c.includes('cap'))).toBe(true);
    // The two estimates stay apart: the candidate cap fired, the count did not (CQA-17).
    expect(unwrap(res).nameCandidateCapped).toBe(true);
    expect(unwrap(res).countCapped).toBe(false);
  });

  it('a capped name resolution with no surviving candidate still flags the cap, not the count', async () => {
    const cappedHits = Array.from({ length: 50 }, (_, i) =>
      nameHit(String(1000 + i), `CO ${String(i)}`)
    );
    const resolveByName = vi.fn(async () => ok({ hits: cappedHits, degraded: false }));
    const listCompanies = vi.fn(async () => ok({ rows: [], total: 0, estimated: false }));
    const d = deps({ repo: { resolveByName, listCompanies } });
    const res = await makeCompanyList(d, {
      filter: { cui: { in: ['7'] } },
      q: 'popular name',
      sort: 'name',
      page: { page: 1, pageSize: 20 },
    });
    expect(listCompanies).not.toHaveBeenCalled();
    expect(unwrap(res)).toMatchObject({
      total: 0,
      totalEstimated: true,
      nameCandidateCapped: true,
      countCapped: false,
    });
  });

  it('a capped count without q flags the count, not the candidate cap', async () => {
    const listCompanies = vi.fn(async () => ok({ rows: [], total: 10_000, estimated: true }));
    const d = deps({ repo: { listCompanies } });
    const res = await makeCompanyList(d, {
      filter: {},
      sort: 'name',
      page: { page: 1, pageSize: 20 },
    });
    expect(unwrap(res)).toMatchObject({
      totalEstimated: true,
      countCapped: true,
      nameCandidateCapped: false,
    });
  });

  it('below-cap name resolution stays exact (no spurious estimate)', async () => {
    const resolveByName = vi.fn(async () =>
      ok({ hits: [nameHit('2816464', 'A')], degraded: false })
    );
    const listCompanies = vi.fn(async () => ok({ rows: [], total: 1, estimated: false }));
    const d = deps({ repo: { resolveByName, listCompanies } });
    const res = await makeCompanyList(d, {
      filter: {},
      q: 'dedeman',
      sort: 'name',
      page: { page: 1, pageSize: 20 },
    });
    expect(unwrap(res).totalEstimated).toBe(false);
    expect(unwrap(res).caveats).toHaveLength(0);
  });

  it('rejects an empty in: [] (which the kernel composer would silently drop to match-all)', async () => {
    const res = await makeCompanyList(deps(), {
      filter: { status: { in: [] } },
      sort: 'name',
      page: { page: 1, pageSize: 20 },
    });
    expect(res.isErr()).toBe(true);
    expect((res as { error: ApiError }).error.type).toBe('InvalidInput');
  });
});

describe('makeCompanyResolve', () => {
  it('regnum returns the two-hop list and flags ambiguity at >1', async () => {
    const findByRegistrationNumber = vi.fn(async () =>
      ok([regnumHit('11', 'A'), regnumHit('22', 'B')])
    );
    const d = deps({ repo: { findByRegistrationNumber } });
    const res = await makeCompanyResolve(d, 'regnum', 'J40/9216/2018', 10);
    expect(unwrap(res).matches).toHaveLength(2);
    expect(unwrap(res).ambiguous).toBe(true);
    // Resolved under one pinned scope, reported with the answer.
    expect(findByRegistrationNumber).toHaveBeenCalledWith('J40/9216/2018', PUBLISHED_SCOPE);
    expect(unwrap(res).registry).toBe(PUBLISHED_SCOPE);
  });

  it('name surfaces the degraded flag from the repo', async () => {
    const resolveByName = vi.fn(async () => ok({ hits: [], degraded: true }));
    const d = deps({ repo: { resolveByName } });
    const res = await makeCompanyResolve(d, 'name', 'x', 5);
    expect((res as { value: { degraded: boolean } }).value.degraded).toBe(true);
  });
});

describe('withheld identifiers (>10 digits, CNP-shaped — P0 containment 2026-07-22)', () => {
  // Synthetic test constants — no real identifier values.
  const WITHHELD_13 = '9999999999999';
  const WITHHELD_11 = '99999999999';

  it('classifies by length: >10 digits withheld, ≤10 served', () => {
    expect(isWithheldCompanyIdentifier(WITHHELD_11)).toBe(true);
    expect(isWithheldCompanyIdentifier(WITHHELD_13)).toBe(true);
    expect(isWithheldCompanyIdentifier('9999999999')).toBe(false); // 10 digits
    expect(isWithheldCompanyIdentifier('2816464')).toBe(false);
  });

  it('every by-CUI usecase rejects with the SAME typed InvalidInput and no repo/flows round-trip', async () => {
    const getProfileData = vi.fn();
    const getFinancials = vi.fn();
    const getFlowSummary = vi.fn();
    const getIncomingMoney = vi.fn();
    const getLongFormOnlyStatements = vi.fn();
    const getIfrsFormSeries = vi.fn();
    const d = deps({
      repo: {
        getProfileData: getProfileData as never,
        getFinancials: getFinancials as never,
        getLongFormOnlyStatements: getLongFormOnlyStatements as never,
        getIfrsFormSeries: getIfrsFormSeries as never,
      },
      flows: {
        getFlowSummary: getFlowSummary as never,
        getIncomingMoney: getIncomingMoney as never,
      },
    });
    const results = [
      await makeCompanyProfile(d, WITHHELD_13),
      await makeCompanyProfileData(d, WITHHELD_13),
      await makeCompanyFinancials(d, WITHHELD_11),
      await makeCompanyPublicMoney(d, WITHHELD_13),
      await makeCompanyFinancialsServed(d, WITHHELD_11),
      await makeCompanyFinancialsAssessed(d, WITHHELD_13),
      await makeCompanyRegistrationDiff(d, WITHHELD_13),
    ];
    for (const res of results) {
      expect(res.isErr()).toBe(true);
      const error = (res as { error: ApiError }).error;
      expect(error.type).toBe('InvalidInput');
      expect(error.message).toContain('not served');
    }
    expect(getProfileData).not.toHaveBeenCalled();
    expect(getFinancials).not.toHaveBeenCalled();
    expect(getLongFormOnlyStatements).not.toHaveBeenCalled();
    expect(getIfrsFormSeries).not.toHaveBeenCalled();
    expect(getFlowSummary).not.toHaveBeenCalled();
    expect(getIncomingMoney).not.toHaveBeenCalled();
  });

  it('rejects withheld values in filter.cui eq AND exclude.cui (a probe would confirm existence)', async () => {
    const page = { page: 1, pageSize: 20 };
    // Inclusion `cui.in` is deliberately NOT here — it is a batch resolution,
    // not a probe, and is covered by the two tests below.
    const cases = [
      { cui: { eq: WITHHELD_13 } },
      { exclude: { cui: { eq: WITHHELD_13 } } },
      { exclude: { cui: { in: [WITHHELD_11] } } },
    ];
    for (const filter of cases) {
      const res = await makeCompanyList(deps(), { filter, sort: 'name', page });
      expect(res.isErr()).toBe(true);
      expect((res as { error: ApiError }).error.type).toBe('InvalidInput');
    }
  });

  it('drops withheld ids from an inclusion cui.in and serves the rest (one bad id must not blank a batch)', async () => {
    const listCompanies = vi.fn(async () => ok({ rows: [], total: 0, estimated: false }));
    const res = await makeCompanyList(deps({ repo: { listCompanies } }), {
      filter: { cui: { in: ['2816464', WITHHELD_11, WITHHELD_13] } },
      sort: 'name',
      page: { page: 1, pageSize: 20 },
    });

    expect(res.isOk()).toBe(true);
    expect(
      (res as unknown as { value: { caveats: readonly string[] } }).value.caveats.join(' ')
    ).toContain('not served');
    // The withheld ids must never reach SQL — dropped at the usecase boundary.
    const calls = listCompanies.mock.calls as unknown as [{ cui: { in: string[] } }][];
    expect(calls[0]?.[0].cui.in).toEqual(['2816464']);
  });

  it('answers an EMPTY page when every requested id is withheld (an empty `in` compiles to no predicate)', async () => {
    const listCompanies = vi.fn(async () => ok({ rows: [], total: 0, estimated: false }));
    const res = await makeCompanyList(deps({ repo: { listCompanies } }), {
      filter: { cui: { in: [WITHHELD_11, WITHHELD_13] } },
      sort: 'name',
      page: { page: 1, pageSize: 20 },
    });

    expect(res.isOk()).toBe(true);
    expect((res as unknown as { value: { total: number } }).value.total).toBe(0);
    // The load-bearing assertion: an all-withheld batch must NOT reach the repo,
    // where an emptied `in` would drop the predicate and scan the whole table.
    expect(listCompanies).not.toHaveBeenCalled();
  });

  it('drops withheld CUIs from name-resolved hits on the list path (empty page, not a leak)', async () => {
    const resolveByName = vi.fn(async () =>
      ok({ hits: [nameHit(WITHHELD_13, 'X PFA')], degraded: false })
    );
    const listCompanies = vi.fn(async () => ok({ rows: [], total: 0, estimated: false }));
    const d = deps({ repo: { resolveByName, listCompanies } });
    const res = await makeCompanyList(d, {
      filter: {},
      q: 'x',
      sort: 'name',
      page: { page: 1, pageSize: 20 },
    });
    expect(unwrap(res).total).toBe(0);
    expect(listCompanies).not.toHaveBeenCalled(); // never queries with the withheld CUI
  });

  it('drops withheld hits from resolve (name + regnum) and recomputes ambiguity', async () => {
    const resolveByName = vi.fn(async () =>
      ok({ hits: [nameHit('2816464', 'A'), nameHit(WITHHELD_13, 'W PFA')], degraded: false })
    );
    const findByRegistrationNumber = vi.fn(async () => ok([regnumHit(WITHHELD_11, 'R PFA')]));
    const d = deps({ repo: { resolveByName, findByRegistrationNumber } });
    const nameRes = unwrap(await makeCompanyResolve(d, 'name', 'x', 10));
    expect(nameRes.matches).toHaveLength(1);
    expect(nameRes.matches[0]?.cui).toBe('2816464');
    expect(nameRes.ambiguous).toBe(false); // 1 surviving hit, not 2
    const regnumRes = unwrap(await makeCompanyResolve(d, 'regnum', 'F0/0/0', 10));
    expect(regnumRes.matches).toHaveLength(0);
  });

  it('contributor answers absence (null, not error) for withheld CUIs — no badge, nothing confirmed', async () => {
    const presenceCounts = vi.fn();
    const profileSlicesForCuis = vi.fn();
    const captureRegistryScope = vi.fn();
    const contributor = makeCompaniesContributor(
      stubRepo({
        presenceCounts: presenceCounts as never,
        profileSlicesForCuis: profileSlicesForCuis as never,
        captureRegistryScope: captureRegistryScope as never,
      })
    );
    expect(unwrap(await contributor.presenceFor(WITHHELD_13))).toBeNull();
    const slice = contributor.profileSlice;
    expect(slice).toBeDefined();
    if (slice !== undefined) expect(unwrap(await slice(WITHHELD_13))).toBeNull();
    expect(presenceCounts).not.toHaveBeenCalled();
    expect(profileSlicesForCuis).not.toHaveBeenCalled();
    // Not even a registry scope is captured for a withheld identifier.
    expect(captureRegistryScope).not.toHaveBeenCalled();
  });
});

describe('error propagation', () => {
  it('surfaces a repo Database error from the profile usecase', async () => {
    const dbErr: ApiError = { type: 'Database', message: 'boom' };
    const d = deps({
      repo: {
        getProfileData: vi.fn(async (): Promise<Result<CompanyProfileData | null, ApiError>> =>
          err(dbErr)
        ),
      },
    });
    const res = await makeCompanyProfile(d, '2816464');
    expect((res as { error: ApiError }).error.type).toBe('Database');
  });
});
