/**
 * PNRR — names served masked, at the repository port.
 *
 * A beneficiary, an applicant, a contractor or an entity can be a sole trader,
 * registered under a person's own name. The module's surfaces (GraphQL, REST,
 * MCP, the entity contributor) all read through one repository, so that
 * repository is wrapped once: every answer goes through the kernel's name mask
 * (`withMaskedNamePairs`), which masks a party's name when the code beside it
 * is a natural-person form by the kernel's forms read. An answer that
 * holds no party costs no read. When the registry forms cannot be read the
 * answer is the error.
 *
 * The title of a financing contract is free text that can repeat the
 * beneficiary's name: projects and commitments mask it there too. Where the
 * beneficiary is a person without a code, or the title of a row without a code
 * goes on to name a person, the title is withheld whole and
 * `contractTitleWithheld` says so.
 */

import { err, ok, type Result } from 'neverthrow';

import {
  isKeptPersonWord,
  isPracticeName,
  maskPersonName,
  maskPersonWord,
  withMaskedNamePairs,
  withMaskedNames,
  type ApiError,
  type NamePair,
  type NaturalPersonFormRepo,
} from '@/modules/shared/index.js';

import {
  hasPnrrNaturalPersonMarker,
  hasPnrrOrganizationMarker,
  isPnrrNaturalPersonType,
  isUncodedPerson,
  maskRepeatedBeneficiaryName,
  namesPerson,
  partiesOf,
  titleOfUncodedPerson,
  type RepeatedNameMask,
} from './beneficiary-name.js';

import type { PnrrRepository } from './ports.js';
import type { PnrrDashboardObservation, PnrrProject, PnrrResolveHit } from './types.js';

/** Every party name of the PNRR answers, with the field that holds its code. */
export const PNRR_NAME_PAIRS: readonly NamePair[] = [
  { code: 'cui', name: 'name' },
  { code: 'beneficiaryCui', name: 'beneficiaryName' },
  { code: 'applicantCui', name: 'applicantName' },
  { code: 'contractorCui', name: 'contractorName' },
];

/** The kernel's mask, for a whole name and for one word that repeats a part of it. */
const MASK: RepeatedNameMask = {
  name: maskPersonName,
  word: maskPersonWord,
  kept: isKeptPersonWord,
  practice: isPracticeName,
};

/** The name of a beneficiary without a code: of several parties the organizations keep theirs. */
const maskUncodedName = (name: string): string | null => {
  const parties = partiesOf(name);
  if (parties.length < 2) return maskPersonName(name);
  const served = parties.map((one) => (hasPnrrOrganizationMarker(one) ? one : maskPersonName(one)));
  return served.includes(null) ? null : served.join('\n');
};

/** A resolve hit whose value is a company code and whose label is that company's name. */
const namesAParty = (hit: PnrrResolveHit): boolean =>
  hit.dim === 'entity' || hit.dim === 'contractor';

/**
 * The web model previously grouped uncoded beneficiaries by the original label.
 * Use a representative public observation ID for each changed label so two
 * names with the same mask retain their separate groups and totals.
 */
function preserveBeneficiaryGroups(
  source: readonly PnrrDashboardObservation[],
  served: readonly PnrrDashboardObservation[]
): readonly PnrrDashboardObservation[] {
  const keys = new Map<string, string>();
  const normalizedKeys = new Map<string, string>();
  const normalizedName = (name: string) =>
    name
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/gu, '')
      .replace(/\s+/gu, ' ')
      .trim()
      .toUpperCase();
  for (const [index, raw] of source.entries()) {
    if (
      raw.beneficiaryCui !== null ||
      raw.beneficiaryName === null ||
      raw.beneficiaryName === served[index]?.beneficiaryName
    ) {
      continue;
    }
    const normalized = normalizedName(raw.beneficiaryName);
    const current = keys.get(raw.beneficiaryName);
    if (current === undefined || raw.sourceObservationId < current) {
      keys.set(raw.beneficiaryName, raw.sourceObservationId);
    }
    const currentNormalized = normalizedKeys.get(normalized);
    if (currentNormalized === undefined || raw.sourceObservationId < currentNormalized) {
      normalizedKeys.set(normalized, raw.sourceObservationId);
    }
  }
  if (keys.size === 0) return served;
  return served.map((row, index) => {
    const raw = source[index];
    if (raw?.beneficiaryCui !== null || raw.beneficiaryName === null) return row;
    const key = keys.get(raw.beneficiaryName);
    const normalizedKey = normalizedKeys.get(normalizedName(raw.beneficiaryName));
    if (normalizedKey === undefined) return row;
    return {
      ...row,
      ...(key === undefined ? {} : { beneficiaryGroupKey: key }),
      ...(normalizedKey === key ? {} : { beneficiaryNormalizedGroupKey: normalizedKey }),
    };
  });
}

/** The rows of a snapshot masked at a time; other answers go out in between. */
const ROWS_AT_A_TIME = 500;

export const maskedPnrrRepo = (
  repo: PnrrRepository,
  forms: NaturalPersonFormRepo,
  /** Lets the thread serve others for a moment. */
  pause: () => Promise<void> = () => Promise.resolve()
): PnrrRepository => {
  const served = async <T>(read: Promise<Result<T, ApiError>>): Promise<Result<T, ApiError>> => {
    const result = await read;
    return result.isErr() ? result : withMaskedNamePairs(forms, result.value, PNRR_NAME_PAIRS);
  };
  /** A project, or a commitment, whose answer has no beneficiary type. */
  type ContractName = Pick<
    PnrrProject,
    | 'beneficiaryCui'
    | 'beneficiaryName'
    | 'contractTitle'
    | 'contractTitleWithheld'
    | 'countyName'
    | 'localityName'
  > &
    Partial<Pick<PnrrProject, 'beneficiaryType'>>;
  /** The beneficiary's name, masked, and the title: withheld whole where the row has no code. */
  const maskContract = <T extends ContractName>(row: T): T => {
    const name = row.beneficiaryName;
    const uncoded = row.beneficiaryCui === null && typeof row.contractTitle === 'string';
    const title = uncoded ? titleOfUncodedPerson(row.contractTitle) : {};
    if (typeof name !== 'string') return { ...row, ...title };
    return {
      ...row,
      beneficiaryName: row.beneficiaryCui === null ? maskUncodedName(name) : maskPersonName(name),
      contractTitle: maskRepeatedBeneficiaryName(row.contractTitle, name, MASK, [
        row.countyName,
        row.localityName,
      ]),
      ...title,
      ...(row.beneficiaryType !== undefined && {
        beneficiaryType: maskRepeatedBeneficiaryName(row.beneficiaryType, name, MASK),
      }),
    };
  };
  /**
   * What the row itself says of its beneficiary. With a code, the forms read says the rest. Without
   * one nothing else does, so the name is served in full only when it, or its type, is an
   * organization's.
   */
  const isPersonsRow = (row: ContractName): boolean => {
    const name = row.beneficiaryName;
    const type = row.beneficiaryType ?? '';
    if (row.beneficiaryCui === null) return isUncodedPerson(name, type);
    if (typeof name !== 'string' || hasPnrrOrganizationMarker(name)) return false;
    return isPnrrNaturalPersonType(type) || (type === '' && hasPnrrNaturalPersonMarker(name));
  };
  /** A row that the forms read left as it was. */
  const serveContract = <T extends ContractName>(row: T): T => {
    if (isPersonsRow(row)) return maskContract(row);
    const { beneficiaryCui, contractTitle: title } = row;
    return beneficiaryCui === null && typeof title === 'string' && namesPerson(title)
      ? { ...row, ...titleOfUncodedPerson(title) }
      : row;
  };
  const codesOf = (row: ContractName) =>
    typeof row.beneficiaryName === 'string' ? [row.beneficiaryCui] : [];
  const maskContracts = async <T extends ContractName>(rows: readonly T[], by = forms) => {
    const masked = await withMaskedNames(by, rows, codesOf, (row, isPerson) =>
      isPerson(row.beneficiaryCui) ? maskContract(row) : row
    );
    // The rows still as they were read, and only those: a title is masked once.
    return masked.map((served) =>
      served.map((row, index) => (row === rows[index] ? serveContract(row) : row))
    );
  };
  /** As `maskContracts`, a part of the rows at a time, over one read of the forms for all of them. */
  const maskManyContracts = async <T extends ContractName>(
    rows: readonly T[]
  ): Promise<Result<readonly T[], ApiError>> => {
    const codes = new Set<string>();
    for (const code of rows.flatMap(codesOf)) if (code !== null && code !== '') codes.add(code);
    const persons =
      codes.size === 0 ? ok(new Set<string>()) : await forms.naturalPersonCodes([...codes]);
    if (persons.isErr()) return err(persons.error);
    const known = { ...forms, naturalPersonCodes: () => Promise.resolve(ok(persons.value)) };
    const all: T[] = [];
    for (let start = 0; start < rows.length; start += ROWS_AT_A_TIME) {
      const part = await maskContracts(rows.slice(start, start + ROWS_AT_A_TIME), known);
      if (part.isErr()) return err(part.error);
      all.push(...part.value);
      await pause();
    }
    return ok(all);
  };
  return {
    listEntities: (f, page) => served(repo.listEntities(f, page)),
    getEntity: (cui) => served(repo.getEntity(cui)),
    getEntityProfile: (cui) => served(repo.getEntityProfile(cui)),
    listPayments: (f, page) => served(repo.listPayments(f, page)),
    aggregatePayments: (f, by) => served(repo.aggregatePayments(f, by)),
    listCommitments: async (f, page) => {
      const result = await repo.listCommitments(f, page);
      if (result.isErr()) return result;
      const data = result.value;
      const masked = await maskContracts(data.items);
      return masked.map((items) => ({ ...data, items }));
    },
    getCommitment: async (key) => {
      const result = await repo.getCommitment(key);
      if (result.isErr() || result.value === null) return result;
      const masked = await maskContracts([result.value]);
      return masked.map(([row]) => row ?? null);
    },
    getCommitmentProgress: (key) => served(repo.getCommitmentProgress(key)),
    listProgramIndicators: () => served(repo.listProgramIndicators()),
    listFundingCalls: (page, releaseId) => served(repo.listFundingCalls(page, releaseId)),
    listFundingApplicationListings: (page, releaseId) =>
      served(repo.listFundingApplicationListings(page, releaseId)),
    listProgramRevisions: (page, releaseId) => served(repo.listProgramRevisions(page, releaseId)),
    listCatalogResources: (page, releaseId) => served(repo.listCatalogResources(page, releaseId)),
    listDocumentReferences: (page, releaseId) =>
      served(repo.listDocumentReferences(page, releaseId)),
    listProjects: async (f, page, releaseId) => {
      const result = await repo.listProjects(f, page, releaseId);
      if (result.isErr()) return result;
      const data = result.value;
      const masked = await maskContracts(data.items);
      return masked.map((items) => ({ ...data, items }));
    },
    getProject: async (key) => {
      const result = await repo.getProject(key);
      if (result.isErr() || result.value === null) return result;
      const masked = await maskContracts([result.value]);
      return masked.map(([row]) => row ?? null);
    },
    getProjectHistory: async (key) => {
      const result = await repo.getProjectHistory(key);
      return result.isErr() ? result : maskContracts(result.value);
    },
    getProjectFacets: (f) => served(repo.getProjectFacets(f)),
    getCurrentRelease: () => served(repo.getCurrentRelease()),
    getCapabilities: () => served(repo.getCapabilities()),
    getOverview: (scope) => served(repo.getOverview(scope)),
    getDashboardSnapshot: async (assertReleaseId) => {
      const result = await repo.getDashboardSnapshot(assertReleaseId);
      if (result.isErr() || result.value.kind !== 'snapshot') return result;
      const { snapshot } = result.value;
      const masked = await maskManyContracts(snapshot.observations);
      return masked.map((observations) => ({
        kind: 'snapshot' as const,
        snapshot: {
          ...snapshot,
          observations: preserveBeneficiaryGroups(snapshot.observations, observations),
        },
      }));
    },
    getPlaceProfile: (countySiruta, scope) => served(repo.getPlaceProfile(countySiruta, scope)),
    listPlaces: (scope) => served(repo.listPlaces(scope)),
    getVerification: (scope) => served(repo.getVerification(scope)),
    listAcquisitions: (f, page) => served(repo.listAcquisitions(f, page)),
    getAcquisition: (key) => served(repo.getAcquisition(key)),
    listContractors: (f, page) => served(repo.listContractors(f, page)),
    listFirmContracts: (cui, page) => served(repo.listFirmContracts(cui, page)),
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
