import { z } from 'zod';

import {
  GRAPHQL_ERROR_CODE,
  invalidInput,
  type ApiError,
  type KernelMcpTool,
  type McpToolOutput,
} from '@/modules/shared/index.js';

import { ngoProfileLink } from './profile-links.js';
import {
  getNgoFinancialStatements,
  getNgoOrganizationProfile,
  getNgoRegistryProfile,
  MAX_FISCAL_YEAR,
  MIN_FISCAL_YEAR,
  validateFiscalYears,
  type NgoOrganizationRepository,
} from '../../core/organization.js';

import type { NgoFinancialStatement } from '../../core/organization-types.js';

/** Bounds the optional statement payload (46 labelled values per statement). */
export const MCP_MAX_FINANCIAL_YEARS = 3;

const KIND = 'ngo_organization_profile';
const failure = (error: ApiError): McpToolOutput => ({
  ok: false,
  kind: KIND,
  error: error.message,
  errorType: error.type,
  errorCode: GRAPHQL_ERROR_CODE[error.type],
});

export const makeNgoOrganizationMcpTools = (
  repo: NgoOrganizationRepository,
  clientBaseUrl: string
): readonly KernelMcpTool[] => [
  {
    name: 'get_ngo_registry_profile',
    title: 'NGO profile by registry number',
    description:
      'Looks up a literal RNONG registration number (numărul din registrul ONG). Returns one or several possible profiles with purpose, sources, conflicts and any admitted CUI. Some links are inferred from name and county. CUI-based sections are not_loaded for registry-only profiles. Unknown numbers return no item. Addresses and contacts are excluded.',
    strictInput: true,
    inputShape: { registryNumber: z.string().min(1).max(128) },
    async handler(args) {
      const result = await getNgoRegistryProfile(
        repo,
        typeof args['registryNumber'] === 'string' ? args['registryNumber'] : ''
      );
      if (result.isErr()) return { ...failure(result.error), kind: 'ngo_registry_profile' };
      const first = result.value?.status === 'resolved' ? result.value.profiles[0] : undefined;
      return {
        ok: true,
        kind: 'ngo_registry_profile',
        item: result.value,
        ...(result.value?.status === 'ambiguous' && {
          summary: `${String(result.value.profiles.length)} candidate profiles. The number of distinct legal entities is undetermined.`,
        }),
        link: ngoProfileLink(
          clientBaseUrl,
          first?.cui,
          first?.registryNumber ?? result.value?.profiles[0]?.registryNumber
        ),
      };
    },
  },
  {
    name: 'get_ngo_organization_profile',
    title: 'NGO profile by tax ID',
    description:
      'Association or foundation profile (asociație, fundație) by admitted NGO tax ID (CUI). Identity links can be declared, corroborated, inferred or documentary. Identity links provide no legal verification. ANAF registration state and fiscal inactivity cannot establish dissolution. A null profile is inconclusive. Purpose can be withheld without a conflict. Includes purpose, conflicts, services and accreditations. Fiscal queryDate dates a status check. ANAF inactivatedOn and reactivatedOn date changes when available. Sensitive or unclassified services show county only. Empty source lists apply to one snapshot. Unloaded sources remain unknown. financialYears selects up to three distinct MFP years. Indicator meanings can change across years. A blank or absent year differs from zero. Quality flags are advisory. No totals or addresses.',
    strictInput: true,
    inputShape: {
      cui: z.string().regex(/^[1-9][0-9]{1,9}$/),
      financialYears: z
        .array(z.number().int().min(MIN_FISCAL_YEAR).max(MAX_FISCAL_YEAR))
        .min(1)
        .max(MCP_MAX_FINANCIAL_YEARS)
        .optional(),
    },
    async handler(args) {
      const cui = typeof args['cui'] === 'string' ? args['cui'] : '';
      // Validate the whole request before any read; availability never excuses an invalid list.
      const requested = args['financialYears'];
      if (
        requested !== undefined &&
        (!Array.isArray(requested) || requested.some((year) => typeof year !== 'number'))
      )
        return failure(invalidInput('financialYears must be a list of years', 'financialYears'));
      const years = validateFiscalYears(
        requested === undefined ? null : (requested as number[]),
        MCP_MAX_FINANCIAL_YEARS,
        'financialYears'
      );
      if (years.isErr()) return failure(years.error);

      const profile = await getNgoOrganizationProfile(repo, cui);
      if (profile.isErr()) return failure(profile.error);
      const link = ngoProfileLink(clientBaseUrl, profile.value?.cui);
      if (profile.value === null || years.value === null)
        return { ok: true, kind: KIND, item: profile.value, link };
      let statements: readonly NgoFinancialStatement[] = [];
      if (profile.value.financials.availability === 'available') {
        const result = await getNgoFinancialStatements(repo, cui, years.value);
        if (result.isErr()) return failure(result.error);
        statements = result.value;
      }
      const returned = new Set(statements.map((s) => s.fiscalYear));
      const notReturned = years.value.filter((year) => !returned.has(year));
      return {
        ok: true,
        kind: KIND,
        meta: { requestedYears: years.value, notReturned },
        summary:
          profile.value.financials.availability === 'not_loaded'
            ? 'Financial statements are not loaded. Filing history is unknown.'
            : 'Statement fiscalYear identifies the period. Dictionary labels can carry older dates. Blank cells and years not returned have unknown values.',
        item: { ...profile.value, financials: { ...profile.value.financials, statements } },
        link,
      };
    },
  },
];
