import { Value } from '@sinclair/typebox/value';
import { z } from 'zod';

import {
  mcpToolError,
  mcpFilterSchema,
  toTypeBox,
  type FilterInput,
  type KernelMcpTool,
} from '@/modules/shared/index.js';

import { electionCompetitorsFilterSpec, electionContestsFilterSpec } from '../../core/filters.js';
import { ELECTION_PLACE_TYPES, type ElectionPlaceType } from '../../core/types.js';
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
  'Zero is printed explicitly. Missing figures have no row. VERIFIED matches a separate publication, UNCHECKED lacks one and SUSPECT flags a defect. A lead does not establish a win. Votes differ from mandates. Mandate phases are nonadditive.';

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
      'Lists Romanian elections (alegeri) with audited figures, ballot dates, rounds, offices and contest counts. Includes event and occurrence keys.',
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
      if (!Value.Check(contestsFilterSchema, filter))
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
    description: `Results (rezultate electorale) with votes, valid-vote shares, mandates, turnout and coverage for one office, ballot day and place. A contest key selects a contest breakdown. Missing office totals do not rule out contest results. ${FIGURES_NOTE}`,
    strictInput: true,
    inputShape: {
      occurrenceKey: key,
      office: z.string().min(1).max(64),
      scopeKey: key,
      contestKey: key.optional(),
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
      return {
        ok: true,
        kind,
        query: request,
        item: result.value,
        summary:
          result.value === null
            ? request.contestKey === null
              ? `No office aggregate for ${request.office} at ${request.scopeKey}. Check list_election_contests for a contestKey and repeat the lookup for that contest.`
              : `No figures for contest ${request.contestKey} at ${request.scopeKey}.`
            : `${request.office} at ${request.scopeKey}: ${String(result.value.tallies.length)} tally row(s), ${String(result.value.turnout.length)} turnout figure(s).`,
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
      contestKey: key.optional(),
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
      const { items, total, hasMore } = result.value;
      return {
        ok: true,
        kind,
        query: { ...request, page, pageSize },
        items,
        meta: { page, pageSize, total, hasMore },
        summary: `${String(total)} place(s) with figures; page ${String(page)} shows ${String(items.length)}.`,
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
      if (!Value.Check(competitorsFilterSchema, filter))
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
        summary: `${String(total)} competitor(s) in ${eventKey}; page ${String(page)} shows ${String(items.length)}.`,
      };
    },
  },
];
