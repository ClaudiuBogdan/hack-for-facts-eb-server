import { Value } from '@sinclair/typebox/value';
import { z } from 'zod';

import {
  hasEmptyMcpCondition,
  mcpToolError,
  mcpFilterSchema,
  toTypeBox,
  type FilterInput,
  type KernelMcpTool,
} from '@/modules/shared/index.js';

import { participationBlockers, type ParticipationBlocker } from '../../core/figures.js';
import { electionCompetitorsFilterSpec, electionContestsFilterSpec } from '../../core/filters.js';
import {
  ELECTION_PLACE_TYPES,
  type ElectionPlaceType,
  type ElectionTurnoutFigure,
} from '../../core/types.js';
import {
  getElectionEvent,
  getElectionResult,
  listElectionCompetitors,
  listElectionContests,
  listElectionEvents,
  listElectionResultScopes,
  type ElectionsDeps,
} from '../../core/usecases.js';

const contestsFilterSchema = toTypeBox(electionContestsFilterSpec);
const competitorsFilterSchema = toTypeBox(electionCompetitorsFilterSpec);

const FIGURES_NOTE =
  'Zero is printed explicitly. Missing figures have no row. VERIFIED matches a separate publication. UNCHECKED means the figure has not been independently confirmed. SUSPECT flags a defect. A lead does not establish a win. Votes differ from mandates. Mandate phases are nonadditive.';

const suspectParticipation = (row: { readonly turnout: readonly ElectionTurnoutFigure[] }) =>
  row.turnout.some(
    (figure) =>
      (figure.measure === 'registered' || figure.measure === 'voted') && figure.status === 'SUSPECT'
  );
const SUSPECT_TURNOUT =
  ' A suspect voter or registration count makes turnout unreliable both for that place and for any combined rate using it.';

const referendumNote = (office: string) =>
  office.startsWith('referendum:')
    ? ' Find this occurrenceKey in list_election_events or get_election_event. Check referendumValidity and ballotDate. For multi-day votes, ballotEndDate gives the last voting day.'
    : '';

const BLOCKER_TEXT: Readonly<Partial<Record<string, string>>> = {
  DIASPORA_SCOPE: 'diaspora registration does not bound participation',
  FIGURE_MISSING: 'no figure',
  FIGURE_SUSPECT: 'flagged suspect',
  FIGURE_INCOMPLETE: 'geographic coverage is not complete',
  COVERAGE_MISMATCH: 'voted and registered counts have different coverage',
  ZERO_REGISTERED: 'count is zero',
  POSTAL_REGISTRATIONS_NOT_IN_SOURCE: 'source omits postal registrations from registered voters',
  POSTAL_VOTED_ENVELOPES: 'count includes received outer postal envelopes',
  PROTOCOL_LIST_TOTAL: 'protocol total may include supplementary, mobile and postal lists',
  TURNOUT_INCLUDES_SUPPLEMENTARY_VOTERS:
    'turnout includes supplementary voters while registration uses permanent lists',
};
const blockerText = ({ reason, measure, issue }: ParticipationBlocker): string => {
  const code = issue ?? reason;
  const prefix = measure === 'registered' ? 'Registration' : 'Participation';
  const detail = BLOCKER_TEXT[code] ?? code;
  return measure === null
    ? detail.charAt(0).toUpperCase() + detail.slice(1)
    : prefix + ' (' + detail + ')';
};

const key = z.string().min(1).max(512);
const pageInput = {
  page: z.number().int().min(1).optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
};

const pageArgs = (args: Record<string, unknown>) => ({
  page: typeof args['page'] === 'number' ? args['page'] : 1,
  pageSize: typeof args['pageSize'] === 'number' ? args['pageSize'] : 20,
});

const text = (args: Record<string, unknown>, name: string): string =>
  typeof args[name] === 'string' ? args[name] : '';

const optionalText = (args: Record<string, unknown>, name: string): string | null =>
  typeof args[name] === 'string' ? args[name] : null;

/** The election tools call the same usecases as GraphQL and REST. */
export const makeElectionsMcpTools = (deps: ElectionsDeps): readonly KernelMcpTool[] => [
  {
    name: 'list_election_events',
    title: 'Published elections and rounds',
    description:
      'Lists Romanian elections (alegeri) with audited figures, ballot dates, rounds, offices and contest counts. Includes event and occurrence keys, plus contestKey for an office with one contest on that day.',
    strictInput: true,
    inputShape: pageInput,
    async handler(args) {
      const kind = 'election_events';
      const { page, pageSize } = pageArgs(args);
      const result = await listElectionEvents(deps, { page, pageSize });
      if (result.isErr()) return mcpToolError(kind, result.error);
      const { items, total, hasMore } = result.value;
      return {
        ok: true,
        kind,
        query: { page, pageSize },
        items,
        meta: { page, pageSize, total, hasMore },
        summary: `${String(total)} event(s) with published figures; page ${String(page)} shows ${String(items.length)}.`,
      };
    },
  },
  {
    name: 'get_election_event',
    title: 'Election dates and offices',
    description:
      'One published election by event key, with ballot days (tururi de vot), offices and contest counts. Unpublished events return no item.',
    strictInput: true,
    inputShape: { eventKey: key },
    async handler(args) {
      const kind = 'election_event';
      const eventKey = text(args, 'eventKey');
      const result = await getElectionEvent(deps, eventKey);
      if (result.isErr()) return mcpToolError(kind, result.error);
      return {
        ok: true,
        kind,
        query: { eventKey },
        item: result.value,
        summary:
          result.value === null
            ? `No published figures for event ${eventKey}.`
            : `Event ${eventKey}: ${String(result.value.occurrences.length)} occurrence(s).`,
      };
    },
  },
  {
    name: 'list_election_contests',
    title: 'Election contests by round',
    description: `Lists the races (competiții electorale) for one ballot day, with jurisdiction, leader, runner-up and margin. ${FIGURES_NOTE}`,
    strictInput: true,
    inputShape: {
      occurrenceKey: key,
      filter: mcpFilterSchema(electionContestsFilterSpec).optional(),
      ...pageInput,
    },
    async handler(args) {
      const kind = 'election_contests';
      const filter = args['filter'] ?? {};
      if (!Value.Check(contestsFilterSchema, filter) || hasEmptyMcpCondition(filter))
        return mcpToolError(kind, {
          type: 'InvalidInput',
          message: 'Invalid election contest filter.',
        });
      const occurrenceKey = text(args, 'occurrenceKey');
      const { page, pageSize } = pageArgs(args);
      const result = await listElectionContests(deps, {
        occurrenceKey,
        filter: filter as FilterInput,
        page,
        pageSize,
      });
      if (result.isErr()) return mcpToolError(kind, result.error);
      const { items, total, hasMore } = result.value;
      return {
        ok: true,
        kind,
        query: { occurrenceKey, filter, page, pageSize },
        items,
        meta: { page, pageSize, total, hasMore },
        summary: `${String(total)} contest(s) in ${occurrenceKey} match; page ${String(page)} shows ${String(items.length)}.`,
      };
    },
  },
  {
    name: 'get_election_result',
    title: 'Election results for one place',
    description: `Results (rezultate electorale) with votes, valid-vote shares, mandates, turnout and coverage for one office, ballot day and place. A contest key selects its breakdown. Without it the result is an office aggregate, which may be absent. A local lead covers only that place. ${FIGURES_NOTE}`,
    strictInput: true,
    inputShape: {
      occurrenceKey: key,
      office: z.string().min(1).max(64),
      scopeKey: key.describe('Place key such as uat:1017, county:AB, national or diaspora.'),
      contestKey: key
        .optional()
        .describe(
          'From the event office or list_election_contests for the same ballot day and office.'
        ),
    },
    async handler(args) {
      const kind = 'election_result';
      const request = {
        occurrenceKey: text(args, 'occurrenceKey'),
        office: text(args, 'office'),
        scopeKey: text(args, 'scopeKey'),
        contestKey: optionalText(args, 'contestKey'),
      };
      const result = await getElectionResult(deps, request);
      if (result.isErr()) return mcpToolError(kind, result.error);
      const item = result.value;
      if (item === null)
        return {
          ok: true,
          kind,
          query: request,
          item,
          summary:
            request.contestKey === null
              ? `No office aggregate for ${request.office} at ${request.scopeKey}. A contest key from list_election_contests may still have a breakdown.`
              : 'No result matches this combination of occurrence, office, contest and place keys.',
        };
      const turnoutBlockers =
        item.participation === null ? participationBlockers(item.place, item.turnout) : [];
      const jurisdiction = item.contest?.jurisdiction.placeKey ?? null;
      const scope =
        jurisdiction === null
          ? 'office aggregate'
          : jurisdiction === request.scopeKey
            ? 'contest jurisdiction'
            : 'contest breakdown';
      return {
        ok: true,
        kind,
        query: request,
        item,
        meta: {
          resultScope: scope,
          jurisdictionKey: jurisdiction,
          ...(item.participation === null ? { turnoutBlockers } : {}),
        },
        summary:
          `${request.office} at ${request.scopeKey} (${scope}).` +
          (jurisdiction !== null && jurisdiction !== request.scopeKey
            ? ` This place alone cannot establish the result for ${jurisdiction}.`
            : '') +
          (item.contest?.status === 'annulled' ? ' The contest was annulled.' : '') +
          (suspectParticipation(item) ? SUSPECT_TURNOUT : '') +
          (item.participation === null ? ' Turnout rate unavailable for this scope.' : '') +
          (turnoutBlockers.length > 0
            ? ' ' + turnoutBlockers.map(blockerText).join('. ') + '.'
            : '') +
          ' A lead is not a declaration of election.' +
          referendumNote(request.office),
      };
    },
  },
  {
    name: 'list_election_result_scopes',
    title: 'Places with election results',
    description: `Lists localities (localități), counties, diaspora or national results for one ballot day and office. A contest key selects that contest’s geographic breakdown. ${FIGURES_NOTE}`,
    strictInput: true,
    inputShape: {
      occurrenceKey: key,
      office: z.string().min(1).max(64),
      scopeType: z.enum(ELECTION_PLACE_TYPES),
      placeSearch: z.string().trim().min(1).max(100).optional(),
      contestKey: key
        .optional()
        .describe(
          'From list_election_contests. A contest can have local results even if the unkeyed list is empty.'
        ),
      ...pageInput,
    },
    async handler(args) {
      const kind = 'election_result_scopes';
      const { page, pageSize } = pageArgs(args);
      const request = {
        occurrenceKey: text(args, 'occurrenceKey'),
        office: text(args, 'office'),
        scopeType: text(args, 'scopeType') as ElectionPlaceType,
        ...(typeof args['placeSearch'] === 'string' ? { placeSearch: args['placeSearch'] } : {}),
        contestKey: optionalText(args, 'contestKey'),
      };
      const result = await listElectionResultScopes(deps, { ...request, page, pageSize });
      if (result.isErr()) return mcpToolError(kind, result.error);
      const { items, total, hasMore, occurrenceStatus, contestStatus } = result.value;
      return {
        ok: true,
        kind,
        query: { ...request, page, pageSize },
        items,
        meta: { page, pageSize, total, hasMore, occurrenceStatus, contestStatus },
        summary:
          `${String(total)} place(s) with figures, ${String(items.length)} on this page.` +
          (occurrenceStatus === 'annulled' ? ' The vote on this day was annulled.' : '') +
          (contestStatus === 'annulled' ? ' The contest was annulled.' : '') +
          (total === 0 && request.contestKey === null
            ? ' This search omitted contestKey. Individual contests from list_election_contests may have results here.'
            : '') +
          (items.some(suspectParticipation) ? SUSPECT_TURNOUT : '') +
          (items.some((row) => row.participation === null)
            ? ' A null participation rate means no percentage is given. The turnout field still lists available counts.'
            : '') +
          referendumNote(request.office),
      };
    },
  },
  {
    name: 'list_election_competitors',
    title: 'Election competitors and ballot options',
    description:
      'Lists parties (partide), minority organizations, lists, independents and referendum options for a published election, with the original ballot labels.',
    strictInput: true,
    inputShape: {
      eventKey: key,
      filter: mcpFilterSchema(electionCompetitorsFilterSpec).optional(),
      ...pageInput,
    },
    async handler(args) {
      const kind = 'election_competitors';
      const filter = args['filter'] ?? {};
      if (!Value.Check(competitorsFilterSchema, filter) || hasEmptyMcpCondition(filter))
        return mcpToolError(kind, {
          type: 'InvalidInput',
          message: 'Invalid election competitor filter.',
        });
      const eventKey = text(args, 'eventKey');
      const { page, pageSize } = pageArgs(args);
      const result = await listElectionCompetitors(deps, {
        eventKey,
        filter: filter as FilterInput,
        page,
        pageSize,
      });
      if (result.isErr()) return mcpToolError(kind, result.error);
      const { items, total, hasMore } = result.value;
      return {
        ok: true,
        kind,
        query: { eventKey, filter, page, pageSize },
        items,
        meta: { page, pageSize, total, hasMore },
        summary: `${String(total)} competitor(s) in ${eventKey}${Object.keys(filter).length > 0 ? ' match the filter' : ''}; page ${String(page)} shows ${String(items.length)}.`,
      };
    },
  },
];
