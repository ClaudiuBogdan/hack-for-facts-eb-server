/**
 * A full `CompaniesRepository` stub over in-memory answers (no mocking
 * library: plain `vi.fn` spies). The registry scope half captures
 * `PUBLISHED_SCOPE` and rechecks as holding unless overridden.
 */

import { ok } from 'neverthrow';
import { vi } from 'vitest';

import { PUBLISHED_SCOPE, recheckOf } from './registry-fixtures.js';

import type { CompaniesRepository } from '@/modules/companies/core/ports.js';
import type { CompanyRegistryEnvelope } from '@/modules/companies/core/registry.js';
import type { FlowsRepo } from '@/modules/shared/index.js';

export const stubRepo = (
  over: Partial<CompaniesRepository> = {},
  scope: CompanyRegistryEnvelope = PUBLISHED_SCOPE
): CompaniesRepository => ({
  captureRegistryScope: vi.fn(async () => ok(scope)),
  confirmRegistryScope: vi.fn(async () => ok(recheckOf(scope))),
  getProfileData: vi.fn(async () => ok(null)),
  getFinancials: vi.fn(async () => ok([])),
  // Known: no long-format-only statement (null would mean "unknown").
  getLongFormOnlyStatements: vi.fn(async () => ok([])),
  // Known: no IFRS-file year and no marked typed year (null would mean "unknown").
  getIfrsFormSeries: vi.fn(async () => ok({ years: [], marks: [] })),
  getFinancialQualityAssessment: vi.fn(async () =>
    ok({ assessedYears: [], assessedAt: null, flags: [] })
  ),
  getRegistrationDiffData: vi.fn(async (_cui: string, s: CompanyRegistryEnvelope) =>
    ok({ registry: s, later: null, earlier: null })
  ),
  getActivityEvidence: vi.fn(async () => ok(null)),
  // The main-activity feature is optional: by default this runtime cannot read it.
  getMainActivity: vi.fn(async () =>
    ok({
      assignment: { state: 'unavailable' as const },
      flags: { state: 'not_requested' as const },
    })
  ),
  readMainActivityWitness: vi.fn(async () => ok('unavailable')),
  getMainActivityHistory: vi.fn(async () => ok({ state: 'unavailable' as const })),
  readMainActivityHistoryVisibility: vi.fn(async () => ok(new Map<string, string>())),
  listCompanies: vi.fn(async () => ok({ rows: [], total: 0, estimated: false })),
  countCompanies: vi.fn(async () => ok(0)),
  resolveByName: vi.fn(async () => ok({ hits: [], degraded: false })),
  findByRegistrationNumber: vi.fn(async () => ok([])),
  resolveCaen: vi.fn(async () => ok([])),
  resolveCounty: vi.fn(async () => ok([])),
  countBy: vi.fn(async () =>
    ok({
      groups: [],
      denominator: 0,
      coverage: { territoryMatched: null, territoryUnmatched: null, note: '' },
    })
  ),
  servedCompanyCuis: vi.fn(async () => ok(new Set<string>())),
  presenceCounts: vi.fn(async () => ok(null)),
  profileSlicesForCuis: vi.fn(async () => ok(new Map())),
  publishedEditions: vi.fn(async () => ok([])),
  ...over,
});

export const stubFlows = (): FlowsRepo => ({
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
});
