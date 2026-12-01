/**
 * PNRR — names served masked, at the repository port.
 *
 * A beneficiary, an applicant, a contractor or an entity can be a sole trader,
 * registered under a person's own name. The module's surfaces (GraphQL, REST,
 * MCP, the entity contributor) all read through one repository, so that
 * repository is wrapped once: every answer goes through the kernel's name mask
 * (`withMaskedNamePairs`), which masks a party's name when the code beside it
 * is a natural-person form in the published registry edition. An answer that
 * holds no party costs no read. When the registry forms cannot be read the
 * answer is the error.
 */

import {
  withMaskedNamePairs,
  withMaskedNames,
  type ApiError,
  type NamePair,
  type NaturalPersonFormRepo,
} from '@/modules/shared/index.js';

import type { PnrrRepository } from './ports.js';
import type { PnrrResolveHit } from './types.js';
import type { Result } from 'neverthrow';

/** Every party name of the PNRR answers, with the field that holds its code. */
export const PNRR_NAME_PAIRS: readonly NamePair[] = [
  { code: 'cui', name: 'name' },
  { code: 'beneficiaryCui', name: 'beneficiaryName' },
  { code: 'applicantCui', name: 'applicantName' },
  { code: 'contractorCui', name: 'contractorName' },
];

/** A resolve hit whose value is a company code and whose label is that company's name. */
const namesAParty = (hit: PnrrResolveHit): boolean =>
  hit.dim === 'entity' || hit.dim === 'contractor';

export const maskedPnrrRepo = (
  repo: PnrrRepository,
  forms: NaturalPersonFormRepo
): PnrrRepository => {
  const served = async <T>(read: Promise<Result<T, ApiError>>): Promise<Result<T, ApiError>> => {
    const result = await read;
    return result.isErr() ? result : withMaskedNamePairs(forms, result.value, PNRR_NAME_PAIRS);
  };
  return {
    listEntities: (f, page) => served(repo.listEntities(f, page)),
    getEntity: (cui) => served(repo.getEntity(cui)),
    getEntityProfile: (cui) => served(repo.getEntityProfile(cui)),
    listPayments: (f, page) => served(repo.listPayments(f, page)),
    aggregatePayments: (f, by) => served(repo.aggregatePayments(f, by)),
    listCommitments: (f, page) => served(repo.listCommitments(f, page)),
    getCommitment: (key) => served(repo.getCommitment(key)),
    getCommitmentProgress: (key) => served(repo.getCommitmentProgress(key)),
    listProgramIndicators: () => served(repo.listProgramIndicators()),
    listFundingCalls: (page, releaseId) => served(repo.listFundingCalls(page, releaseId)),
    listFundingApplicationListings: (page, releaseId) =>
      served(repo.listFundingApplicationListings(page, releaseId)),
    listProgramRevisions: (page, releaseId) => served(repo.listProgramRevisions(page, releaseId)),
    listCatalogResources: (page, releaseId) => served(repo.listCatalogResources(page, releaseId)),
    listDocumentReferences: (page, releaseId) =>
      served(repo.listDocumentReferences(page, releaseId)),
    listProjects: (f, page, releaseId) => served(repo.listProjects(f, page, releaseId)),
    getProject: (key) => served(repo.getProject(key)),
    getProjectHistory: (key) => served(repo.getProjectHistory(key)),
    getProjectFacets: (f) => served(repo.getProjectFacets(f)),
    getCurrentRelease: () => served(repo.getCurrentRelease()),
    getCapabilities: () => served(repo.getCapabilities()),
    getOverview: (scope) => served(repo.getOverview(scope)),
    getDashboardSnapshot: (assertReleaseId) => served(repo.getDashboardSnapshot(assertReleaseId)),
    getPlaceProfile: (countySiruta, scope) => served(repo.getPlaceProfile(countySiruta, scope)),
    listPlaces: (scope) => served(repo.listPlaces(scope)),
    getVerification: (scope) => served(repo.getVerification(scope)),
    listAcquisitions: (f, page) => served(repo.listAcquisitions(f, page)),
    getAcquisition: (key) => served(repo.getAcquisition(key)),
    listContractors: (f, page) => served(repo.listContractors(f, page)),
    rankContractors: (f, by, limit) => served(repo.rankContractors(f, by, limit)),
    contractorsForAcquisitions: (keys) => served(repo.contractorsForAcquisitions(keys)),
    listComponents: () => served(repo.listComponents()),
    listMeasures: (f) => served(repo.listMeasures(f)),
    // A hit carries its code as `value` and its name as `label`, for two dimensions only.
    resolveDimension: async (dim, q, limit) => {
      const result = await repo.resolveDimension(dim, q, limit);
      if (result.isErr()) return result;
      return withMaskedNames(
        forms,
        result.value,
        (hit) => (namesAParty(hit) ? [hit.value] : []),
        (hit, isPerson, mask) =>
          namesAParty(hit) && isPerson(hit.value)
            ? { ...hit, label: mask(hit.label) ?? hit.value }
            : hit
      );
    },
  };
};
