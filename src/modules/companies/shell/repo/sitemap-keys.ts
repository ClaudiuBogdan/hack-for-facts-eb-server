/**
 * Companies — the candidates of the client's `companies` child sitemap (kernel `/api/v1/sitemap`;
 * owner, 3 Dec 2026, relayed by root): every legal person whose profile opens and shows
 * substance. Each leg is the company page's own read, written as one whole-edition statement
 * (the per-company reads cannot run 1.8M times):
 *
 *  - opens: the registry scope is published (`captureRegistryScope`, once per build); the
 *    pinned edition's profile is `legal_person_eligibility = 'eligible'`; a public
 *    `core.organizations` row of kind `company` exists (the profile read finds none otherwise);
 *  - a typed year: a public `financials` row whose `financial_qualification_active` row (public)
 *    the page's mapper reads as assessed (`mapQualification`: the evaluator it knows, all 21
 *    statuses known, the net result's status and value agreeing), with turnover or employees
 *    reported and present, or the net result reported (`reportedValue`);
 *  - an IFRS-file year: `ifrs_form_financials` under `ifrsFormYears`' where-clause, for a year
 *    with no typed statement (the client's `yearRowsOf`), of a form the mapper knows, with a
 *    numeric turnover, net result or employees, while the page's own probe reads both IFRS views
 *    (`getIfrsFormSeries` not null); its parent rule (no non-public directory row of the code)
 *    is the kernel's directory rule, which every listed code passes;
 *  - public money: `money_flows` as payee, a receipt type (the client's `isReceiptFlow`), with a
 *    non-zero per-type sum (`getFlowSummary` and the client's `valued`);
 *  - direct purchases of a shown supplier with a non-zero sum in the reviewed release
 *    (`DirectPurchasesPort`). It is read with another grant, so the companies that nothing else
 *    holds up are read by their codes, after the cursor. While D6 is enforced the page checks it before
 *    and after its read (`withSupplierDisclosure`): the list reads D6 before its read and again
 *    after it, and is used only under the same D6 publication, which moves with every release.
 *
 * The page's name is the module's own (`profileFromRow` then `displayName`); a name that carries
 * a natural person's legal-form marker (the kernel's `hasNaturalPersonFormMarker`, in code) or
 * that shows only the code is left out and counted (personal-data, 3 Dec). The kernel then
 * applies the directory rule and the natural-person forms (G2) to every code.
 *
 * Cost (root, prod, 3 Dec): one statement of about 2 minutes and 46 GB of reads. So one pod
 * builds at a time (an advisory lock in the read-only transaction; the other pod's attempt fails
 * and retries), and the builder shares its list through the queue's Redis, keyed by the registry
 * scope and written while the lock is held: the other pod reads it instead of building, and the
 * kernel guards it there again. The list's scope is the registry scope and D6's publication: the
 * share is keyed by both, and a list read from it, or built, is used only if both, read again
 * last, are still the ones captured at the start.
 */

import { sql, type Kysely } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  databaseError,
  decodeSharedList,
  encodeSharedList,
  hasNaturalPersonFormMarker,
  isBlankName,
  isOnlyTheCode,
  serviceUnavailable,
  type ApiError,
  type DirectPurchasesPort,
  type ProdDatabase,
  type PublicSupplierCodes,
  type SitemapCandidates,
  type SitemapListSource,
  type SitemapShare,
  type SupplierDisclosurePort,
} from '@/modules/shared/index.js';

import { captureRegistryScope, profileFromRow, type ProfileColumnsRow } from './registry-sql.js';
import {
  displayName,
  isPublished,
  registryScopeKey,
  type RegistryUnavailableCause,
} from '../../core/registry.js';
import {
  COMPANY_FINANCIAL_METRICS,
  COMPANY_METRIC_STATUSES,
  COMPANY_QUALIFICATION_EVALUATOR,
  COMPANY_REPORTING_FORMS,
} from '../../core/types.js';

/** Rows fetched from the cursor at a time. */
const FETCH_ROWS = 20_000;
/**
 * The life of a shared list: two hours, enough for the other pod's build of the same day. A
 * reader takes a shared list as new, so a share that outlived the refresh age (20 hours) would
 * hand an old list to the next refresh and keep it about 40 hours (codex review, 3 Dec).
 */
const SHARE_TTL_SECONDS = 2 * 60 * 60;
/** Codes read at a time for the companies held up by direct purchases alone. */
const CODES_PER_READ = 10_000;
/**
 * The receipt flows a company page shows as money received (the client's `FLOW_META`), without the
 * kinds the kernel never returns from this table (`UNALLOCATED_FLOW_TYPES`, direct purchases).
 */
const RECEIPT_FLOWS = ['procurement_contract', 'pnrr_payment', 'budget_execution'] as const;

const BUSY = 'another pod is building the companies list';
const MALFORMED = 'a companies sitemap row is malformed';
const SCOPE_CHANGED =
  'the company registry or the supplier disclosure changed while the sitemap list was read';
const FAILED = 'the companies sitemap could not be read';

/**
 * The key of a shared list: the module's own registry scope key. Its version moves when the rule of
 * the list does: a list built under another rule is never read.
 */
export const companiesShareKey = (scopeKey: string): string => `sitemap:companies:v2:${scopeKey}`;

/** One streamed row: the code and the fields the page names it by. */
interface CompanyRow {
  readonly cui: unknown;
  readonly p_name: unknown;
  readonly p_name_basis: unknown;
  readonly p_legal_form: unknown;
  readonly p_eligibility_reason: unknown;
  readonly core_name: unknown;
}

const textOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

/** A profile row of the name fields only: every other column reads as unknown (null). */
const nameRow = (row: CompanyRow & { cui: string }): ProfileColumnsRow => ({
  p_cui: row.cui,
  p_identity_observations: null,
  p_identifier_count: null,
  p_unresolved_identifier_count: null,
  p_unidentified_observations: null,
  p_name: row.p_name as string | null,
  p_name_basis: row.p_name_basis as string | null,
  p_legal_form: row.p_legal_form as string | null,
  p_legal_form_basis: null,
  p_recorded_date: null,
  p_recorded_date_basis: null,
  p_county_code: null,
  p_county_basis: null,
  p_county_name: null,
  p_uat_siruta_code: null,
  p_uat_basis: null,
  p_uat_name: null,
  p_status_code: null,
  p_status_basis: null,
  p_caen_coverage: null,
  p_status_coverage: null,
  p_legal_person_eligibility: 'eligible',
  p_eligibility_reason: row.p_eligibility_reason as string | null,
  p_eligibility_policy_version: null,
});

/** `mapQualification`'s reading of an assessed row: every status one it knows. */
const statusesKnown = sql.join(
  COMPANY_FINANCIAL_METRICS.map(
    (metric) =>
      sql`${sql.ref(`q.${metric}_status`)} in (${sql.join(
        COMPANY_METRIC_STATUSES.map((status) => sql.lit(status))
      )})`
  ),
  sql` and `
);

/** The IFRS-file years no typed statement covers (the client's `yearRowsOf`). */
const ifrsLeg = sql`
    select distinct v.cui
      from companies_v2.ifrs_form_financials v
     where v.privacy_class = 'public'
       and v.reporting_form in (${sql.join(COMPANY_REPORTING_FORMS.map((form) => sql.lit(form)))})
       and (v.turnover is not null or v.net_result is not null or v.employees is not null)
       and exists (select 1 from companies_v2.financial_indicators i
                    where i.cui = v.cui and i.year = v.year and i.source_system = v.source_system
                      and i.source_snapshot_id = v.source_snapshot_id
                      and i.statement_profile_hash = v.statement_profile_hash
                      and i.privacy_class = 'public')
       and not exists (select 1 from companies_v2.financials fy
                        where fy.cui = v.cui and fy.year = v.year and fy.privacy_class = 'public')`;
/**
 * No IFRS-file year. PostgreSQL checks every relation a statement names, also under `where
 * false`: a statement that named the IFRS views would fail while the page cannot read them.
 */
const noIfrsLeg = sql`select p0.cui from companies_v2.onrc_published_profiles p0 where false`;

/** The columns of a listed company, and the profiles that open: the page's own conditions. */
const listedColumns = sql`p.cui, p.name as p_name, p.name_basis as p_name_basis,
         p.legal_form as p_legal_form, p.eligibility_reason as p_eligibility_reason,
         o.name as core_name`;
const openProfiles = sql`companies_v2.onrc_published_profiles p
    join core.organizations o on o.cui = p.cui and o.kind = 'company' and o.privacy_class = 'public'`;
const eligibleIn = (editionId: string) => sql`p.edition_id = ${sql.lit(editionId)}::bigint
     and p.legal_person_eligibility = 'eligible'`;

/** The open, eligible profiles among `codes`, with their names. */
const companiesByCode = (editionId: string, codes: readonly string[]) => sql<CompanyRow>`
  select ${listedColumns}
    from ${openProfiles}
   where ${eligibleIn(editionId)} and p.cui = any(${codes}::text[])`;

/**
 * The whole-edition statement: the open, eligible profiles with substance other than direct
 * purchases, and their names. Its values are literals (a cursor's statement takes no parameters): the
 * edition id is checked digits, the rest are this module's constants. The IFRS-file leg is read
 * only while the page's own probe can read both IFRS views; otherwise the statement names
 * neither. Exported for its test.
 */
export const companiesStatement = (editionId: string, options: { readonly ifrs: boolean }) => sql`
  with typed as (
    select distinct fin.cui
      from companies_v2.financials fin
      join companies_v2.financial_qualification_active q
        on q.cui = fin.cui and q.year = fin.year and q.privacy_class = 'public'
     where fin.privacy_class = 'public'
       and q.evaluator_version = ${sql.lit(COMPANY_QUALIFICATION_EVALUATOR)}
       and q.assessment = 'assessed'
       and ${statusesKnown}
       and (q.net_result_status = 'reported') = (q.net_result_value is not null)
       and (q.net_result_value is null or q.net_result_value::text ~ '^-?[0-9]+([.][0-9]+)?$')
       and ((q.turnover_status = 'reported' and fin.turnover is not null)
         or (q.employees_status = 'reported' and fin.employees is not null)
         or q.net_result_status = 'reported')
  ), ifrs as (
    ${options.ifrs ? ifrsLeg : noIfrsLeg}
  ), money as (
    select distinct m.cui
      from (select mf.payee_cui as cui, mf.flow_type
              from flows.money_flows mf
             where mf.payee_cui is not null
               and mf.flow_type in (${sql.join(RECEIPT_FLOWS.map((flow) => sql.lit(flow)))})
             group by mf.payee_cui, mf.flow_type
            having coalesce(sum(mf.amount_ron), 0) <> 0) m
  )
  select ${listedColumns}
    from ${openProfiles}
    left join typed t on t.cui = p.cui
    left join ifrs i on i.cui = p.cui
    left join money mo on mo.cui = p.cui
   where ${eligibleIn(editionId)}
     and (t.cui is not null or i.cui is not null or mo.cui is not null)`;

type Listed =
  | { readonly kind: 'shared'; readonly codes: readonly string[] }
  | {
      readonly kind: 'built';
      readonly codes: readonly string[];
      readonly withSubstance: number;
      readonly droppedShownNameMarker: number;
      readonly droppedNameless: number;
      readonly droppedWithheldMoney: number;
      /** Why the share read just before the build gave no list. */
      readonly shareRead: string;
      /** What became of the share. */
      readonly share: string;
    };

type ShareRead = { readonly codes: readonly string[] } | { readonly miss: string };

/** D6 as one read gives it: the public suppliers (null while D6 is off) and its publication. */
interface Disclosure {
  readonly suppliers: PublicSupplierCodes | null;
  /** Part of the list's scope: `d6-off`, or the publication the set was read from. */
  readonly key: string;
}

const EDITION = /^[1-9][0-9]{0,18}$/u;

export interface CompaniesSitemapDeps {
  readonly db: Kysely<ProdDatabase>;
  /** The queue's Redis share; null builds on every pod (one at a time). */
  readonly share: SitemapShare | null;
  /** Site-wide D6: whether a supplier's direct-acquisition money shows on its page. */
  readonly supplierDisclosure: SupplierDisclosurePort;
  /** The direct purchases of the page, from the reviewed release. */
  readonly directPurchases: Pick<DirectPurchasesPort, 'suppliersWithMoney' | 'shownSuppliers'>;
  /** Whether the page can read the IFRS views now (the module's own probe; an error fails). */
  readonly ifrsReadable: () => Promise<Result<boolean, ApiError>>;
  /** Told why the registry is unavailable, for the server's log. */
  readonly registryUnavailable?: (cause: RegistryUnavailableCause) => void;
}

export const makeCompaniesSitemapSources = (
  deps: CompaniesSitemapDeps
): readonly SitemapListSource[] => [
  {
    type: 'companies',
    async listKeys(signal): Promise<Result<SitemapCandidates, ApiError>> {
      const abandoned = () => err(serviceUnavailable('the sitemap build was abandoned'));
      const isAbandoned = (): boolean => signal.aborted;
      const scope = await captureRegistryScope(deps.db, deps.registryUnavailable);
      if (scope.isErr()) return err(scope.error);
      if (isAbandoned()) return abandoned();
      if (scope.value.state === 'unavailable')
        return err(serviceUnavailable(scope.value.reason ?? ''));
      // No published edition (or access withdrawn): no company page opens, so no code is listed.
      if (!isPublished(scope.value)) {
        return ok({ keys: [], facts: { withSubstance: 0, listPath: 'built', share: 'share-off' } });
      }
      const editionId = scope.value.editionId;
      if (!EDITION.test(editionId))
        return err(serviceUnavailable('the pinned edition id is malformed'));
      const registryKey = registryScopeKey(scope.value);

      /** D6 now; at least as new as anything read before the call. */
      const readDisclosure = async (): Promise<Result<Disclosure, ApiError>> => {
        if (!deps.supplierDisclosure.enforced) return ok({ suppliers: null, key: 'd6-off' });
        const codes = await deps.supplierDisclosure.publicSupplierCodes({ fresh: true });
        if (codes.isErr()) return err(codes.error);
        // Unreadable or absent (asOf null): everyone withheld, as on the page.
        const asOf = codes.value.asOf ?? 'none';
        return ok({ suppliers: codes.value, key: `d6-${encodeURIComponent(asOf)}` });
      };
      // D6's publication is part of the list's scope: a list is never used under another one.
      const disclosure = await readDisclosure();
      if (disclosure.isErr()) return err(disclosure.error);
      if (isAbandoned()) return abandoned();
      const key = companiesShareKey(`${registryKey}:${disclosure.value.key}`);

      /** Whether the registry and D6 are still the ones this list is for; a read error fails. */
      const sameScope = async (db: Kysely<ProdDatabase>): Promise<Result<boolean, ApiError>> => {
        const now = await captureRegistryScope(db, deps.registryUnavailable);
        if (now.isErr()) return err(now.error);
        // Unreadable is a failed read, as at the start: its reason, never a scope change.
        if (now.value.state === 'unavailable')
          return err(serviceUnavailable(now.value.reason ?? ''));
        if (!isPublished(now.value) || registryScopeKey(now.value) !== registryKey)
          return ok(false);
        const d6 = await readDisclosure();
        if (d6.isErr()) return err(d6.error);
        return ok(d6.value.key === disclosure.value.key);
      };
      const readShare = async (): Promise<ShareRead> => {
        if (deps.share === null) return { miss: 'share-off' };
        const read = await deps.share.read(key);
        if (read.isErr()) return { miss: 'share-unreachable' };
        if (read.value === null) return { miss: 'share-missing' };
        const decoded = await decodeSharedList(key, read.value);
        if (decoded.isErr()) return { miss: `share-${decoded.error}` };
        return { codes: decoded.value };
      };
      // The reading pod cannot count what the builder left out: only the path is a fact here.
      const shared = async (
        codes: readonly string[]
      ): Promise<Result<SitemapCandidates, ApiError>> => {
        // The registry or D6 may have moved while the share was read: that list is not this scope's.
        const same = await sameScope(deps.db);
        if (same.isErr()) return err(same.error);
        if (!same.value) return err(serviceUnavailable(SCOPE_CHANGED));
        return ok({ keys: codes, facts: { listPath: 'shared', share: 'share-read' } });
      };

      const before = await readShare();
      if ('codes' in before) return shared(before.codes);
      if (isAbandoned()) return abandoned();
      const ifrs = await deps.ifrsReadable();
      if (ifrs.isErr()) return err(ifrs.error);
      if (isAbandoned()) return abandoned();
      const suppliers = disclosure.value.suppliers;

      let listed: Listed;
      try {
        listed = await deps.db.transaction().execute(async (trx): Promise<Listed> => {
          await sql`set transaction read only`.execute(trx);
          await sql`set local statement_timeout = '600s'`.execute(trx);
          // A cursor is planned for its first rows by default; this one is read to the end, so it
          // is planned as the plain statement root measured (the whole edition, about 2 minutes).
          await sql`set local cursor_tuple_fraction = 1`.execute(trx);
          const lock = await sql<{ locked: unknown }>`
            select pg_try_advisory_xact_lock(hashtext('transparenta.sitemap.companies')) as locked`.execute(
            trx
          );
          if (lock.rows[0]?.locked !== true) throw new BusyError();
          // The other pod may have finished while this one waited for the lock.
          const after = await readShare();
          if ('codes' in after) return { kind: 'shared', codes: after.codes };
          if (isAbandoned()) throw new AbandonedError();
          const purchases = await deps.directPurchases.suppliersWithMoney();
          if (purchases.isErr()) throw new ScopeReadError(purchases.error);
          /** The suppliers with money that nothing else has held up so far. */
          const byPurchases = new Set(purchases.value);
          if (isAbandoned()) throw new AbandonedError();
          await sql`declare sitemap_companies no scroll cursor for ${companiesStatement(editionId, {
            ifrs: ifrs.value,
          })}`.execute(trx);
          const codes: string[] = [];
          let withSubstance = 0;
          let droppedShownNameMarker = 0;
          let droppedNameless = 0;
          let droppedWithheldMoney = 0;
          /** Lists a company by the name its page shows; `shows`: whether its page has substance. */
          const consider = (row: CompanyRow, shows: (cui: string) => boolean): void => {
            if (
              typeof row.cui !== 'string' ||
              !textOrNull(row.p_name) ||
              !textOrNull(row.p_name_basis) ||
              !textOrNull(row.p_legal_form) ||
              !textOrNull(row.p_eligibility_reason) ||
              !textOrNull(row.core_name)
            ) {
              throw new MalformedError();
            }
            withSubstance += 1;
            const cui = row.cui;
            const profile = profileFromRow(nameRow({ ...row, cui }), false);
            const shown = displayName(row.core_name ?? '', profile, cui, false).name;
            if (isOnlyTheCode(shown, cui) || isBlankName(shown)) {
              droppedNameless += 1;
            } else if (hasNaturalPersonFormMarker(shown)) {
              droppedShownNameMarker += 1;
            } else if (shows(cui)) {
              codes.push(cui);
            } else {
              droppedWithheldMoney += 1;
            }
          };
          for (;;) {
            if (isAbandoned()) throw new AbandonedError();
            const page =
              await sql<CompanyRow>`fetch forward ${sql.lit(FETCH_ROWS)} from sitemap_companies`.execute(
                trx
              );
            if (page.rows.length === 0) break;
            for (const row of page.rows) {
              consider(row, () => true);
              byPurchases.delete(row.cui as string);
            }
          }
          // The companies direct purchases alone hold up: under the page's own two gates.
          const rest = [...byPurchases];
          const cleared = await deps.directPurchases.shownSuppliers(rest);
          if (cleared.isErr()) throw new ScopeReadError(cleared.error);
          for (let start = 0; start < rest.length; start += CODES_PER_READ) {
            if (isAbandoned()) throw new AbandonedError();
            const page = await companiesByCode(
              editionId,
              rest.slice(start, start + CODES_PER_READ)
            ).execute(trx);
            for (const row of page.rows) {
              consider(
                row,
                (cui) => cleared.value.has(cui) && (suppliers === null || suppliers.has(cui))
              );
            }
          }
          if (isAbandoned()) throw new AbandonedError();
          // Shared while the lock is held, so the next pod to take it finds the list.
          let share = 'share-off';
          if (deps.share !== null) {
            const blob = await encodeSharedList(key, codes);
            if (isAbandoned()) throw new AbandonedError();
            const written = await deps.share.write(key, blob, SHARE_TTL_SECONDS);
            share = written.isOk() ? 'share-written' : 'share-write-failed';
            if (isAbandoned()) throw new AbandonedError();
          }
          // Last, as the page checks again after its read: the registry and D6 are still this
          // list's. A list shared here and refused for a move can still be taken by a reader whose
          // own last check ran before that move: it is the list of the scope that reader saw.
          const same = await sameScope(trx);
          if (same.isErr()) throw new ScopeReadError(same.error);
          if (!same.value) throw new ScopeChangedError();
          if (isAbandoned()) throw new AbandonedError();
          return {
            kind: 'built',
            codes,
            withSubstance,
            droppedShownNameMarker,
            droppedNameless,
            droppedWithheldMoney,
            shareRead: after.miss,
            share,
          };
        });
      } catch (error) {
        if (error instanceof BusyError) return err(serviceUnavailable(BUSY));
        if (error instanceof AbandonedError) return abandoned();
        if (error instanceof ScopeChangedError) return err(serviceUnavailable(SCOPE_CHANGED));
        if (error instanceof ScopeReadError) return err(error.apiError);
        if (error instanceof MalformedError) return err(databaseError(MALFORMED));
        return err(databaseError(FAILED));
      }
      if (listed.kind === 'shared') return shared(listed.codes);
      return ok({
        keys: listed.codes,
        facts: {
          withSubstance: listed.withSubstance,
          droppedShownNameMarker: listed.droppedShownNameMarker,
          droppedNameless: listed.droppedNameless,
          droppedWithheldMoney: listed.droppedWithheldMoney,
          listPath: 'built',
          shareRead: listed.shareRead,
          share: listed.share,
        },
      });
    },
  },
];

class BusyError extends Error {}
class AbandonedError extends Error {}
class MalformedError extends Error {}
class ScopeChangedError extends Error {}
class ScopeReadError extends Error {
  constructor(readonly apiError: ApiError) {
    super(apiError.message);
  }
}
