/**
 * Site-wide D6 (owner, 2026-11-18): the supplier codes the API may name as a
 * direct-acquisition supplier, read from the data platform's public view
 * `procurement_v3.supplier_disclosure` (the public companies of its
 * `supplier_privacy` classification; SEC-GRANTS-PROC-2211). Every row is
 * disclosed, so it is read whole.
 *
 * The set is rewritten in the nightly publish together with
 * `procurement_v3.da_release.data_as_of`, so it is cached per `data_as_of`: each
 * call reads that one timestamp and reloads the set only when it moved. Both
 * reads share one read-only repeatable-read snapshot. Concurrent calls share a
 * load only until it starts reading: a call never joins a load whose snapshot
 * may predate the call, so it sees every publication committed before it began.
 *
 * Fails closed. An absent schema, table or release row yields an EMPTY set:
 * every supplier is withheld. An absent source is cached briefly so a missing
 * table is not re-probed on every request. A read that FAILS (PROC-GK3G) says
 * nothing about any supplier: it is an error to repeat, never an empty set and
 * never the set of before, and nothing of it is kept. A publication
 * older than one this process already served (a replica behind another) is
 * also withheld, and logged: the served `privacyAsOf` never goes backwards.
 *
 * Also here: the flows decorator that withholds a non-public code's
 * direct-acquisition money (its own DA totals are personal data even without
 * a name, per procurement-prod, 2026-11-18).
 */

import { sql, type Kysely } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import { makeDirectPurchasesRepo, withDirectPurchases } from './direct-purchases-repo.js';
import { makeDocumentRepo } from './document-repo.js';
import { canonicalNames, makeFlowsRepo, withPartyCodeRefusal } from './flows-repo.js';
import { DIRECT_PURCHASE_FLOW } from '../../core/direct-purchases.js';
import { serviceUnavailable, type ApiError } from '../../core/errors.js';
import { FiscalCodeSet, type PublicSupplierCodes } from '../../core/types.js';

import type {
  DirectPurchasesPort,
  DocumentRepo,
  FlowReadOptions,
  FlowsRepo,
  SupplierDisclosurePort,
} from '../../core/ports.js';
import type { ProdDatabase } from '../db/types.js';

const SCHEMA = 'procurement_v3';
/** How long an ABSENT source is trusted before it is probed again. */
const ABSENT_TTL_MS = 60_000;
/** Failed reads are logged at most this often. */
const FAILURE_LOG_MS = 60_000;

const UNREADABLE = serviceUnavailable('this part could not be read; repeat the request');

/** The public codes, in the platform's form (no leading zeros). */
const EMPTY: PublicSupplierCodes = new FiscalCodeSet([], null);
/** D6 off: no publication applies. */
const OFF: PublicSupplierCodes = new FiscalCodeSet();

/** The structured logger the port warns on (pino, Fastify's `app.log` or console). */
interface DisclosureLog {
  warn(obj: unknown, msg?: string): void;
}

const WITHHELD = (loadedAt: number): Loaded => ({ asOf: null, codes: EMPTY, loadedAt });

interface Loaded {
  readonly asOf: string | null;
  readonly codes: PublicSupplierCodes;
  readonly loadedAt: number;
}

export const makeSupplierDisclosureRepo = (
  db: Kysely<ProdDatabase>,
  enforced: boolean,
  now: () => number = Date.now,
  log: DisclosureLog = console
): SupplierDisclosurePort => {
  let cached: Loaded | null = null;
  /**
   * The newest publication served by this process. `asOf` is fixed-width ISO UTC
   * (`YYYY-MM-DDTHH:MM:SS.ffffffZ`), so string order is time order.
   */
  let newest: string | null = null;
  /** The last (read, served) pair warned about, so a lagging replica logs once. */
  let warned: string | null = null;
  /** The newest shared load; joinable only while `reading` is false. */
  let open: {
    readonly state: { reading: boolean };
    readonly loaded: Promise<Loaded | null>;
  } | null = null;
  let failureLoggedAt: number | null = null;

  /** The SQLSTATE or `none` (no connection), nothing else: a message may quote a host or a value. */
  const logFailure = (error: unknown): void => {
    if (failureLoggedAt !== null && now() - failureLoggedAt < FAILURE_LOG_MS) return;
    failureLoggedAt = now();
    const code = (error as { code?: unknown } | null)?.code;
    log.warn(
      {
        component: 'supplier-disclosure',
        code: typeof code === 'string' && /^[0-9A-Z]{5}$/u.test(code) ? code : 'none',
      },
      'D6: the supplier privacy list could not be read; answers that need it are refused'
    );
  };

  /**
   * `onRead` runs before the first statement, i.e. before the snapshot is taken. Null: the read
   * failed.
   */
  const load = async (onRead: () => void = () => undefined): Promise<Loaded | null> => {
    try {
      return await db
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute(async (trx) => {
          onRead();
          await sql`set transaction read only`.execute(trx);
          const present = await sql<{ release: boolean; privacy: boolean }>`
            select to_regclass(${`${SCHEMA}.da_release`}) is not null as release,
                   coalesce(
                     has_table_privilege(to_regclass(${`${SCHEMA}.supplier_disclosure`}), 'SELECT'),
                     false
                   ) as privacy`.execute(trx);
          const tables = present.rows[0];
          if (tables?.release !== true || !tables.privacy) return WITHHELD(now());
          const release = await sql<{ as_of: string | null }>`
            select to_char(max(data_as_of) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as as_of
            from ${sql.table(`${SCHEMA}.da_release`)}`.execute(trx);
          const asOf = release.rows[0]?.as_of ?? null;
          if (asOf === null) return WITHHELD(now());
          if (cached?.asOf === asOf) return { ...cached, loadedAt: now() };
          const rows = await sql<{ code: string }>`
            select fiscal_code_clean as code from ${sql.table(`${SCHEMA}.supplier_disclosure`)}
            where fiscal_code_clean is not null`.execute(trx);
          return {
            asOf,
            codes: new FiscalCodeSet(
              rows.rows.map((row) => row.code),
              asOf
            ),
            loadedAt: now(),
          };
        });
    } catch (error) {
      logFailure(error);
      return null;
    }
  };

  /**
   * A load the caller may share: the open one while it has not started reading
   * (its snapshot will be taken after this call began), otherwise a new one. A
   * load that already read may hold the publication before a publish the caller
   * observed (e.g. a status request right after the nightly publish).
   */
  const shared = (): Promise<Loaded | null> => {
    if (open !== null && !open.state.reading) return open.loaded;
    const state = { reading: false };
    const loaded = load(() => {
      state.reading = true;
    }).finally(() => {
      if (open?.loaded === loaded) open = null;
    });
    open = { state, loaded };
    return loaded;
  };

  /**
   * The current set: reuse it while data_as_of is unchanged; an absent source for
   * ABSENT_TTL_MS (that answer withholds everyone, so reusing it is fail-closed).
   * A `fresh` call starts its own load and shares none. A load that read an
   * older publication than one already served withholds everyone (it may come
   * from a lagging replica, or have started before a publish another load saw).
   * A failed load is an error and leaves nothing behind: the next call reads again.
   */
  const current = async (fresh: boolean): Promise<Result<Loaded, ApiError>> => {
    if (cached?.asOf === null && now() - cached.loadedAt < ABSENT_TTL_MS) return ok(cached);
    const got = await (fresh ? load() : shared());
    if (got === null) return err(UNREADABLE);
    if (got.asOf !== null && newest !== null && got.asOf < newest) {
      const pair = `${got.asOf}<${newest}`;
      if (warned !== pair) {
        warned = pair;
        log.warn(
          { component: 'supplier-disclosure', readAsOf: got.asOf, servedAsOf: newest },
          'D6: read an older supplier_privacy publication than already served; withholding every supplier'
        );
      }
      return ok(WITHHELD(got.loadedAt));
    }
    if (got.asOf !== null) newest = got.asOf;
    cached = got;
    return ok(got);
  };

  return {
    enforced,
    publicSupplierCodes: async (options): Promise<Result<PublicSupplierCodes, ApiError>> => {
      if (!enforced) return ok(OFF);
      return (await current(options?.fresh === true)).map((loaded) => loaded.codes);
    },
    privacyAsOf: async (): Promise<Result<string | null, ApiError>> => {
      if (!enforced) return ok(null);
      return (await current(false)).map((loaded) => loaded.asOf);
    },
  };
};

/**
 * Withhold a non-public code's direct purchases from its incoming flows (counts, sums, years and the
 * per-type rows). Outgoing flows (the code as payer, e.g. a buyer) name no supplier, and no other
 * flow read has the kind (`withDirectPurchases`).
 */
export const withSupplierDisclosure = (
  flows: FlowsRepo,
  disclosure: SupplierDisclosurePort
): FlowsRepo => {
  /** An unreadable publication is an error here: withheld and none shown must not hide a failure. */
  const isPublic = async (cui: string, fresh = false): Promise<Result<boolean, ApiError>> => {
    const codes = await disclosure.publicSupplierCodes({ fresh });
    return codes.andThen((read) => (read.asOf === null ? err(UNREADABLE) : ok(read.has(cui))));
  };
  /**
   * A code's incoming flows carry its direct purchases only while it is public, checked before AND
   * after the read (a nightly publish can withhold it mid-request).
   */
  const incoming = async <T>(
    cui: string,
    options: FlowReadOptions | undefined,
    read: (options: FlowReadOptions | undefined) => Promise<Result<T, ApiError>>
  ): Promise<Result<T, ApiError>> => {
    const without = () =>
      read({
        ...options,
        excludeFlowTypes: [...(options?.excludeFlowTypes ?? []), DIRECT_PURCHASE_FLOW],
      });
    const before = await isPublic(cui);
    if (before.isErr()) return err(before.error);
    if (!before.value) return without();
    const result = await read(options);
    const after = await isPublic(cui, true);
    if (after.isErr()) return err(after.error);
    return after.value ? result : without();
  };
  if (!disclosure.enforced) return flows;
  return {
    ...flows,
    getFlowSummary: (cui, direction, includeYearBreakdown, options) =>
      direction === 'in'
        ? incoming(cui, options, (o) =>
            flows.getFlowSummary(cui, direction, includeYearBreakdown, o)
          )
        : flows.getFlowSummary(cui, direction, includeYearBreakdown, options),
    getTopCounterparties: (cui, direction, limit, options) =>
      direction === 'in'
        ? incoming(cui, options, (o) => flows.getTopCounterparties(cui, direction, limit, o))
        : flows.getTopCounterparties(cui, direction, limit, options),
    getIncomingMoney: (cui, limit, options) =>
      incoming(cui, options, (o) => flows.getIncomingMoney(cui, limit, o)),
  };
};

const DIRECT_ACQUISITION_DOC = 'procurement_direct_acquisition';

/**
 * While D6 is enforced the shared document view serves no direct-acquisition
 * document: its title and text can name a withheld supplier, and legacy free
 * text is withheld (no caller today; gated so a future caller cannot bypass it).
 */
export const withDocumentDisclosure = (
  documents: DocumentRepo,
  disclosure: SupplierDisclosurePort
): DocumentRepo =>
  !disclosure.enforced
    ? documents
    : {
        findById: async (docId) => {
          const found = await documents.findById(docId);
          return found.map((doc) => (doc?.docType === DIRECT_ACQUISITION_DOC ? null : doc));
        },
        // Excluded in SQL, before the limit, so hidden rows never shorten a page.
        listByCui: (cui, limit, options) =>
          documents.listByCui(cui, limit, {
            ...options,
            excludeDocTypes: [...(options?.excludeDocTypes ?? []), DIRECT_ACQUISITION_DOC],
          }),
      };

/**
 * The kernel's flows and document repos, built ONLY through here so every read
 * that can carry a direct-acquisition supplier passes the D6 gate (the guard
 * test drives this function with a capturing database).
 */
export const makeDisclosedReadRepos = (
  db: Kysely<ProdDatabase>,
  enforced: boolean,
  log: DisclosureLog = console,
  /** The procurement grant's pool (PRJ-54YB); `db` by default. */
  procurementDb: Kysely<ProdDatabase> = db,
  /** The same grant on connections of its own, which read `supplier_disclosure` (PROC-GK3G). */
  disclosureDb: Kysely<ProdDatabase> = procurementDb
): {
  readonly supplierDisclosure: SupplierDisclosurePort;
  readonly directPurchases: DirectPurchasesPort;
  readonly flowsRepo: FlowsRepo;
  readonly documentRepo: DocumentRepo;
} => {
  const supplierDisclosure = makeSupplierDisclosureRepo(disclosureDb, enforced, Date.now, log);
  // The purchase release is read with the same grant as the disclosure.
  const directPurchases = makeDirectPurchasesRepo(procurementDb);
  const flows = withDirectPurchases(makeFlowsRepo(db), directPurchases, (cuis) =>
    canonicalNames(db, cuis)
  );
  return {
    supplierDisclosure,
    directPurchases,
    // The gate reads for the queried code before the repository does, so the
    // identifier refusal is applied once more outside it.
    flowsRepo: withPartyCodeRefusal(withSupplierDisclosure(flows, supplierDisclosure)),
    documentRepo: withDocumentDisclosure(makeDocumentRepo(db), supplierDisclosure),
  };
};
