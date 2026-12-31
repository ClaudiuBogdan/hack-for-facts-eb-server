/**
 * Every paged surface of the API and its paging access (owner decisions, 1 Dec 2026).
 *
 * `gated`: the index lists (legislation, procurement, companies, institutions and entities, NGOs,
 * public enterprises, justice, PNRR, parliament and elections lists): an anonymous caller reads the
 * first page only, at most 100 rows. `open`: unchanged, for the reason given. Every paging argument
 * the API takes must be declared here; `tests/integration/paging-registry.test.ts` fails otherwise.
 * Generated from the composed app's schema and tool list, then reviewed; keep it sorted.
 */

import type { PagedSurface } from '../modules/shared/index.js';

export const PAGED_SURFACES: readonly PagedSurface[] = [
  {
    transport: 'graphql',
    name: 'FundingSource.executionLineItems',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'offset' },
    ],
    reason: "One record's own list on its detail page.",
  },
  {
    transport: 'graphql',
    name: 'InsDimension.values',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'offset' },
    ],
    reason: "One record's own list on its detail page.",
  },
  {
    transport: 'graphql',
    name: 'LegalAct.incomingAnchors',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: "One act's or issue's own content (single document).",
  },
  {
    transport: 'graphql',
    name: 'LegalAct.links',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: "One act's or issue's own content (single document).",
  },
  {
    transport: 'graphql',
    name: 'MoIssue.contents',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'ParliamentCommitteeDetail.documents',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: "One record's own list on its detail page.",
  },
  {
    transport: 'graphql',
    name: 'ParliamentMember.controlItems',
    access: 'open',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
    reason: "One record's own list on its detail page.",
  },
  {
    transport: 'graphql',
    name: 'ParliamentMember.initiatives',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'graphql',
    name: 'ParliamentMember.speeches',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'graphql',
    name: 'ParliamentMember.speechesConnection',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'ParliamentMember.votes',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'ParliamentVote.ballots',
    // The GraphQL guard exempts a direct vote lookup. Ballots nested in a browse result stay gated.
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'PublicEnterpriseProfile.indicators',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: "One record's own list on its detail page.",
  },
  {
    transport: 'graphql',
    name: 'Query.aggregatedLineItems',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'offset' },
    ],
    reason: 'Public-entity budget line items: owner exemption (1 Dec).',
  },
  {
    transport: 'graphql',
    name: 'Query.budgetAggregateByClassification',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Chart aggregate: bounded top-N buckets.',
  },
  {
    transport: 'graphql',
    name: 'Query.budgetApprovedRecords',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: 'Budget catalog or national budget reading, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.budgetCommitmentLineItems',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: 'Budget catalog or national budget reading, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.budgetCommitmentPeriods',
    access: 'open',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
    reason: 'Budget catalog or national budget reading, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.budgetCommitmentRanking',
    access: 'gated',
    args: [{ kind: 'size', path: 'limit' }],
  },
  {
    transport: 'graphql',
    name: 'Query.budgetEconomicClassifications',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Budget catalog or national budget reading, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.budgetEntityRanking',
    access: 'gated',
    args: [{ kind: 'size', path: 'limit' }],
  },
  {
    transport: 'graphql',
    name: 'Query.budgetEntityRankingPage',
    access: 'gated',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'offset' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.budgetExecutionLineItems',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: 'Public-entity budget line items: owner exemption (1 Dec).',
  },
  {
    transport: 'graphql',
    name: 'Query.budgetExecutionObservations',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: 'Budget catalog or national budget reading, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.budgetFunctionalClassifications',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Budget catalog or national budget reading, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.budgetReports',
    access: 'open',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
    reason: 'Budget catalog or national budget reading, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.budgetResolve',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'graphql',
    name: 'Query.budgetSectors',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'offset' },
    ],
    reason: 'Budget catalog or national budget reading, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.budgetVsExecution',
    access: 'open',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
    reason: 'Budget catalog or national budget reading, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.companies',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.companyAnalysisBreakdown',
    access: 'open',
    args: [{ kind: 'size', path: 'topN' }],
    reason: 'Chart aggregate: bounded top-N buckets.',
  },
  {
    transport: 'graphql',
    name: 'Query.companyAnalysisRecords',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.companyAnafSecondaryLinks',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: "One taxpayer's dated secondary establishments.",
  },
  {
    transport: 'graphql',
    name: 'Query.companyMainActivityHistory',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: "One company's own history.",
  },
  {
    transport: 'graphql',
    name: 'Query.companyResolve',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'graphql',
    name: 'Query.companyResolveResult',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'graphql',
    name: 'Query.courtAuditReports',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.economicClassifications',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'offset' },
    ],
    reason: 'Budget catalog or national budget reading, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.electionCompetitors',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.electionContests',
    access: 'open',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
    reason:
      'Races with leader, runner-up and margin; the county charts read them whole (owner, 1 Dec, knowingly). Full results and competitors stay gated.',
  },
  {
    transport: 'graphql',
    name: 'Query.electionEvents',
    access: 'open',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
    reason: 'Small catalog of election events.',
  },
  {
    transport: 'graphql',
    name: 'Query.electionIssueDescriptions',
    access: 'open',
    args: [],
    reason: 'Unpaged glossary of public elections issue codes.',
  },
  {
    transport: 'graphql',
    name: 'Query.electionResultScopes',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.electionUatTable',
    access: 'open',
    args: [],
    reason: 'Unpaged public UAT analysis for one occurrence and office.',
  },
  {
    transport: 'graphql',
    name: 'Query.entityAnalytics',
    access: 'gated',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'offset' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.eurostatDatasets',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'after' },
    ],
    reason: 'Statistics (Eurostat): chart series and pickers, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.eurostatDimensionValues',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'after' },
    ],
    reason: 'Statistics (Eurostat): chart series and pickers, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.eurostatSeries',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'after' },
    ],
    reason: 'Statistics (Eurostat): chart series and pickers, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.functionalClassifications',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'offset' },
    ],
    reason: 'Budget catalog or national budget reading, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.fundingSources',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'offset' },
    ],
    reason: 'Budget catalog or national budget reading, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.insContexts',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'offset' },
    ],
    reason: 'Statistics (INS): chart series and pickers, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.insDatasetDimensionValues',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'offset' },
    ],
    reason: 'Statistics (INS): chart series and pickers, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.datasets',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'offset' },
    ],
    reason:
      "Static chart datasets (bundled YAML): the chart editor's static series picker, not an index list.",
  },
  {
    transport: 'graphql',
    name: 'Query.insDatasets',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'offset' },
    ],
    reason: 'Statistics (INS): chart series and pickers, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.insObservations',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'offset' },
    ],
    reason: 'Statistics (INS): chart series and pickers, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.insTerritories',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'offset' },
    ],
    reason: 'Statistics (INS): chart series and pickers, not an index list.',
  },
  {
    transport: 'graphql',
    name: 'Query.judicialCases',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.judicialCasesCitingAct',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.judicialCompanyLitigationCases',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.judicialDecisionResolve',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'graphql',
    name: 'Query.judicialDecisionSubjectLinks',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.judicialDecisions',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.judicialResolve',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'graphql',
    name: 'Query.legalActCounts',
    access: 'open',
    args: [{ kind: 'size', path: 'topN' }],
    reason: 'Chart aggregate: bounded top-N buckets.',
  },
  {
    transport: 'graphql',
    name: 'Query.legalActs',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.legalAnalytics',
    access: 'gated',
    args: [
      { kind: 'size', path: 'args.limit' },
      { kind: 'size', path: 'args.top' },
      { kind: 'cursor', path: 'args.cursor' },
    ],
    when: { path: 'view', equals: 'ACTS' },
  },
  {
    transport: 'graphql',
    name: 'Query.legalDocumentOutline',
    access: 'open',
    args: [
      { kind: 'size', path: 'first', defaultSize: 200 },
      { kind: 'cursor', path: 'after' },
    ],
    reason:
      "One document's own table of contents, read in full beside its text (at most 500 a page); act lists, search and recent changes stay gated.",
  },
  {
    transport: 'graphql',
    name: 'Query.legalRecentChanges',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.legalResolve',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'graphql',
    name: 'Query.legalSearch',
    access: 'gated',
    args: [{ kind: 'size', path: 'limit' }],
  },
  {
    transport: 'graphql',
    name: 'Query.moEdges',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: "Outside the owner's index-list gate (1 Dec).",
  },
  {
    transport: 'graphql',
    name: 'Query.moIssues',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.moPublications',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.moResolve',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'graphql',
    name: 'Query.ngoFinder',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: 'Requires a permission, checked by the query itself.',
  },
  {
    transport: 'graphql',
    name: 'Query.ngoRegistryRecords',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.parliamentAgendas',
    access: 'open',
    args: [
      { kind: 'offset', path: 'offset' },
      { kind: 'size', path: 'limit' },
    ],
    reason:
      'Parliament list outside the gated lists (agendas, control items, sittings, committees).',
  },
  {
    transport: 'graphql',
    name: 'Query.parliamentBills',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.parliamentCommittees',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason:
      'Parliament list outside the gated lists (agendas, control items, sittings, committees).',
  },
  {
    transport: 'graphql',
    name: 'Query.parliamentControlItems',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason:
      'Parliament list outside the gated lists (agendas, control items, sittings, committees).',
  },
  {
    transport: 'graphql',
    name: 'Query.parliamentMembers',
    access: 'open',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
    reason:
      'Public roster of members of parliament (public figures; about 470 per legislature); the hemicycle reads it whole (owner, 1 Dec).',
  },
  {
    transport: 'graphql',
    name: 'Query.parliamentPersonCandidates',
    access: 'open',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
    reason:
      'Parliament list outside the gated lists (agendas, control items, sittings, committees).',
  },
  {
    transport: 'graphql',
    name: 'Query.parliamentSpeeches',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.parliamentSpeechSearch',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.parliamentStenogramSession',
    access: 'gated',
    args: [
      { kind: 'offset', path: 'offset' },
      { kind: 'size', path: 'limit', defaultSize: 500, belowOneIsDefault: true },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.parliamentStenogramSessions',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.parliamentVotes',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.pnrrAcquisitions',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.pnrrCatalogResources',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.pnrrCommitments',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.pnrrContractorRank',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Chart aggregate: bounded top-N buckets.',
  },
  {
    transport: 'graphql',
    name: 'Query.pnrrContractors',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.pnrrDocumentReferences',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.pnrrEntities',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.pnrrFirmContracts',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.pnrrFundingApplicationListings',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.pnrrFundingCalls',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.pnrrPayments',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.pnrrProgramRevisions',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.pnrrProjects',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.pnrrResolve',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'graphql',
    name: 'Query.primariiDocuments',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.primariiEntities',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.primariiEntitySalaryClaims',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.primariiEntitySnapshots',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.primariiLoadIssues',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: "Outside the owner's index-list gate (1 Dec).",
  },
  {
    transport: 'graphql',
    name: 'Query.primariiResolve',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'graphql',
    name: 'Query.procurementBreakdown',
    access: 'open',
    args: [{ kind: 'size', path: 'topN' }],
    reason: 'Chart aggregate: bounded top-N buckets.',
  },
  {
    transport: 'graphql',
    name: 'Query.procurementContractAwards',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.procurementContractAwardsByWinner',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.procurementContracts',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.procurementDaPurchases',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.procurementDaTotals',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.procurementDirectAcquisitions',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.procurementFacets',
    access: 'open',
    args: [{ kind: 'size', path: 'topN' }],
    reason: 'Chart aggregate: bounded top-N buckets.',
  },
  {
    transport: 'graphql',
    name: 'Query.procurementModifications',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.procurementProcedures',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.procurementRecords',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.procurementResolve',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'graphql',
    name: 'Query.procurementSupplierRecords',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.publicEnterprises',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.referenceClassificationCodes',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: "Outside the owner's index-list gate (1 Dec).",
  },
  {
    transport: 'graphql',
    name: 'Query.referencePublicEntities',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.referenceResolve',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'graphql',
    name: 'Query.referenceTerritories',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: "Outside the owner's index-list gate (1 Dec).",
  },
  {
    transport: 'graphql',
    name: 'Query.searchEntities',
    access: 'gated',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'offset' },
    ],
  },
  {
    transport: 'mcp',
    name: 'aggregate_budget_by_classification',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Chart aggregate: bounded top-N buckets.',
  },
  {
    transport: 'mcp',
    name: 'compare_budget_lines',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'At most 25 differences of public classification aggregates. No offset or cursor.',
  },
  {
    transport: 'mcp',
    name: 'aggregate_companies',
    access: 'gated',
    args: [
      { kind: 'size', path: 'topN' },
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    when: { path: 'shape', equals: 'records' },
  },
  {
    transport: 'mcp',
    name: 'aggregate_procurement',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
      { kind: 'size', path: 'topN' },
    ],
    when: { path: 'shape', equals: 'records' },
  },
  {
    transport: 'mcp',
    name: 'aggregate_procurement_da_totals',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'mcp',
    name: 'browse_mo_issues',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'mcp',
    name: 'count_legal_acts',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Chart aggregate: bounded top-N buckets.',
  },
  {
    transport: 'mcp',
    name: 'get_budget_commitment_periods',
    access: 'open',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
    reason: 'Budget catalog or national budget reading, not an index list.',
  },
  {
    transport: 'mcp',
    name: 'get_company_main_activity_history',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: "One company's own history.",
  },
  {
    transport: 'mcp',
    name: 'get_eurostat_series',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'after' },
    ],
    reason: 'Statistics (Eurostat): chart series and pickers, not an index list.',
  },
  {
    transport: 'mcp',
    name: 'get_ins_series',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'offset' },
    ],
    reason: 'Statistics (INS): chart series and pickers, not an index list.',
  },
  {
    transport: 'mcp',
    name: 'get_legal_act_links',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: 'Legislation read outside the act lists.',
  },
  {
    transport: 'mcp',
    name: 'get_legal_recent_changes',
    access: 'gated',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'mcp',
    name: 'get_parliament_member_activity',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason:
      'Parliament list outside the gated lists (agendas, control items, sittings, committees).',
  },
  {
    transport: 'mcp',
    name: 'get_parliament_stenogram_session',
    access: 'gated',
    args: [
      { kind: 'offset', path: 'offset' },
      { kind: 'size', path: 'limit' },
    ],
  },
  {
    transport: 'mcp',
    name: 'list_budget_approved_records',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: 'Budget catalog or national budget reading, not an index list.',
  },
  {
    transport: 'mcp',
    name: 'list_budget_execution_observations',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: 'Budget catalog or national budget reading, not an index list.',
  },
  {
    transport: 'mcp',
    name: 'list_cases_citing_act',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'mcp',
    name: 'list_companies',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'mcp',
    name: 'list_company_litigation_cases',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'mcp',
    name: 'list_election_competitors',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'mcp',
    name: 'list_election_contests',
    access: 'open',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
    reason:
      'Races with leader, runner-up and margin; the county charts read them whole (owner, 1 Dec, knowingly). Full results and competitors stay gated.',
  },
  {
    transport: 'mcp',
    name: 'list_election_events',
    access: 'open',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
    reason: 'Small catalog of election events.',
  },
  {
    transport: 'mcp',
    name: 'list_election_result_scopes',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'mcp',
    name: 'list_eurostat_dimension_values',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'after' },
    ],
    reason: 'Statistics (Eurostat): chart series and pickers, not an index list.',
  },
  {
    transport: 'mcp',
    name: 'list_judicial_cases',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'mcp',
    name: 'list_judicial_decision_subject_links',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'mcp',
    name: 'list_judicial_decisions',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'mcp',
    name: 'list_ngo_registry_records',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'mcp',
    name: 'list_pnrr_projects',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'mcp',
    name: 'list_pnrr_source_records',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'mcp',
    name: 'list_primarii_entities',
    access: 'gated',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'mcp',
    name: 'list_procurement_contract_awards',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'mcp',
    name: 'list_procurement_contract_awards_by_winner',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'mcp',
    name: 'list_procurement_da_purchases',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'mcp',
    name: 'list_public_enterprise_indicators',
    access: 'open',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: "One enterprise's own indicators.",
  },
  {
    transport: 'mcp',
    name: 'list_reference_uats',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'cursor', path: 'after' },
    ],
    reason: "Outside the owner's index-list gate (1 Dec).",
  },
  {
    transport: 'mcp',
    name: 'query_legal_analytics',
    access: 'gated',
    args: [
      { kind: 'size', path: 'args.limit' },
      { kind: 'size', path: 'args.top' },
      { kind: 'cursor', path: 'args.cursor' },
    ],
    when: { path: 'view', equals: 'acts' },
  },
  {
    transport: 'mcp',
    name: 'rank_budget_entities',
    access: 'gated',
    args: [{ kind: 'size', path: 'limit' }],
  },
  {
    transport: 'mcp',
    name: 'rank_pnrr_contractors',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Chart aggregate: bounded top-N buckets.',
  },
  {
    transport: 'mcp',
    name: 'resolve_budget_filter',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'mcp',
    name: 'resolve_company_filter',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'mcp',
    name: 'resolve_ins_territory',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'mcp',
    name: 'resolve_judicial_decision_filters',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'mcp',
    name: 'resolve_judicial_filters',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'mcp',
    name: 'resolve_legal_filters',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'mcp',
    name: 'resolve_mo_filter',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'mcp',
    name: 'resolve_parliament_filters',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'mcp',
    name: 'resolve_pnrr_filters',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'mcp',
    name: 'resolve_primarii_filters',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'mcp',
    name: 'resolve_procurement_filter',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'mcp',
    name: 'resolve_reference_classification',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'mcp',
    name: 'resolve_reference_filter',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'mcp',
    name: 'search_entities',
    access: 'gated',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'offset' },
    ],
  },
  {
    transport: 'mcp',
    name: 'search_eurostat_datasets',
    access: 'open',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'offset', path: 'after' },
    ],
    reason: 'Statistics (Eurostat): chart series and pickers, not an index list.',
  },
  {
    transport: 'mcp',
    name: 'search_ins_datasets',
    access: 'open',
    args: [{ kind: 'size', path: 'limit' }],
    reason: 'Statistics (INS): chart series and pickers, not an index list.',
  },
  {
    transport: 'mcp',
    name: 'search_legal_acts',
    access: 'gated',
    args: [{ kind: 'size', path: 'limit' }],
  },
  {
    transport: 'mcp',
    name: 'search_parliament_speeches',
    access: 'gated',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'mcp',
    name: 'search_parliament_stenogram_sessions',
    access: 'gated',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'mcp',
    name: 'search_procurement_contracts',
    access: 'gated',
    args: [{ kind: 'size', path: 'first' }],
  },
  {
    transport: 'mcp',
    name: 'search_procurement_direct_acquisitions',
    access: 'gated',
    args: [{ kind: 'size', path: 'first' }],
  },
  {
    transport: 'mcp',
    name: 'search_public_enterprises',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
  {
    transport: 'mcp',
    name: 'search_reference_public_entities',
    access: 'gated',
    args: [
      { kind: 'size', path: 'limit' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/advanced-map-datasets',
    access: 'open',
    args: [
      { kind: 'size', path: 'query.limit' },
      { kind: 'offset', path: 'query.offset' },
    ],
    reason: "The signed-in caller's own uploaded datasets (sign-in required already).",
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/advanced-map-datasets/public',
    access: 'open',
    args: [
      { kind: 'size', path: 'query.limit' },
      { kind: 'offset', path: 'query.offset' },
    ],
    reason: 'Catalog of user-published map datasets: outside the owner families (root, 1 Dec).',
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/elections/competitors',
    access: 'gated',
    args: [
      { kind: 'page', path: 'query.page' },
      { kind: 'size', path: 'query.pageSize' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/elections/contests',
    access: 'open',
    args: [
      { kind: 'page', path: 'query.page' },
      { kind: 'size', path: 'query.pageSize' },
    ],
    reason:
      'Races with leader, runner-up and margin; the county charts read them whole (owner, 1 Dec, knowingly). Full results and competitors stay gated.',
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/elections/events',
    access: 'open',
    args: [
      { kind: 'page', path: 'query.page' },
      { kind: 'size', path: 'query.pageSize' },
    ],
    reason: 'Small catalog of election events.',
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/elections/issue-descriptions',
    access: 'open',
    args: [],
    reason: 'Unpaged glossary of public elections issue codes.',
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/elections/results',
    access: 'gated',
    args: [
      { kind: 'page', path: 'query.page' },
      { kind: 'size', path: 'query.pageSize' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/elections/uat-table',
    access: 'open',
    args: [],
    reason: 'Unpaged public UAT analysis for one occurrence and office.',
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/eurostat/members',
    access: 'open',
    args: [
      { kind: 'size', path: 'query.limit' },
      { kind: 'offset', path: 'query.after' },
    ],
    reason: 'Statistics (Eurostat): chart series and pickers, not an index list.',
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/eurostat/search',
    access: 'open',
    args: [
      { kind: 'size', path: 'query.limit' },
      { kind: 'offset', path: 'query.after' },
    ],
    reason: 'Statistics (Eurostat): chart series and pickers, not an index list.',
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/eurostat/series',
    access: 'open',
    args: [
      { kind: 'size', path: 'query.limit' },
      { kind: 'offset', path: 'query.after' },
    ],
    reason: 'Statistics (Eurostat): chart series and pickers, not an index list.',
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/judicial/acts/:targetActId/cases',
    access: 'gated',
    args: [
      { kind: 'size', path: 'query.first' },
      { kind: 'cursor', path: 'query.after' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/judicial/cases',
    access: 'gated',
    args: [
      { kind: 'size', path: 'query.first' },
      { kind: 'cursor', path: 'query.after' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/judicial/companies/:cui/cases',
    access: 'gated',
    args: [
      { kind: 'size', path: 'query.first' },
      { kind: 'cursor', path: 'query.after' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/judicial/decision-subject-links',
    access: 'gated',
    args: [
      { kind: 'size', path: 'query.first' },
      { kind: 'cursor', path: 'query.after' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/judicial/decisions',
    access: 'gated',
    args: [
      { kind: 'size', path: 'query.first' },
      { kind: 'cursor', path: 'query.after' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/judicial/decisions/:decisionId/subject-links',
    access: 'gated',
    args: [
      { kind: 'size', path: 'query.first' },
      { kind: 'cursor', path: 'query.after' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/judicial/decisions/filters/resolve',
    access: 'open',
    args: [{ kind: 'size', path: 'query.limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/judicial/filters/resolve',
    access: 'open',
    args: [{ kind: 'size', path: 'query.limit' }],
    reason: 'Filter picker: a bounded lookup by typed text.',
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/legal/analytics/:view',
    access: 'gated',
    args: [
      { kind: 'size', path: 'query.limit' },
      { kind: 'cursor', path: 'query.cursor' },
      { kind: 'size', path: 'query.top' },
    ],
    when: { path: 'params.view', equals: 'acts' },
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/pnrr/applications',
    access: 'gated',
    args: [
      { kind: 'size', path: 'query.first' },
      { kind: 'cursor', path: 'query.after' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/pnrr/calls',
    access: 'gated',
    args: [
      { kind: 'size', path: 'query.first' },
      { kind: 'cursor', path: 'query.after' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/pnrr/catalog-resources',
    access: 'gated',
    args: [
      { kind: 'size', path: 'query.first' },
      { kind: 'cursor', path: 'query.after' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/pnrr/documents',
    access: 'gated',
    args: [
      { kind: 'size', path: 'query.first' },
      { kind: 'cursor', path: 'query.after' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/pnrr/organizations',
    access: 'gated',
    args: [
      { kind: 'size', path: 'query.first' },
      { kind: 'cursor', path: 'query.after' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/pnrr/program-revisions',
    access: 'gated',
    args: [
      { kind: 'size', path: 'query.first' },
      { kind: 'cursor', path: 'query.after' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/pnrr/projects',
    access: 'gated',
    args: [
      { kind: 'size', path: 'query.first' },
      { kind: 'cursor', path: 'query.after' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/pnrr/projects/facets',
    access: 'open',
    args: [
      { kind: 'size', path: 'query.first' },
      { kind: 'cursor', path: 'query.after' },
    ],
    reason: "Facet counts of the project list: shares the list's query schema, reads no page.",
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/procurement/contract-awards/records',
    access: 'gated',
    args: [
      { kind: 'page', path: 'query.page' },
      { kind: 'size', path: 'query.pageSize' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/procurement/contract-awards/winner-records',
    access: 'gated',
    args: [
      { kind: 'page', path: 'query.page' },
      { kind: 'size', path: 'query.pageSize' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/procurement/da/purchases',
    access: 'gated',
    args: [
      { kind: 'page', path: 'query.page' },
      { kind: 'size', path: 'query.pageSize' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/procurement/da/totals',
    access: 'gated',
    args: [
      { kind: 'page', path: 'query.page' },
      { kind: 'size', path: 'query.pageSize' },
    ],
  },
  {
    transport: 'rest',
    name: 'GET /api/v1/sitemap/:type',
    access: 'open',
    args: [{ kind: 'page', path: 'query.part' }],
    reason:
      'Crawler key lists of the child sitemaps (owner-approved design and storage, 1 Dec): ids only, step-1 types.',
  },
];

/** REST GET routes without a query schema, each reviewed: why it takes no paging (or where it is declared). */
export const UNSCHEMED_ROUTES: Readonly<Record<string, string>> = {
  '/.well-known/tdmrep.json': 'Unreadable: the static TDM reservation file; reads no query.',
  '/api/v1/advanced-map-analytics/maps':
    "Unreadable: the caller's own saved maps (signed in only); reads no query.",
  '/api/v1/advanced-map-analytics/maps/:mapId': 'Unreadable: one saved map; reads no query.',
  '/api/v1/advanced-map-analytics/maps/:mapId/snapshots':
    "Unreadable: one saved map's snapshots; reads no query.",
  '/api/v1/advanced-map-analytics/maps/:mapId/snapshots/:snapshotId':
    'Unreadable: one snapshot; reads no query.',
  '/api/v1/advanced-map-analytics/public/:publicId': 'Unreadable: one public map; reads no query.',
  '/api/v1/advanced-map-datasets/:id': 'Unreadable: one dataset by id; reads no query.',
  '/api/v1/advanced-map-datasets/public/:publicId':
    'Unreadable: one public dataset by id; reads no query.',
  '/api/v1/elections/competitors': 'Declared in PAGED_SURFACES (decodes its own page/pageSize).',
  '/api/v1/elections/contests': 'Declared in PAGED_SURFACES (decodes its own page/pageSize).',
  '/api/v1/elections/contests/lookup': 'One record by its natural key; no paging.',
  '/api/v1/elections/events': 'Declared in PAGED_SURFACES (decodes its own page/pageSize).',
  '/api/v1/elections/events/lookup': 'One record by its natural key; no paging.',
  '/api/v1/elections/issue-descriptions': 'Unpaged glossary of public elections issue codes.',
  '/api/v1/elections/results': 'Declared in PAGED_SURFACES (decodes its own page/pageSize).',
  '/api/v1/elections/results/lookup': 'One record by its natural key; no paging.',
  '/api/v1/elections/uat-table': 'Unpaged public UAT analysis for one occurrence and office.',
  '/api/v1/health': 'Unreadable: service health (its answer varies per call); reads no query.',
  '/api/v1/judicial/acts/:targetActId/cases':
    'Declared in PAGED_SURFACES (decodes its own first/after).',
  '/api/v1/judicial/cases': 'Declared in PAGED_SURFACES (decodes its own first/after).',
  '/api/v1/judicial/cases/:caseId': 'One case; no paging.',
  '/api/v1/judicial/cases/:caseId/legal-references':
    "One case's own references, unpaged and bounded.",
  '/api/v1/judicial/cases/:caseId/lineage': "One case's own lineage, unpaged and bounded.",
  '/api/v1/judicial/cases/aggregate': 'Caseload aggregate, at most 500 groups; no paging.',
  '/api/v1/judicial/cases/lookup': 'One case by its number; no paging.',
  '/api/v1/judicial/companies/:cui/cases':
    'Declared in PAGED_SURFACES (decodes its own first/after).',
  '/api/v1/judicial/companies/:cui/litigation':
    "One company's litigation summary (counts per court level and year); rejects every paging key.",
  '/api/v1/judicial/courts': 'The court directory (reference table), unpaged.',
  '/api/v1/judicial/courts/:code': 'One court; no paging.',
  '/api/v1/judicial/decision-subject-links':
    'Declared in PAGED_SURFACES (decodes its own first/after).',
  '/api/v1/judicial/decisions': 'Declared in PAGED_SURFACES (decodes its own first/after).',
  '/api/v1/judicial/decisions/:decisionId': 'One decision; no paging.',
  '/api/v1/judicial/decisions/:decisionId/subject-links':
    'Declared in PAGED_SURFACES (decodes its own first/after).',
  '/api/v1/judicial/decisions/filters/resolve':
    'Declared in PAGED_SURFACES (decodes its own limit).',
  '/api/v1/judicial/decisions/lookup': 'One decision by its number; no paging.',
  '/api/v1/judicial/filters/resolve': 'Declared in PAGED_SURFACES (decodes its own limit).',
  '/api/v1/judicial/issuing-bodies': 'The issuing-body directory (reference table), unpaged.',
  '/api/v1/legal/analytics/:view': 'Declared in PAGED_SURFACES (decodes its own limit/cursor).',
  '/api/v1/live': 'Unreadable: liveness; reads no query.',
  '/api/v1/mcp': 'Unreadable: MCP over HTTP (GET answers 405); tools are gated in the dispatcher.',
  '/api/v1/pnrr/release': 'Unreadable: release metadata; reads no query.',
  '/api/v1/procurement/contract-awards/buyer-summary': "One buyer's summary; no paging.",
  '/api/v1/procurement/contract-awards/records':
    'Declared in PAGED_SURFACES (decodes its own page/pageSize).',
  '/api/v1/procurement/contract-awards/records/lookup': 'One record by its key; no paging.',
  '/api/v1/procurement/contract-awards/winner-records':
    'Declared in PAGED_SURFACES (decodes its own page/pageSize).',
  '/api/v1/procurement/contract-awards/winner-summary': "One winner's summary; no paging.",
  '/api/v1/procurement/da/purchases': 'Declared in PAGED_SURFACES (decodes its own page/pageSize).',
  '/api/v1/procurement/da/purchases/lookup': 'One purchase by its code; no paging.',
  '/api/v1/procurement/da/status': 'Release status; no rows.',
  '/api/v1/procurement/da/totals': 'Declared in PAGED_SURFACES (decodes its own page/pageSize).',
  '/api/v1/ready': 'Unreadable: readiness (its answer varies per call); reads no query.',
  '/graphiql': 'Unreadable: GraphiQL page (development only); reads no query.',
  '/graphiql/config.js': 'Unreadable: GraphiQL asset; reads no query.',
  '/graphiql/main.js': 'Unreadable: GraphiQL asset; reads no query.',
  '/graphiql/sw.js': 'Unreadable: GraphiQL asset; reads no query.',
  '/api/v1/auth/session': 'Unreadable: the session check (204 or 401); reads no query.',
};

/**
 * Surfaces that serve the same records on different transports or paths: one access for all of
 * them (a list gated on one transport is gated on every other).
 */
export const SAME_DATA_GROUPS: readonly (readonly string[])[] = [
  ['graphql Query.legalRecentChanges', 'mcp get_legal_recent_changes'],
  [
    'graphql Query.legalAnalytics',
    'mcp query_legal_analytics',
    'rest GET /api/v1/legal/analytics/:view',
  ],
  ['graphql Query.moIssues', 'mcp browse_mo_issues'],
  ['graphql Query.moPublications', 'graphql MoIssue.contents'],
  ['graphql Query.procurementRecords', 'mcp aggregate_procurement'],
  [
    'graphql Query.procurementDaPurchases',
    'mcp list_procurement_da_purchases',
    'rest GET /api/v1/procurement/da/purchases',
  ],
  [
    'graphql Query.procurementDaTotals',
    'mcp aggregate_procurement_da_totals',
    'rest GET /api/v1/procurement/da/totals',
  ],
  [
    'graphql Query.procurementContractAwards',
    'mcp list_procurement_contract_awards',
    'rest GET /api/v1/procurement/contract-awards/records',
  ],
  [
    'graphql Query.procurementContractAwardsByWinner',
    'mcp list_procurement_contract_awards_by_winner',
    'rest GET /api/v1/procurement/contract-awards/winner-records',
  ],
  ['graphql Query.procurementContracts', 'mcp search_procurement_contracts'],
  ['graphql Query.procurementDirectAcquisitions', 'mcp search_procurement_direct_acquisitions'],
  ['graphql Query.companies', 'mcp list_companies'],
  ['graphql Query.companyAnalysisRecords', 'mcp aggregate_companies'],
  ['graphql Query.companyMainActivityHistory', 'mcp get_company_main_activity_history'],
  ['graphql Query.budgetEntityRankingPage', 'mcp rank_budget_entities'],
  ['graphql Query.referencePublicEntities', 'mcp search_reference_public_entities'],
  ['graphql Query.searchEntities', 'mcp search_entities'],
  ['graphql Query.primariiEntities', 'mcp list_primarii_entities'],
  ['graphql Query.ngoRegistryRecords', 'mcp list_ngo_registry_records'],
  ['graphql Query.publicEnterprises', 'mcp search_public_enterprises'],
  ['graphql PublicEnterpriseProfile.indicators', 'mcp list_public_enterprise_indicators'],
  ['graphql Query.budgetCommitmentPeriods', 'mcp get_budget_commitment_periods'],
  ['graphql Query.budgetApprovedRecords', 'mcp list_budget_approved_records'],
  ['graphql Query.budgetExecutionObservations', 'mcp list_budget_execution_observations'],
  ['graphql LegalAct.links', 'mcp get_legal_act_links'],
  ['graphql Query.judicialCases', 'mcp list_judicial_cases', 'rest GET /api/v1/judicial/cases'],
  [
    'graphql Query.judicialDecisions',
    'mcp list_judicial_decisions',
    'rest GET /api/v1/judicial/decisions',
  ],
  [
    'graphql Query.judicialCasesCitingAct',
    'mcp list_cases_citing_act',
    'rest GET /api/v1/judicial/acts/:targetActId/cases',
  ],
  [
    'graphql Query.judicialCompanyLitigationCases',
    'mcp list_company_litigation_cases',
    'rest GET /api/v1/judicial/companies/:cui/cases',
  ],
  [
    'graphql Query.judicialDecisionSubjectLinks',
    'mcp list_judicial_decision_subject_links',
    'rest GET /api/v1/judicial/decision-subject-links',
    'rest GET /api/v1/judicial/decisions/:decisionId/subject-links',
  ],
  ['graphql Query.pnrrProjects', 'mcp list_pnrr_projects', 'rest GET /api/v1/pnrr/projects'],
  [
    'mcp list_pnrr_source_records',
    'graphql Query.pnrrFundingCalls',
    'rest GET /api/v1/pnrr/calls',
    'graphql Query.pnrrFundingApplicationListings',
    'rest GET /api/v1/pnrr/applications',
    'graphql Query.pnrrProgramRevisions',
    'rest GET /api/v1/pnrr/program-revisions',
    'graphql Query.pnrrCatalogResources',
    'rest GET /api/v1/pnrr/catalog-resources',
    'graphql Query.pnrrDocumentReferences',
    'rest GET /api/v1/pnrr/documents',
  ],
  [
    'graphql Query.parliamentSpeeches',
    'graphql Query.parliamentSpeechSearch',
    'mcp search_parliament_speeches',
    'graphql ParliamentMember.speeches',
    'graphql ParliamentMember.speechesConnection',
  ],
  ['graphql Query.parliamentStenogramSessions', 'mcp search_parliament_stenogram_sessions'],
  ['graphql Query.parliamentStenogramSession', 'mcp get_parliament_stenogram_session'],
  [
    'graphql Query.eurostatDatasets',
    'mcp search_eurostat_datasets',
    'rest GET /api/v1/eurostat/search',
  ],
  [
    'graphql Query.eurostatDimensionValues',
    'mcp list_eurostat_dimension_values',
    'rest GET /api/v1/eurostat/members',
  ],
  ['graphql Query.eurostatSeries', 'mcp get_eurostat_series', 'rest GET /api/v1/eurostat/series'],
  ['graphql Query.electionIssueDescriptions', 'rest GET /api/v1/elections/issue-descriptions'],
  ['graphql Query.electionUatTable', 'rest GET /api/v1/elections/uat-table'],
  ['graphql Query.electionEvents', 'mcp list_election_events', 'rest GET /api/v1/elections/events'],
  [
    'graphql Query.electionContests',
    'mcp list_election_contests',
    'rest GET /api/v1/elections/contests',
  ],
  [
    'graphql Query.electionResultScopes',
    'mcp list_election_result_scopes',
    'rest GET /api/v1/elections/results',
  ],
  [
    'graphql Query.electionCompetitors',
    'mcp list_election_competitors',
    'rest GET /api/v1/elections/competitors',
  ],
];

/**
 * Open GraphQL lists whose items are of a gated list's item type, each reviewed: why it is not
 * another way to page the gated list. Empty: every such list is gated.
 */
export const OPEN_SAME_ITEM_REVIEWED: Readonly<Record<string, string>> = {};
