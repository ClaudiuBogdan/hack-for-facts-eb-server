/**
 * Contract awards (PROC-KB0Z step 1): GraphQL. New names beside the retired
 * legacy `procurementContracts` / `procurementContract`, whose shapes (a numeric
 * id, contract numbers, value states) these views cannot serve. The SDL is always
 * served; with PROCUREMENT_CA_RECORDS_ENABLED off every query answers
 * SERVICE_UNAVAILABLE. Same usecases as REST.
 */

import { GraphQLError } from 'graphql';

import { withLoggedReason } from '@/infra/graphql/security.js';
import { GRAPHQL_ERROR_CODE, type ApiError } from '@/modules/shared/index.js';

import { markNoStore } from './no-store.js';
import {
  caBuyerSummary,
  caWinnerSummary,
  getCaRecord,
  listCaBuyerRecords,
  listCaWinnerRecords,
  OUTSIDE_WINDOW_RESOURCE,
  outsideWindowFloor,
  type CaRecordsDeps,
} from '../../core/ca-records-usecases.js';

import type { Result } from 'neverthrow';

export const caRecordsTypeDefs = /* GraphQL */ `
  """
  The published window of contract awards: award days from floor, the first award day the
  release serves (read with the answer: it can move when a release is published). from is the
  asked start raised to the floor; to is inclusive. Earlier records are not published.
  """
  type ProcurementCaWindow {
    floor: Date!
    from: Date!
    to: Date
  }

  """
  A contract award's buyer. authority: named by its public registry name, else by the name the
  portal writes for its code, or a null name. person_masked: a buyer that is a person, shown with
  a masked name or none; never look up its name by code elsewhere. unknown: no record says which
  (a buyer with none); no name.
  """
  type ProcurementCaBuyer {
    fiscalCode: String!
    "authority | person_masked | unknown. Treat any other value as showing no name."
    displayKind: String!
    name: String
    """
    Where the name comes from. registry: the registry view (for a code no registry names it gives
    the code itself). portal: the portal's own wording for this code, not checked against a
    registry; say so beside the name. Null with a null name and for a person's masked name.
    """
    nameSource: String
    countyCode: String
    siruta: String
    region: String
  }

  """
  A winner of a contract award. company (a name), person_masked (a masked name), code_only (no
  name) carry fiscalCode; withheld and unidentified carry neither code nor name. disclosed is true
  for a supplier in the direct-acquisition gate (D6), false for one outside it: a registry-named
  company seen only in awards (company, with its registry name), or one shown masked or by code.
  """
  type ProcurementCaWinner {
    order: Int
    """
    company | person_masked | code_only | withheld | unidentified | foreign. foreign (PROC-7MDE): a
    winner with no Romanian code whose portal country is not Romania, shown with its country and its
    name as published (owner, 30 Nov); never a fiscal code, disclosed null.
    """
    displayKind: String!
    fiscalCode: String
    name: String
    disclosed: Boolean
    "foreign winners only: the country, ISO 3166-1 alpha-2 (e.g. TR). Null for every other kind."
    country: String
    "True: a partner in a joint award, read from the bidding documents. False: a winner the award notice lists. Null: not known."
    groupPartner: Boolean
  }

  "A lot of a contract award. estimatedValue is an estimate as published, never a total."
  type ProcurementCaLot {
    lotOrder: Int!
    lotNumber: String
    title: String
    cpvCode: String
    estimatedValue: String
    "RON, EUR or USD as the portal names it; portal:<number> for a number we have no name for. Null: none stated."
    currency: String
    isEuFunded: Boolean
    cancelledStatus: String
  }

  """
  One contract award (one contract identity). Money is decimal text in lei unless named native.
  recordId is build-scoped: it can move after a later build; procurementContractAward still
  resolves an earlier id (reanchored).
  """
  type ProcurementCaRecord {
    recordId: ID!
    "ordinary | call_off | framework_agreement"
    contractKind: String
    "awarded | framework_ceiling"
    valueKind: String!
    "In market totals (false for a record under identity or amount review)."
    additive: Boolean!
    "awarded | identity_review | amount_review (the published amount is shown and not counted; flags give the reason)"
    status: String!
    "confirmed | unverified | null"
    headStatus: String
    amountLei: String
    nativeAmount: String
    "RON, EUR or USD as the portal names it; portal:<number> for a number we have no name for. Null: none stated."
    currency: String
    fxSource: String
    vatBasis: String!
    amountOrigin: String
    "list_value | page_value | foreign_equivalent | native_disagreement | zero | negative | joint_win | amount_against_estimate | repeated_ceiling"
    flags: [String!]!
    "The latest observed change in reported price, in lei; not added to amountLei."
    changeLei: String
    changePublicationDay: Date
    awardDay: Date
    publicationDay: Date
    buyer: ProcurementCaBuyer
    cpvCode: String
    cpvDivision: String
    cpvGroup: String
    cpvClass: String
    procedureId: String
    noticeNo: String
    title: String
    "The portal page of the current notice."
    sourceUrl: String
    winnerCount: Int!
    lotCount: Int!
    """
    The number of offers the portal reports for this contract, as published: one number for the
    whole contract, also when it has several lots. Null: not known (the portal reports none, or 0).
    """
    offersReceived: Int
    """
    often_framework_number on every call-off with a number: the portal often repeats the number of
    the framework agreement there, and does not say when. Null otherwise.
    """
    offersReceivedNote: String
    winners: [ProcurementCaWinner!]!
  }

  """
  A buyer's contract awards in the window: counts only (no lei sum yet). undatedCount counts the
  buyer's records with no award day, which no dated list or count includes.
  """
  type ProcurementCaBuyerSummary {
    "The release's stamp, to compare answers. Not a date to show: that is awardsAsOf."
    dataAsOf: DateTime!
    "The day the served awards were read from the portal; later awards are not included. Null: not known."
    awardsAsOf: Date
    """
    dataAsOf, or unavailable when the names view is not readable (no winner code is then shown).
    Every contract-award answer is no-store: winner codes and names can be withdrawn without
    dataAsOf moving, so never keep them beyond the response that carried them.
    """
    disclosureKey: String!
    window: ProcurementCaWindow!
    buyer: ProcurementCaBuyer!
    recordCount: Int!
    valuedCount: Int!
    identityReviewCount: Int!
    undatedCount: Int!
  }

  """
  A winner code's contract awards in the window: counts only (no lei sum). Only a supplier whose
  code is shown and that is in the direct-acquisition gate (D6) or a registry-named company has
  one; every other code is NOT_FOUND, the same answer whether or not it won anything. undatedCount
  counts its records with no award day.
  """
  type ProcurementCaWinnerSummary {
    "The release's stamp, to compare answers. Not a date to show: that is awardsAsOf."
    dataAsOf: DateTime!
    "The day the served awards were read from the portal; later awards are not included. Null: not known."
    awardsAsOf: Date
    "dataAsOf (a winner lookup needs the names view). Every contract-award answer is no-store."
    disclosureKey: String!
    window: ProcurementCaWindow!
    "As its records show it (company, person_masked or code_only; disclosed false outside D6); order null."
    winner: ProcurementCaWinner!
    recordCount: Int!
    valuedCount: Int!
    identityReviewCount: Int!
    undatedCount: Int!
  }

  type ProcurementCaRecordPage {
    "The release's stamp, to compare answers. Not a date to show: that is awardsAsOf."
    dataAsOf: DateTime!
    "The day the served awards were read from the portal; later awards are not included. Null: not known."
    awardsAsOf: Date
    disclosureKey: String!
    window: ProcurementCaWindow!
    items: [ProcurementCaRecord!]!
    page: Int!
    pageSize: Int!
    "The records in the window."
    total: Int!
    hasMore: Boolean!
    "True when the window holds more records than a list may reach (row 10000): narrow it."
    depthLimited: Boolean!
  }

  """
  Labelled short description. A null lotOrder identifies the current award notice.
  """
  type ProcurementCaDescription {
    lotOrder: Int
    text: String!
  }

  type ProcurementCaRecordDetail {
    "The release's stamp, to compare answers. Not a date to show: that is awardsAsOf."
    dataAsOf: DateTime!
    "The day the served awards were read from the portal; later awards are not included. Null: not known."
    awardsAsOf: Date
    disclosureKey: String!
    record: ProcurementCaRecord!
    lots: [ProcurementCaLot!]!
    descriptions: [ProcurementCaDescription!]!
    "True when the id asked for was issued by an earlier build; use record.recordId from now on."
    reanchored: Boolean!
  }

  enum ProcurementCaListSort {
    awardDayDesc
    awardDayAsc
    amountDesc
  }

  extend type Query {
    """
    A buyer's contract awards in the published window: counts. Each contract-award query field
    reads in its own database snapshot and reports its dataAsOf (summaries and lists also their
    window.floor): when one operation combines several, compare them and refetch if they differ.
    """
    procurementContractAwardSummary(
      buyerFiscalCode: String!
      from: Date
      to: Date
    ): ProcurementCaBuyerSummary!
    """
    A buyer's contract awards in the published window. Pages reach at most row 10000 (depthLimited
    says when the window holds more: narrow it); pageSize at most 50. Its own snapshot: compare
    dataAsOf with the other contract-award fields of the operation.
    """
    procurementContractAwards(
      buyerFiscalCode: String!
      from: Date
      to: Date
      sort: ProcurementCaListSort = awardDayDesc
      page: Int = 1
      pageSize: Int = 20
    ): ProcurementCaRecordPage!
    """
    One contract award with its winners and lots. NOT_FOUND when absent; NOT_FOUND with
    extensions.reason OUTSIDE_PUBLISHED_WINDOW and extensions.floor (YYYY-MM-DD, the release's
    published floor) when its award day is before the floor. Its own
    snapshot: compare dataAsOf with the other contract-award fields of the operation.
    """
    procurementContractAward(recordId: ID!): ProcurementCaRecordDetail!
    """
    A winner code's contract awards in the published window: counts. NOT_FOUND for any code not
    shown, or neither in the direct-acquisition gate (D6) nor a registry-named company. Its own snapshot: compare dataAsOf with
    the other contract-award fields of the operation.
    """
    procurementContractAwardWinnerSummary(
      winnerFiscalCode: String!
      from: Date
      to: Date
    ): ProcurementCaWinnerSummary!
    """
    The contract awards a winner code won in the published window (a joint win included), as
    procurementContractAwards pages them. NOT_FOUND for any code not shown, or neither in the
    direct-acquisition gate (D6) nor a registry-named company. Its own snapshot: compare dataAsOf with the other contract-award
    fields of the operation.
    """
    procurementContractAwardsByWinner(
      winnerFiscalCode: String!
      from: Date
      to: Date
      sort: ProcurementCaListSort = awardDayDesc
      page: Int = 1
      pageSize: Int = 20
    ): ProcurementCaRecordPage!
  }
`;

const unwrap = <T>(result: Result<T, ApiError>): T => {
  if (result.isErr()) {
    const error = result.error;
    throw withLoggedReason(
      new GraphQLError(error.message, {
        extensions: {
          code: GRAPHQL_ERROR_CODE[error.type],
          ...(error.type === 'NotFound' &&
            error.resource === OUTSIDE_WINDOW_RESOURCE && {
              reason: 'OUTSIDE_PUBLISHED_WINDOW',
              // The release's floor (YYYY-MM-DD), so a client never parses the message.
              ...(outsideWindowFloor(error) !== null && { floor: outsideWindowFloor(error) }),
            }),
        },
      }),
      error.type === 'ServiceUnavailable' ? error.reason : undefined
    );
  }
  return result.value;
};

interface WindowArgs {
  buyerFiscalCode: string;
  from?: string | null;
  to?: string | null;
}

interface WinnerWindowArgs {
  winnerFiscalCode: string;
  from?: string | null;
  to?: string | null;
}

interface PageArgs {
  sort?: string | null;
  page?: number | null;
  pageSize?: number | null;
}

export const makeCaRecordsResolvers = (deps: CaRecordsDeps) => ({
  ProcurementCaWinner: {
    name: (winner: { name: string | null }, _a: unknown, context: unknown) => {
      markNoStore(context);
      return winner.name;
    },
  },
  // Every root marks the answer no-store before it reads: a winner code or name can be withdrawn
  // without dataAsOf moving (a selection of fiscalCode alone must not be cached either).
  Query: {
    procurementContractAwardSummary: async (_root: unknown, args: WindowArgs, context: unknown) => {
      markNoStore(context);
      return unwrap(await caBuyerSummary(deps, args));
    },
    procurementContractAwards: async (
      _root: unknown,
      args: WindowArgs & PageArgs,
      context: unknown
    ) => {
      markNoStore(context);
      return unwrap(
        await listCaBuyerRecords(deps, {
          ...args,
          page: args.page ?? 1,
          pageSize: args.pageSize ?? 20,
        })
      );
    },
    procurementContractAward: async (
      _root: unknown,
      args: { recordId: string },
      context: unknown
    ) => {
      markNoStore(context);
      return unwrap(await getCaRecord(deps, args.recordId));
    },
    procurementContractAwardWinnerSummary: async (
      _root: unknown,
      args: WinnerWindowArgs,
      context: unknown
    ) => {
      markNoStore(context);
      return unwrap(await caWinnerSummary(deps, args));
    },
    procurementContractAwardsByWinner: async (
      _root: unknown,
      args: WinnerWindowArgs & PageArgs,
      context: unknown
    ) => {
      markNoStore(context);
      return unwrap(
        await listCaWinnerRecords(deps, {
          ...args,
          page: args.page ?? 1,
          pageSize: args.pageSize ?? 20,
        })
      );
    },
  },
});
