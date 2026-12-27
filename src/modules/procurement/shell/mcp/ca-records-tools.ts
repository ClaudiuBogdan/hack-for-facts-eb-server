/**
 * Contract awards (PROC-KB0Z step 1): MCP tools. Registered only when
 * PROCUREMENT_CA_RECORDS_ENABLED is on; the same usecases (and so the same
 * window, buyer and winner rules) as GraphQL and REST.
 */

import { z } from 'zod';

import {
  GRAPHQL_ERROR_CODE,
  type ApiError,
  type KernelMcpTool,
  type McpToolOutput,
} from '@/modules/shared/index.js';

import {
  caBuyerSummary,
  caWinnerSummary,
  getCaRecord,
  listCaBuyerRecords,
  listCaWinnerRecords,
  type CaRecordPage,
  type CaRecordsDeps,
  type CaWindowAnswer,
} from '../../core/ca-records-usecases.js';
import { CA_LIST_SORTS, CA_MAX_PAGE_SIZE } from '../../core/ca-records.js';

const failure = (kind: string, error: ApiError): McpToolOutput => ({
  ok: false,
  kind,
  error: error.message,
  errorType: error.type,
  errorCode: GRAPHQL_ERROR_CODE[error.type],
});

const RULES_NOTE =
  'SEAP awards (contracte atribuite) before window.floor are unpublished. Undated awards count separately. Amounts are in lei, without a total. The latest changeLei is separate from amountLei. Price changes and records under identity or amount review are nonadditive. Personal buyers remain masked. A buyer code provides no name lookup. Withheld winners have no name or code. Winner names and codes are for this answer only and cannot be retained. offersReceived covers all lots. Null means unknown. often_framework_number may reflect the framework instead of competition for a call-off. IDs are build-specific.';

const CODE = z.string().regex(/^[1-9][0-9]{1,9}$/u);
const DAY = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u);

const windowShape = { from: DAY.optional(), to: DAY.optional() };
const pageShape = {
  sort: z.enum(CA_LIST_SORTS).optional(),
  page: z.number().int().min(1).optional(),
  pageSize: z.number().int().min(1).max(CA_MAX_PAGE_SIZE).optional(),
};

const text = (args: Record<string, unknown>, key: string): string | null => {
  const value = args[key];
  return typeof value === 'string' ? value : null;
};

const pageOf = (args: Record<string, unknown>) => ({
  sort: text(args, 'sort'),
  page: typeof args['page'] === 'number' ? args['page'] : 1,
  pageSize: typeof args['pageSize'] === 'number' ? args['pageSize'] : 20,
});

/** The window a count or a list covers, with its end when the caller gave one. */
const windowText = ({ from, to }: CaWindowAnswer): string =>
  `from ${from}${to === null ? '' : ` to ${to}`}`;

const pageOutput = (
  kind: string,
  query: Record<string, unknown>,
  page: CaRecordPage,
  subject: string
): McpToolOutput => ({
  ok: true,
  kind,
  query,
  items: page.items,
  meta: {
    page: page.page,
    pageSize: page.pageSize,
    total: page.total,
    hasMore: page.hasMore,
    depthLimited: page.depthLimited,
    window: page.window,
    dataAsOf: page.dataAsOf,
    awardsAsOf: page.awardsAsOf,
    disclosureKey: page.disclosureKey,
  },
  summary: `${String(page.total)} contract award(s) ${subject} ${windowText(page.window)}; page ${String(page.page)} shows ${String(page.items.length)}.${page.depthLimited ? ' More than a list reaches: narrow the window.' : ''} Awards as of ${page.awardsAsOf}.`,
});

export const makeCaRecordsMcpTools = (deps: CaRecordsDeps): readonly KernelMcpTool[] => [
  {
    name: 'get_procurement_contract_award_summary',
    title: 'Contract award counts by buyer',
    description: `Counts of awards, valued records, cases under identity review and undated records for a buyer's fiscal code. ${RULES_NOTE}`,
    strictInput: true,
    inputShape: { buyerFiscalCode: CODE, ...windowShape },
    async handler(args) {
      const kind = 'procurement_contract_award_summary';
      const query = {
        buyerFiscalCode: text(args, 'buyerFiscalCode'),
        from: text(args, 'from'),
        to: text(args, 'to'),
      };
      const result = await caBuyerSummary(deps, query);
      if (result.isErr()) return failure(kind, result.error);
      const summary = result.value;
      return {
        ok: true,
        kind,
        query,
        item: summary,
        meta: {
          dataAsOf: summary.dataAsOf,
          awardsAsOf: summary.awardsAsOf,
          disclosureKey: summary.disclosureKey,
        },
        summary: `${String(summary.recordCount)} contract award(s) ${windowText(summary.window)} (${String(summary.undatedCount)} undated apart). Awards as of ${summary.awardsAsOf}.`,
      };
    },
  },
  {
    name: 'list_procurement_contract_awards',
    title: 'Contract awards by buyer',
    description: `Dated awards and winners for a buyer's fiscal code. Sort by date (newest first by default) or amount. Up to ${String(CA_MAX_PAGE_SIZE)} records per page through row 10,000. ${RULES_NOTE}`,
    strictInput: true,
    inputShape: { buyerFiscalCode: CODE, ...windowShape, ...pageShape },
    async handler(args) {
      const kind = 'procurement_contract_awards';
      const request = {
        buyerFiscalCode: text(args, 'buyerFiscalCode'),
        from: text(args, 'from'),
        to: text(args, 'to'),
        ...pageOf(args),
      };
      const result = await listCaBuyerRecords(deps, request);
      if (result.isErr()) return failure(kind, result.error);
      return pageOutput(kind, request, result.value, 'of this buyer');
    },
  },
  {
    name: 'get_procurement_contract_award_winner_summary',
    title: 'Contract award counts by winner',
    description: `Award counts (contracte câștigate) for a winning supplier's fiscal code. Only disclosed codes in the direct acquisition gate or named by the registry qualify. Other codes return NOT_FOUND regardless of awards. ${RULES_NOTE}`,
    strictInput: true,
    inputShape: { winnerFiscalCode: CODE, ...windowShape },
    async handler(args) {
      const kind = 'procurement_contract_award_winner_summary';
      const request = {
        winnerFiscalCode: text(args, 'winnerFiscalCode'),
        from: text(args, 'from'),
        to: text(args, 'to'),
      };
      const result = await caWinnerSummary(deps, request);
      if (result.isErr()) return failure(kind, result.error);
      const summary = result.value;
      return {
        ok: true,
        kind,
        // The code is echoed only by the answer's winner (shown, as every record shows it).
        query: { from: request.from, to: request.to },
        item: summary,
        meta: {
          dataAsOf: summary.dataAsOf,
          awardsAsOf: summary.awardsAsOf,
          disclosureKey: summary.disclosureKey,
        },
        summary: `${String(summary.recordCount)} contract award(s) won ${windowText(summary.window)} (${String(summary.undatedCount)} undated apart). Awards as of ${summary.awardsAsOf}.`,
      };
    },
  },
  {
    name: 'list_procurement_contract_awards_by_winner',
    title: 'Contract awards by winner',
    description: `Dated awards (contracte câștigate) for a winning supplier's fiscal code, including joint wins. Only disclosed codes in the direct acquisition gate or named by the registry qualify. Other codes return NOT_FOUND. Date or amount order, up to ${String(CA_MAX_PAGE_SIZE)} per page through row 10,000. ${RULES_NOTE}`,
    strictInput: true,
    inputShape: { winnerFiscalCode: CODE, ...windowShape, ...pageShape },
    async handler(args) {
      const kind = 'procurement_contract_awards_by_winner';
      const request = {
        winnerFiscalCode: text(args, 'winnerFiscalCode'),
        from: text(args, 'from'),
        to: text(args, 'to'),
        ...pageOf(args),
      };
      const result = await listCaWinnerRecords(deps, request);
      if (result.isErr()) return failure(kind, result.error);
      // The code is echoed only by the records' winners (shown, as every record shows it).
      const query = { from: request.from, to: request.to, ...pageOf(args) };
      return pageOutput(kind, query, result.value, 'won');
    },
  },
  {
    name: 'get_procurement_contract_award',
    title: 'Contract award, winners and lots',
    description: `One award (atribuire) by recordId, with winners and lots. No lot estimate represents a total. Older IDs resolve against the current build. Awards before the publication window return NOT_FOUND. ${RULES_NOTE}`,
    strictInput: true,
    inputShape: { recordId: z.string().min(1).max(200) },
    async handler(args) {
      const kind = 'procurement_contract_award';
      const recordId = text(args, 'recordId') ?? '';
      const result = await getCaRecord(deps, recordId);
      if (result.isErr()) return failure(kind, result.error);
      const detail = result.value;
      return {
        ok: true,
        kind,
        query: { recordId },
        item: detail,
        meta: {
          dataAsOf: detail.dataAsOf,
          awardsAsOf: detail.awardsAsOf,
          disclosureKey: detail.disclosureKey,
          reanchored: detail.reanchored,
        },
        summary: `Contract award ${detail.record.recordId}${detail.reanchored ? ' (re-anchored from an earlier id)' : ''}: ${detail.record.amountLei ?? 'no amount'} lei, award day ${detail.record.awardDay ?? 'unknown'}, ${String(detail.record.winnerCount)} winner(s), ${String(detail.lots.length)} lot(s). Awards as of ${detail.awardsAsOf}.`,
      };
    },
  },
];
