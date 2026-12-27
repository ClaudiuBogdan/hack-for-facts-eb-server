/**
 * Contract awards (PROC-KB0Z step 1): the usecases REST and GraphQL share. A
 * buyer's counts, a buyer's records (newest award first, oldest first or by
 * amount), the same two for a winner code in the D6 gate, and one record's
 * detail, each in one snapshot. No lei sum (see `ca-records.ts`).
 */

import { err, ok, type Result } from 'neverthrow';

import {
  databaseError,
  invalidInput,
  notFound,
  serviceUnavailable,
  type ApiError,
  type NotFoundError,
} from '@/modules/shared/index.js';

import {
  CA_AWARDS_AS_OF,
  CA_LIST_MAX_DEPTH,
  CA_LIST_SORTS,
  CA_MAX_PAGE_SIZE,
  CA_WINNER_MAX_KEYS,
  isBeforeFloor,
  isCalendarDay,
  isPublicCode,
  caRecordIdOf,
  parseCaRecordId,
  lacksRegistryName,
  toCaBuyer,
  awardNames,
  toCaDescription,
  toCaLot,
  toCaRecord,
  servedFloor,
  toCaWinner,
  type CaBuyer,
  type CaDescription,
  type CaKey,
  type CaListSort,
  type CaLot,
  type CaRecord,
  type CaRecordRow,
  type CaWinner,
} from './ca-records.js';
import { publicFreeText } from './free-text-rule.js';

import type { CaMoneyRecordDetail } from './ca-money-analysis.js';
import type {
  CaAskedWindow,
  CaCounts,
  CaKeySet,
  CaRecordsReader,
  CaSnapshotOptions,
  CaRecordsRepo,
  CaWindow,
} from './ca-records-ports.js';

export interface CaRecordsDeps {
  readonly repo: CaRecordsRepo;
}

export interface CaEnvelope {
  /** `da_release.data_as_of` of the snapshot: compares answers, never a date to show. */
  readonly dataAsOf: string;
  /** The date to show: the day (YYYY-MM-DD) the awards were read from the portal. */
  readonly awardsAsOf: string;
  /**
   * dataAsOf, or `unavailable` when the names view is not readable (no winner code is then shown).
   * Not a cache key for winner identities: every answer is no-store (see the SDL).
   */
  readonly disclosureKey: string;
}

export interface CaWindowAnswer {
  /** The published window's first award day; `from` is never before it. */
  readonly floor: string;
  readonly from: string;
  readonly to: string | null;
}

export interface CaBuyerSummary extends CaEnvelope, CaCounts {
  readonly window: CaWindowAnswer;
  readonly buyer: CaBuyer;
}

export interface CaWinnerSummary extends CaEnvelope, CaCounts {
  readonly window: CaWindowAnswer;
  /** The winner as every record shows it (company, person_masked or code_only; order null). */
  readonly winner: CaWinner;
}

export interface CaRecordPage extends CaEnvelope {
  readonly window: CaWindowAnswer;
  readonly items: readonly CaRecord[];
  readonly page: number;
  readonly pageSize: number;
  /** The records in the window (exact). */
  readonly total: number;
  readonly hasMore: boolean;
  /** More records than a list may reach (row 10000): narrow the window to see the rest. */
  readonly depthLimited: boolean;
}

export interface CaRecordDetail extends CaEnvelope {
  readonly record: CaRecord;
  readonly lots: readonly CaLot[];
  readonly descriptions: readonly CaDescription[];
  /** True when the id asked for was issued by an earlier build and resolved through the keys view. */
  readonly reanchored: boolean;
}

/** The refusal for a record before the floor: it is loaded, but outside the published window. */
export const OUTSIDE_WINDOW_RESOURCE = 'contractAwardOutsideWindow';

/** The outside-window refusal, carrying the release's floor (YYYY-MM-DD) for the GraphQL extension. */
export const outsideWindow = (floor: string): NotFoundError & { readonly floor: string } =>
  Object.assign(
    notFound(
      `Contract award is outside the published window (award day from ${floor}).`,
      OUTSIDE_WINDOW_RESOURCE
    ),
    { floor }
  );

/** The floor an outside-window refusal carries; null for every other error. */
export const outsideWindowFloor = (error: ApiError): string | null =>
  error.type === 'NotFound' &&
  error.resource === OUTSIDE_WINDOW_RESOURCE &&
  'floor' in error &&
  typeof error.floor === 'string'
    ? error.floor
    : null;

/**
 * The one answer for every winner code outside the gate (not D6-disclosed, its code not shown, no
 * names row, either view unreadable, or no such code): it never says whether the code won anything.
 */
const WINNER_NOT_FOUND = (): ApiError =>
  notFound('No published contract awards for this supplier code.', 'contractAwardWinner');

const disabled = (): ApiError =>
  serviceUnavailable('Contract awards are not enabled on this server.', 'not_enabled');

const contractBreak = (what: string): ApiError =>
  databaseError(`Contract-award ${what} breaks the serving contract; response refused.`);

const BUYER_CODE = /^[1-9][0-9]{1,9}$/u;

/** A party code as digits: an `RO` prefix and leading zeros are not accepted (the views key plain codes). */
const validateCode = (code: unknown, field: string): Result<string, ApiError> =>
  typeof code === 'string' && BUYER_CODE.test(code)
    ? ok(code)
    : err(invalidInput(`${field} must be a fiscal code: 2-10 digits, no leading zero`, field));
const validateBuyerCode = (code: unknown): Result<string, ApiError> =>
  validateCode(code, 'buyerFiscalCode');

/**
 * The window asked for, checked before any read. Its start is raised to the floor only inside the
 * snapshot (`windowIn`), since the floor is the snapshot's release's.
 */
export const validateCaWindow = (
  from: string | null | undefined,
  to: string | null | undefined
): Result<CaAskedWindow, ApiError> => {
  for (const [field, day] of [
    ['from', from],
    ['to', to],
  ] as const)
    if (day !== null && day !== undefined && !isCalendarDay(day))
      return err(invalidInput(`${field} must be a calendar day (YYYY-MM-DD)`, field));
  const start = from ?? null;
  const end = to ?? null;
  if (start !== null && end !== null && start > end)
    return err(invalidInput('from is after to', 'from'));
  return ok({ from: start, to: end });
};

/** The asked window in a snapshot: its start raised to that snapshot's floor. */
export const windowIn = (asked: CaAskedWindow, floor: string): CaWindow => ({
  from: asked.from === null || asked.from < floor ? floor : asked.from,
  to: asked.to,
});

const windowAnswer = (window: CaWindow, floor: string): CaWindowAnswer => ({
  floor,
  from: window.from,
  to: window.to,
});

const inSnapshot = async <T>(
  deps: CaRecordsDeps,
  read: (
    reader: CaRecordsReader,
    envelope: CaEnvelope,
    floor: string
  ) => Promise<Result<T, ApiError>>,
  options?: CaSnapshotOptions
): Promise<Result<T, ApiError>> => {
  if (!deps.repo.enabled) return err(disabled());
  return deps.repo.snapshot(async (reader) => {
    const asOf = await reader.dataAsOf();
    if (asOf.isErr()) return err(asOf.error);
    if (asOf.value === null)
      return err(
        serviceUnavailable(
          'Contract awards hold no data yet.',
          reader.releaseReadable() ? 'no_data' : 'not_readable'
        )
      );
    return read(
      reader,
      {
        dataAsOf: asOf.value,
        awardsAsOf: CA_AWARDS_AS_OF,
        disclosureKey: reader.namesReadable() ? asOf.value : 'unavailable',
      },
      servedFloor(reader.publishedFloor())
    );
  }, options);
};

interface BuyerNames {
  readonly registry: ReadonlyMap<string, string>;
  readonly portal: ReadonlyMap<string, string>;
}

/** The names of buyers that are not persons: by registry, and by the portal where no registry names the code. */
const buyerNames = async (
  reader: CaRecordsReader,
  codes: readonly string[]
): Promise<Result<BuyerNames, ApiError>> => {
  const none = new Map<string, string>();
  if (codes.length === 0) return ok({ registry: none, portal: none });
  const registry = await reader.buyerRegistryNames(codes);
  if (registry.isErr()) return err(registry.error);
  const unnamed = codes.filter((code) => lacksRegistryName(code, registry.value.get(code) ?? null));
  if (unnamed.length === 0) return ok({ registry: registry.value, portal: none });
  const portal = await reader.buyerPortalNames(unnamed);
  if (portal.isErr()) return err(portal.error);
  return ok({ registry: registry.value, portal: portal.value });
};

/** Rows of these keys with their winners and buyers' public names, mapped. */
const recordsOf = async (
  reader: CaRecordsReader,
  rows: readonly CaRecordRow[]
): Promise<Result<CaRecord[], ApiError>> => {
  if (rows.length === 0) return ok([]);
  const winners = await reader.winnersByKeys(rows);
  if (winners.isErr()) return err(winners.error);
  // Only a buyer the view says is not a person, with a public code's shape, is named by code.
  const named = [
    ...new Set(
      rows.flatMap((row) =>
        row.buyerPerson === false && row.buyerCode !== null && isPublicCode(row.buyerCode)
          ? [row.buyerCode]
          : []
      )
    ),
  ];
  const names = await buyerNames(reader, named);
  if (names.isErr()) return err(names.error);
  const records: CaRecord[] = [];
  for (const row of rows) {
    const own = winners.value.filter(
      (winner) => winner.sourceName === row.sourceName && winner.matchId === row.matchId
    );
    const buyer =
      row.buyerCode === null
        ? null
        : {
            code: row.buyerCode,
            person: row.buyerPerson,
            maskedName: row.buyerNameMasked,
            registryName: names.value.registry.get(row.buyerCode) ?? null,
            portalName: names.value.portal.get(row.buyerCode) ?? null,
          };
    const record = toCaRecord(row, buyer, own);
    if (record.isErr()) return err(record.error);
    records.push(record.value);
  }
  return ok(records);
};

const checkPage = (page: number, pageSize: number): ApiError | null => {
  if (!Number.isSafeInteger(page) || page < 1)
    return invalidInput('page must be an integer >= 1', 'page');
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > CA_MAX_PAGE_SIZE)
    return invalidInput(
      `pageSize must be an integer from 1 to ${String(CA_MAX_PAGE_SIZE)}`,
      'pageSize'
    );
  if ((page - 1) * pageSize >= CA_LIST_MAX_DEPTH)
    return invalidInput(
      `page reaches beyond row ${String(CA_LIST_MAX_DEPTH)}; narrow the window`,
      'page'
    );
  return null;
};

export const caBuyerSummary = async (
  deps: CaRecordsDeps,
  request: { buyerFiscalCode: unknown; from?: string | null; to?: string | null }
): Promise<Result<CaBuyerSummary, ApiError>> => {
  const code = validateBuyerCode(request.buyerFiscalCode);
  if (code.isErr()) return err(code.error);
  const asked = validateCaWindow(request.from, request.to);
  if (asked.isErr()) return err(asked.error);
  return inSnapshot(deps, async (reader, envelope, floor) => {
    const window = windowIn(asked.value, floor);
    const counts = await reader.buyerCounts(code.value, window);
    if (counts.isErr()) return err(counts.error);
    const probe = await reader.buyerProbe(code.value);
    if (probe.isErr()) return err(probe.error);
    const person = probe.value?.person ?? null;
    const names = await buyerNames(reader, person === false ? [code.value] : []);
    if (names.isErr()) return err(names.error);
    const buyer = toCaBuyer(
      {
        code: code.value,
        person,
        maskedName: probe.value?.maskedName ?? null,
        registryName: names.value.registry.get(code.value) ?? null,
        portalName: names.value.portal.get(code.value) ?? null,
      },
      // The place is a record's; the summary does not read one.
      { countyCode: null, siruta: null, region: null }
    );
    return ok({ ...envelope, ...counts.value, window: windowAnswer(window, floor), buyer });
  });
};

export const listCaBuyerRecords = async (
  deps: CaRecordsDeps,
  request: {
    buyerFiscalCode: unknown;
    from?: string | null;
    to?: string | null;
    sort?: string | null;
    page: number;
    pageSize: number;
  }
): Promise<Result<CaRecordPage, ApiError>> => {
  const code = validateBuyerCode(request.buyerFiscalCode);
  if (code.isErr()) return err(code.error);
  const asked = validateCaWindow(request.from, request.to);
  if (asked.isErr()) return err(asked.error);
  const sort = request.sort ?? 'awardDayDesc';
  if (!(CA_LIST_SORTS as readonly string[]).includes(sort))
    return err(invalidInput('Invalid sort.', 'sort'));
  const fault = checkPage(request.page, request.pageSize);
  if (fault !== null) return err(fault);
  const offset = (request.page - 1) * request.pageSize;
  const limit = Math.min(request.pageSize, CA_LIST_MAX_DEPTH - offset);
  return inSnapshot(deps, async (reader, envelope, floor) => {
    const window = windowIn(asked.value, floor);
    const counts = await reader.buyerCounts(code.value, window);
    if (counts.isErr()) return err(counts.error);
    const keys = await reader.buyerKeys({
      buyerCode: code.value,
      window,
      sort: sort as CaListSort,
      offset,
      limit,
    });
    if (keys.isErr()) return err(keys.error);
    const rows = keys.value.length === 0 ? ok([]) : await reader.recordsByKeys(keys.value);
    if (rows.isErr()) return err(rows.error);
    // Every key the keys step read has its row in the same snapshot.
    if (rows.value.length !== keys.value.length) return err(contractBreak('key without a row'));
    const items = await recordsOf(reader, rows.value);
    if (items.isErr()) return err(items.error);
    const total = counts.value.recordCount;
    return ok({
      ...envelope,
      window: windowAnswer(window, floor),
      items: items.value,
      page: request.page,
      pageSize: request.pageSize,
      total,
      hasMore: offset + items.value.length < Math.min(total, CA_LIST_MAX_DEPTH),
      depthLimited: total > CA_LIST_MAX_DEPTH,
    });
  });
};

/**
 * A winner code's key set, read only for a code in the contract-award gate (owner, 25 Nov: the
 * supplier gate is widened for registry-named companies seen only in awards): the names view
 * shows the code (code_shown), and either D6 discloses it (`supplier_disclosure`, as the DA
 * supplier filter keys it) or the view names it (`named`: registry evidence of a company, NGO or
 * public body, never a person form). Either view unreadable fails closed. The winner rows must
 * agree: all disclosed for a D6 code, none for a named code outside D6. Anything else is the one
 * WINNER_NOT_FOUND. The DA release keeps the D6 gate alone.
 */
const winnerKeySet = async (
  reader: CaRecordsReader,
  code: string
): Promise<Result<{ winner: CaWinner; keys: CaKeySet | null }, ApiError>> => {
  const gate = await reader.winnerGate(code);
  if (gate.isErr()) return err(gate.error);
  const { disclosed, naming, viewNamed } = gate.value;
  if (naming?.source !== 'view' || naming.kind === 'hidden') return err(WINNER_NOT_FOUND());
  if (!disclosed && !viewNamed) return err(WINNER_NOT_FOUND());
  const winner = toCaWinner({
    sourceName: '',
    matchId: '',
    winnerOrder: null,
    fiscalCode: code,
    supplierDisclosed: disclosed,
    naming,
  });
  // A gate code toCaWinner would not show (not an organization code's shape): outside the gate.
  if (winner.fiscalCode !== code) return err(WINNER_NOT_FOUND());
  const found = await reader.winnerKeys(code, CA_WINNER_MAX_KEYS + 1);
  if (found.isErr()) return err(found.error);
  // The same snapshot read the code's D6 state: a winner row that says otherwise is a break.
  if (disclosed ? !found.value.allDisclosed : found.value.anyDisclosed)
    return err(contractBreak('winner disclosure'));
  const keys = found.value.keys;
  if (keys.length > CA_WINNER_MAX_KEYS)
    return err(serviceUnavailable('This supplier has more contract awards than a list may read.'));
  if (keys.length === 0) return ok({ winner, keys: null });
  // Every source the code wins in (PROC-4ZMQ: release 2 added the archive host): one statement
  // orders all of them, so offset paging is the same as for one source.
  return ok({ winner, keys: keySetOf(keys) });
};

/**
 * The key set of a winner's keys: grouped by source, the sources ordered by name, each match id
 * once, in the order first seen. Never empty for a non-empty key list.
 */
export const keySetOf = (keys: readonly CaKey[]): CaKeySet => {
  const bySource = new Map<string, Set<string>>();
  for (const key of keys) {
    const ids = bySource.get(key.sourceName) ?? new Set<string>();
    ids.add(key.matchId);
    bySource.set(key.sourceName, ids);
  }
  return {
    sources: [...bySource.keys()]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((sourceName) => ({ sourceName, matchIds: [...(bySource.get(sourceName) ?? [])] })),
  };
};

const NO_COUNTS: CaCounts = {
  recordCount: 0,
  valuedCount: 0,
  identityReviewCount: 0,
  undatedCount: 0,
};

/**
 * The winner summary's statements each stop at 5 s, below the client's 6 s probe deadline, so a
 * scan the client has abandoned does not run on for long (PROC-JTCQ). The bound is per statement,
 * not per request: pool checkout and the earlier reads add to it, so a slow spell can still end a
 * little after 6 s; a firm request deadline would need the remaining time budgeted before the scan.
 * A timeout is the same retryable Timeout refusal as before, never an answer.
 */
export const CA_WINNER_SUMMARY_TIMEOUT_MS = 5_000;
const WINNER_SUMMARY_SNAPSHOT: CaSnapshotOptions = {
  statementTimeoutMs: CA_WINNER_SUMMARY_TIMEOUT_MS,
};

export const caWinnerSummary = async (
  deps: CaRecordsDeps,
  request: { winnerFiscalCode: unknown; from?: string | null; to?: string | null }
): Promise<Result<CaWinnerSummary, ApiError>> => {
  const code = validateCode(request.winnerFiscalCode, 'winnerFiscalCode');
  if (code.isErr()) return err(code.error);
  const asked = validateCaWindow(request.from, request.to);
  if (asked.isErr()) return err(asked.error);
  return inSnapshot(
    deps,
    async (reader, envelope, floor) => {
      const window = windowIn(asked.value, floor);
      const set = await winnerKeySet(reader, code.value);
      if (set.isErr()) return err(set.error);
      const keys = set.value.keys;
      const counts = keys === null ? ok(NO_COUNTS) : await reader.keySetCounts(keys, window);
      if (counts.isErr()) return err(counts.error);
      return ok({
        ...envelope,
        ...counts.value,
        window: windowAnswer(window, floor),
        winner: set.value.winner,
      });
    },
    WINNER_SUMMARY_SNAPSHOT
  );
};

export const listCaWinnerRecords = async (
  deps: CaRecordsDeps,
  request: {
    winnerFiscalCode: unknown;
    from?: string | null;
    to?: string | null;
    sort?: string | null;
    page: number;
    pageSize: number;
  }
): Promise<Result<CaRecordPage, ApiError>> => {
  const code = validateCode(request.winnerFiscalCode, 'winnerFiscalCode');
  if (code.isErr()) return err(code.error);
  const asked = validateCaWindow(request.from, request.to);
  if (asked.isErr()) return err(asked.error);
  const sort = request.sort ?? 'awardDayDesc';
  if (!(CA_LIST_SORTS as readonly string[]).includes(sort))
    return err(invalidInput('Invalid sort.', 'sort'));
  const fault = checkPage(request.page, request.pageSize);
  if (fault !== null) return err(fault);
  const offset = (request.page - 1) * request.pageSize;
  const limit = Math.min(request.pageSize, CA_LIST_MAX_DEPTH - offset);
  return inSnapshot(deps, async (reader, envelope, floor) => {
    const window = windowIn(asked.value, floor);
    const set = await winnerKeySet(reader, code.value);
    if (set.isErr()) return err(set.error);
    const keySet = set.value.keys;
    const counts = keySet === null ? ok(NO_COUNTS) : await reader.keySetCounts(keySet, window);
    if (counts.isErr()) return err(counts.error);
    const keys =
      keySet === null
        ? ok([])
        : await reader.keySetPage({
            keys: keySet,
            window,
            sort: sort as CaListSort,
            offset,
            limit,
          });
    if (keys.isErr()) return err(keys.error);
    const rows = keys.value.length === 0 ? ok([]) : await reader.recordsByKeys(keys.value);
    if (rows.isErr()) return err(rows.error);
    if (rows.value.length !== keys.value.length) return err(contractBreak('key without a row'));
    const items = await recordsOf(reader, rows.value);
    if (items.isErr()) return err(items.error);
    // Every record of the list shows the code it was asked for among its winners.
    if (!items.value.every((item) => item.winners.some((w) => w.fiscalCode === code.value)))
      return err(contractBreak('winner list'));
    const total = counts.value.recordCount;
    return ok({
      ...envelope,
      window: windowAnswer(window, floor),
      items: items.value,
      page: request.page,
      pageSize: request.pageSize,
      total,
      hasMore: offset + items.value.length < Math.min(total, CA_LIST_MAX_DEPTH),
      depthLimited: total > CA_LIST_MAX_DEPTH,
    });
  });
};

export const getCaRecord = async (
  deps: CaRecordsDeps,
  recordId: unknown
): Promise<Result<CaRecordDetail, ApiError>> => {
  const parsed = typeof recordId === 'string' ? parseCaRecordId(recordId) : null;
  if (parsed === null)
    return err(
      invalidInput('recordId must be <source>:ca:<publication id>:<contract id>', 'recordId')
    );
  return inSnapshot(deps, async (reader, envelope, floor) => {
    let key: CaKey = { sourceName: parsed.sourceName, matchId: parsed.matchId };
    // The award day first, from a plain column: nothing more of a record outside the window is read.
    let dated = await reader.awardDayOf(key);
    if (dated.isErr()) return err(dated.error);
    let reanchored = false;
    if (dated.value === null) {
      // An id from an earlier build: its appearance's identity under today's key.
      const current = await reader.currentKeyOf(parsed);
      if (current.isErr()) return err(current.error);
      if (current.value === null || current.value.matchId === parsed.matchId)
        return err(notFound('Contract award not found.', 'contractAward'));
      key = current.value;
      reanchored = true;
      dated = await reader.awardDayOf(key);
      if (dated.isErr()) return err(dated.error);
    }
    if (dated.value === null) return err(notFound('Contract award not found.', 'contractAward'));
    if (isBeforeFloor(dated.value.awardDay, floor)) return err(outsideWindow(floor));
    const rows = await reader.recordsByKeys([key]);
    if (rows.isErr()) return err(rows.error);
    const row = rows.value[0];
    // The same row the award day was read from, in the same snapshot.
    if (row?.awardDay !== dated.value.awardDay) return err(contractBreak('record'));
    const records = await recordsOf(reader, [row]);
    if (records.isErr()) return err(records.error);
    const record = records.value[0];
    if (record === undefined) return err(contractBreak('record'));
    const lotRows = await reader.lotsOf(key);
    if (lotRows.isErr()) return err(lotRows.error);
    if (lotRows.value.length !== row.lotCount) return err(contractBreak('lot count'));
    const descriptions =
      reader.descriptionsOf !== undefined ? await reader.descriptionsOf(key) : ok([]);
    if (descriptions.isErr()) return err(descriptions.error);
    const names = awardNames(row.title, lotRows.value, descriptions.value);
    const lots: CaLot[] = [];
    for (const lotRow of lotRows.value) {
      const lot = toCaLot(lotRow, names);
      if (lot.isErr()) return err(lot.error);
      lots.push(lot.value);
    }
    return ok({
      ...envelope,
      record: { ...record, title: publicFreeText(row.title, names) },
      lots,
      descriptions: descriptions.value.map((text) => toCaDescription(text, names)),
      reanchored,
    });
  });
};

// ── Details of money-build records (PROC-KB0Z records) ──────────────────────────

/** The winner kinds a records row names a supplier for (with a code; a code-only one unnamed). */
const SHOWN_WINNER_KINDS: ReadonlySet<string> = new Set(['company', 'person_masked', 'code_only']);

/**
 * A served record's details for an analytics records row, gated exactly as the contract-award
 * surfaces gate them (`toCaRecord`): the buyer by its person flag (a person is never named by code),
 * the title by the free-text rule, each winner by the names view and D6. A joint award (more than
 * one winner row), or a single winner the gate withholds or cannot identify, names no supplier.
 */
export const caMoneyRecordDetailOf = (record: CaRecord): CaMoneyRecordDetail => {
  const buyer = record.buyer;
  const solo = record.winners.length === 1 ? record.winners[0] : undefined;
  const shown =
    solo !== undefined && SHOWN_WINNER_KINDS.has(solo.displayKind) && solo.fiscalCode !== null
      ? solo
      : undefined;
  return {
    title: record.title,
    authorityCui: buyer?.displayKind === 'authority' ? buyer.fiscalCode : null,
    // This row has no place to say that a name is the portal's wording, so it keeps the answer
    // from before for such a buyer: the code alone.
    authorityName:
      (buyer?.displayKind === 'authority' && buyer.nameSource !== 'portal') ||
      buyer?.displayKind === 'person_masked'
        ? buyer.name
        : null,
    supplierCui: shown?.fiscalCode ?? null,
    supplierName: shown === undefined || shown.displayKind === 'code_only' ? null : shown.name,
    supplierDisplayKind:
      shown === undefined ? null : (shown.displayKind as 'company' | 'person_masked' | 'code_only'),
  };
};

/**
 * The details of money-build record ids (`<source>:ca:<publication>:<contract>`) in one snapshot:
 * each id by its own key first; an id the release re-keyed through the keys view (one batch read);
 * then the rows, their winners and buyers' names, mapped as every contract-award surface maps them.
 * An id the release no longer holds, one dated before the release's published floor, or one that
 * does not parse, is absent from the answer.
 */
export const caMoneyRecordDetails = async (
  deps: CaRecordsDeps,
  recordIds: readonly string[]
): Promise<Result<ReadonlyMap<string, CaMoneyRecordDetail>, ApiError>> => {
  const parsed = new Map<string, NonNullable<ReturnType<typeof parseCaRecordId>>>();
  for (const id of new Set(recordIds)) {
    const appearance = parseCaRecordId(id);
    if (appearance !== null) parsed.set(id, appearance);
  }
  if (parsed.size === 0) return ok(new Map());
  return inSnapshot(deps, async (reader, _envelope, floor) => {
    const own = (id: string): CaKey => {
      const p = parsed.get(id);
      return { sourceName: p?.sourceName ?? '', matchId: p?.matchId ?? '' };
    };
    const direct = await reader.recordsByKeys([...parsed.keys()].map(own));
    if (direct.isErr()) return err(direct.error);
    const rowOf = new Map<string, CaRecordRow>();
    for (const row of direct.value) rowOf.set(caRecordIdOf(row), row);
    // The key each id is served under: its own, or today's from the keys view.
    const keyOf = new Map<string, CaKey>();
    const missing: string[] = [];
    for (const id of parsed.keys()) {
      if (rowOf.has(caRecordIdOf(own(id)))) keyOf.set(id, own(id));
      else missing.push(id);
    }
    if (missing.length > 0) {
      const current = await reader.currentKeysOf(
        missing.flatMap((id) => {
          const p = parsed.get(id);
          return p === undefined ? [] : [p];
        })
      );
      if (current.isErr()) return err(current.error);
      const rekeyed: CaKey[] = [];
      for (const id of missing) {
        const key = current.value.get(caRecordIdOf(own(id)));
        if (key === undefined || caRecordIdOf(key) === caRecordIdOf(own(id))) continue;
        keyOf.set(id, key);
        if (!rowOf.has(caRecordIdOf(key))) rekeyed.push(key);
      }
      if (rekeyed.length > 0) {
        const more = await reader.recordsByKeys(rekeyed);
        if (more.isErr()) return err(more.error);
        for (const row of more.value) rowOf.set(caRecordIdOf(row), row);
      }
    }
    // Only rows on or after the release's floor are mapped (their winners read): a record before it
    // has no details here, and its lookups never fail the page (Sol round 2).
    const records = await recordsOf(
      reader,
      [...rowOf.values()].filter((row) => !isBeforeFloor(row.awardDay, floor))
    );
    if (records.isErr()) return err(records.error);
    const recordOf = new Map(records.value.map((record) => [record.recordId, record]));
    const details = new Map<string, CaMoneyRecordDetail>();
    for (const [id, key] of keyOf) {
      const record = recordOf.get(caRecordIdOf(key));
      // A record before the release's published floor has no details here, as the single-record
      // read refuses it (Sol round 1): the build row is still listed, without them.
      if (record !== undefined && !isBeforeFloor(record.awardDay, floor))
        details.set(id, caMoneyRecordDetailOf(record));
    }
    return ok(details);
  });
};
