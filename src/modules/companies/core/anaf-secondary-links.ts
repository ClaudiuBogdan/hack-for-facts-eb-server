import { err, ok, type Result } from 'neverthrow';

import {
  buildNextCursor,
  decodeCursor,
  filterHash,
  invalidInput,
  serviceUnavailable,
  withoutLeadingZeros,
  type ApiError,
} from '@/modules/shared/index.js';

import { isCivilDate } from './analytics-release.js';
import {
  confirmServedScope,
  unavailableRegistry,
  type CompanyRegistryScopePort,
} from './registry.js';

export interface AnafSecondaryArgs {
  readonly cui: string;
  readonly effectiveDate?: string | null;
  readonly first?: number | null;
  readonly after?: string | null;
}

export interface AnafEdition {
  readonly effectiveDate: string;
  readonly taxpayerClass: 'LARGE' | 'MEDIUM';
}

export interface AnafSecondaryLink {
  readonly branchCui: string;
  readonly parentCui: string;
  readonly edition: AnafEdition;
  readonly pdf: {
    readonly sourceUrl: string;
    readonly fileSha256: string;
    readonly page: number;
    readonly fileOrdinal: number;
  };
}

export interface AnafSecondaryRequest {
  readonly cui: string;
  readonly effectiveDate: string | null;
  readonly first: number;
  readonly after: string | null;
}

export interface AnafSecondaryRows {
  readonly availableEditions: readonly AnafEdition[];
  readonly selectedEditions: readonly AnafEdition[];
  readonly asSecondary: readonly AnafSecondaryLink[];
  /** One extra admitted observation tells us whether there is another page. */
  readonly centralPage: readonly AnafSecondaryLink[];
  readonly visibleObservationCount: number;
}

export type AnafSecondaryReader = (
  request: AnafSecondaryRequest
) => Promise<Result<AnafSecondaryRows, ApiError>>;

const checkedCui = (raw: string): string | null => {
  const compact = raw.replace(/ /gu, '');
  if (!/^(?:RO)?[0-9]{2,10}$/iu.test(compact)) return null;
  const cui = withoutLeadingZeros(compact.replace(/^RO/iu, ''));
  if (cui.length < 2) return null;
  // Right-align the digits preceding the control digit with the fiscal-code weights.
  const digits = cui.slice(0, -1).padStart(9, '0');
  const sum = [7, 5, 3, 2, 1, 7, 5, 3, 2].reduce(
    (total, weight, i) => total + weight * Number(digits[i]),
    0
  );
  return ((sum * 10) % 11) % 10 === Number(cui.at(-1)) ? cui : null;
};

/** The catalogue is ordered newest first, before either CUI role is considered. */
export const selectAnafEditions = (available: readonly AnafEdition[], date: string | null) =>
  available.filter((edition, index) =>
    date === null
      ? available.findIndex((other) => other.taxpayerClass === edition.taxpayerClass) === index
      : edition.effectiveDate === date
  );

const cursorScope = (request: AnafSecondaryRequest, editions: readonly AnafEdition[]) => ({
  sort: 'companyAnafSecondaryLinks',
  dir: 'desc' as const,
  fhash: filterHash(JSON.stringify([request.cui, request.effectiveDate, editions])),
});

export const invalidAnafCursor = () =>
  invalidInput('Invalid ANAF cursor. Restart pagination.', 'after');

export interface AnafKey extends AnafEdition {
  readonly branchCui: string;
}

export const anafPageKey = (
  request: AnafSecondaryRequest,
  editions: readonly AnafEdition[]
): Result<AnafKey | null, ApiError> => {
  if (request.after === null) return ok(null);
  const scope = cursorScope(request, editions);
  // The shared codec coerces tuple members to strings. A malformed object
  // with its own toString property can fail that coercion.
  let decoded;
  try {
    decoded = decodeCursor(request.after, scope);
  } catch {
    return err(invalidAnafCursor());
  }
  if (decoded.isErr()) return err(invalidAnafCursor());
  const keys = decoded.value.keys;
  const [date, taxpayerClass, branchCui] = keys;
  const edition = editions.find(
    (e) => e.effectiveDate === date && e.taxpayerClass === taxpayerClass
  );
  if (
    edition === undefined ||
    keys.length !== 3 ||
    branchCui === undefined ||
    checkedCui(branchCui) !== branchCui ||
    buildNextCursor({ ...scope, lastKeys: keys }) !== request.after
  ) {
    return err(invalidAnafCursor());
  }
  return ok({ ...edition, branchCui });
};

export const lookupAnafSecondaryLinks = async (
  read: AnafSecondaryReader,
  args: AnafSecondaryArgs
) => {
  const cui = checkedCui(args.cui);
  if (cui === null) return err(invalidInput('Expected a valid fiscal code', 'cui'));
  const effectiveDate = args.effectiveDate ?? null;
  if (effectiveDate !== null && !isCivilDate(effectiveDate))
    return err(invalidInput('Expected a calendar date (YYYY-MM-DD)', 'effectiveDate'));
  const first = args.first ?? 20;
  if (!Number.isInteger(first) || first < 1 || first > 50)
    return err(invalidInput('first must be between 1 and 50', 'first'));
  const after = args.after ?? null;
  if (after !== null && (after.length > 512 || !/^[\w-]+$/u.test(after)))
    return err(invalidAnafCursor());

  const request = { cui, effectiveDate, first, after };
  const rows = await read(request);
  return rows.map((value) => pageOf(request, value));
};

const pageOf = (request: AnafSecondaryRequest, rows: AnafSecondaryRows) => {
  const { availableEditions, selectedEditions, asSecondary, centralPage, visibleObservationCount } =
    rows;
  const { first } = request;
  const scope = cursorScope(request, selectedEditions);
  const edges = centralPage.slice(0, first).map((node) => ({
    node,
    cursor: buildNextCursor({
      ...scope,
      lastKeys: [node.edition.effectiveDate, node.edition.taxpayerClass, node.branchCui],
    }),
  }));
  return {
    availableEditions,
    selectedEditions,
    asSecondary,
    asCentral: {
      edges,
      visibleObservationCount,
      pageInfo: {
        hasNextPage: centralPage.length > first,
        endCursor: edges.at(-1)?.cursor ?? null,
      },
    },
  };
};

// A directory recheck alone misses a removed link, a withdrawn historical
// edition, or an off-page change to the visible count. Compare the bounded
// answer again after sibling fields settle, including for count-only queries.
export const confirmAnafSecondaryLinks = async (
  repo: CompanyRegistryScopePort,
  read: AnafSecondaryReader,
  args: AnafSecondaryArgs,
  served: ReturnType<typeof pageOf>
): Promise<Result<void, ApiError>> => {
  const links = [...served.asSecondary, ...served.asCentral.edges.map((edge) => edge.node)];
  const codes = links.flatMap((link) => [link.parentCui, link.branchCui]);
  const check = await confirmServedScope(repo, unavailableRegistry(), codes);
  if (check.isErr()) return err(check.error);
  const fresh = await lookupAnafSecondaryLinks(read, args);
  if (fresh.isErr() && fresh.error.type !== 'InvalidInput') return err(fresh.error);
  if (fresh.isErr() || JSON.stringify(fresh.value) !== JSON.stringify(served))
    return err(serviceUnavailable('ANAF secondary links changed during the request. Retry.'));
  return ok(undefined);
};
