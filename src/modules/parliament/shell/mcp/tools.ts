/**
 * Parliament module — MCP tools (plan 04 §8). Each tool calls the SAME usecase the
 * GraphQL resolver does (tri-surface equivalence, §14.7); output is the kernel
 * `{ ok, kind, query?, link?, item|items?, summary? }` object. Bounded sizes;
 * NEVER emits excluded columns (§2.6). Naming `<verb>_parliament_<noun>`.
 */

import {
  invalidInput,
  mcpToolError,
  type FilterInput,
  type KernelMcpTool,
  type McpToolOutput,
} from '@/modules/shared/index.js';

import {
  groupComparisonInput,
  getParliamentLawLineageInput,
  getParliamentMemberActivityInput,
  getParliamentSpeechContextInput,
  getParliamentStenogramSessionInput,
  PARLIAMENT_MCP_KINDS,
  parliamentVoteInput,
  rankParliamentVoteCohesionInput,
  resolveParliamentFiltersInput,
  searchParliamentSpeechesInput,
  searchParliamentStenogramSessionsInput,
} from './io.js';
import { compareParliamentGroups } from '../../core/group-comparison.js';
import { SPEECH_SEARCH_SIZE } from '../../core/speech-search-query.js';
import { searchParliamentSpeeches } from '../../core/speech-search.js';
import {
  MEMBER_ACTIVITY_KINDS,
  parliamentStenogramErrorCode,
  type MemberActivityKind,
  type ParliamentResolveDim,
  type ParliamentStenogramError,
} from '../../core/types.js';
import {
  getLineageForAct,
  getMemberActivityBundle,
  getVoteDetail,
  getParliamentSpeechContext,
  getParliamentStenogramSession,
  listParliamentSpeeches,
  listParliamentStenogramSessions,
  rankVoteCohesion,
  resolveFilters,
  speechesFullTextEligible,
  type ParliamentStenogramUsecaseDeps,
} from '../../core/usecases.js';

/**
 * MCP deps INCLUDE the speech search port (`ParliamentStenogramUsecaseDeps`), so the tools call
 * exactly the same usecases as GraphQL and REST.
 */
export interface ParliamentMcpDeps extends ParliamentStenogramUsecaseDeps {
  readonly clientBaseUrl: string;
}

const strArg = (args: Record<string, unknown>, key: string): string | undefined => {
  const v = args[key];
  return typeof v === 'string' && v !== '' ? v : undefined;
};
const intArg = (args: Record<string, unknown>, key: string, dflt: number): number => {
  const v = args[key];
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.floor(n) : dflt;
};
const boolArg = (args: Record<string, unknown>, key: string): boolean => args[key] === true;
const n = (x: number): string => String(x);
const voteCount = (x: number | null): string => (x === null ? 'unreported' : String(x));
const TALLY_MISMATCH =
  'official count disagrees with the recorded individual votes for that choice. The flag does not compare group subtotals.';

const chamberSource = (value: string | null): string | null => {
  if (value === null || !URL.canParse(value)) return null;
  const url = new URL(value);
  return (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.username === '' &&
    url.password === '' &&
    url.port === '' &&
    /(^|\.)(?:senat|cdep)\.ro$/u.test(url.hostname)
    ? value
    : null;
};

/**
 * A vote as a tool gives it: counts, role and choice, without `outcome`, our own comparison of two counts. A caller
 * cannot see that from the value, and it is not the result of the vote where a law needs more than half of all members.
 */
const withoutOutcome = <T extends { readonly outcome: string | null }>({
  outcome: _outcome,
  ...vote
}: T): Omit<T, 'outcome'> => vote;

export const makeParliamentMcpTools = (deps: ParliamentMcpDeps): readonly KernelMcpTool[] => {
  const { clientBaseUrl } = deps;
  const voteLink = (vote: { chamber: string; voteKey: string }) =>
    `${clientBaseUrl}/parlament/voturi/${vote.chamber === 'senat' ? 'senat' : 'camera'}/${encodeURIComponent(vote.voteKey)}`;

  const resolveTool: KernelMcpTool = {
    name: 'resolve_parliament_filters',
    title: 'Parliament filter lookup',
    description:
      'Matches a parliamentary group (grup parlamentar) or person name, county, ministry or label to a group, person ID, constituency, recipient, control type, outcome or chamber.',
    inputShape: resolveParliamentFiltersInput,
    strictInput: true,
    async handler(args): Promise<McpToolOutput> {
      const dim = strArg(args, 'dim') as ParliamentResolveDim | undefined;
      if (dim === undefined)
        return mcpToolError(PARLIAMENT_MCP_KINDS.resolve, invalidInput('dim is required'));
      const q = strArg(args, 'q') ?? '';
      const legislature = strArg(args, 'legislature');
      if (legislature !== undefined && dim !== 'group') {
        return mcpToolError(
          PARLIAMENT_MCP_KINDS.resolve,
          invalidInput(
            'legislature applies only to group lookup. Person names are matched across terms.',
            'legislature'
          )
        );
      }
      const limit = intArg(args, 'limit', 10);
      const res = await resolveFilters(deps, dim, q, legislature, limit);
      if (res.isErr()) return mcpToolError(PARLIAMENT_MCP_KINDS.resolve, res.error);
      return {
        ok: true,
        kind: PARLIAMENT_MCP_KINDS.resolve,
        query: { dim, q, legislature, limit },
        items: res.value,
        summary:
          dim === 'person'
            ? `Person candidates shown for "${q}": ${n(res.value.length)}. Each value is a personId.`
            : `${dim} matches shown for "${q}": ${n(res.value.length)}.`,
      };
    },
  };

  const lineageTool: KernelMcpTool = {
    name: 'get_parliament_law_lineage',
    title: 'Bills and final votes behind a law',
    description:
      'Bills and votes linked to a legal act by ID. Votes include the chamber, tally, vote page and any linked bill key. The counts alone do not say whether a vote carried. The main link is the act page.',
    strictInput: true,
    inputShape: getParliamentLawLineageInput,
    async handler(args): Promise<McpToolOutput> {
      const actId = strArg(args, 'actId');
      if (actId === undefined)
        return mcpToolError(
          PARLIAMENT_MCP_KINDS.lineage,
          invalidInput('actId is required (resolve a citation via the legal tools first)')
        );
      const roles = Array.isArray(args['roles'])
        ? (args['roles'] as unknown[]).filter((x): x is string => typeof x === 'string')
        : undefined;
      const res = await getLineageForAct(deps, {
        actId,
        ...(roles !== undefined && { roles }),
        includeBallots: boolArg(args, 'includeBallots'),
      });
      if (res.isErr()) return mcpToolError(PARLIAMENT_MCP_KINDS.lineage, res.error);
      const lineage = res.value;
      if (lineage === null) {
        return {
          ok: true,
          kind: PARLIAMENT_MCP_KINDS.lineage,
          query: { actId },
          summary: `No parliamentary mapping found for act ${actId}. Its voting history is unknown.`,
        };
      }
      const votes = lineage.votes.map((vote) => ({
        ...withoutOutcome(vote),
        // Joint sittings use the Chamber route. The full vote key identifies the record.
        link: voteLink(vote),
      }));
      const parts = [`Act ${actId}.`];
      const vote = votes[0];
      if (votes.length > 1) {
        const distinct = new Set(votes.map((v) => v.voteKey)).size;
        parts.push(
          `Showing ${n(votes.length)} links to ${n(distinct)} distinct vote${distinct === 1 ? '' : 's'}.`
        );
      } else if (vote !== undefined) {
        const t = vote.tally;
        const bill = vote.billKey === null ? '' : `, bill ${vote.billKey}`;
        parts.push(
          `${vote.role} ${vote.voteKey} (${vote.chamber}${bill}, ${vote.voteDate ?? 'date unknown'}). ` +
            `${voteCount(t.pentru)} for / ${voteCount(t.impotriva)} against / ${voteCount(t.abtinere)} abstained / ${voteCount(t.nuAVotat)} did not vote.`
        );
      }
      return {
        ok: true,
        kind: PARLIAMENT_MCP_KINDS.lineage,
        query: { actId },
        link: `${clientBaseUrl}/legislation/acts/${actId}`,
        item: { ...lineage, votes },
        summary: [...parts, ...lineage.caveats].join(' '),
      };
    },
  };

  const voteTool: KernelMcpTool = {
    name: 'get_parliament_vote',
    title: 'Recorded votes by parliamentary group',
    description:
      'One parliamentary vote (vot nominal) by exact key. Reported tally, motion, group counts, conflicts and any official source. The counts alone do not establish whether the motion carried, a bill’s fate or individual attendance.',
    strictInput: true,
    inputShape: parliamentVoteInput.shape,
    async handler(args): Promise<McpToolOutput> {
      const kind = PARLIAMENT_MCP_KINDS.vote;
      const parsed = parliamentVoteInput.safeParse(args);
      if (!parsed.success)
        return mcpToolError(
          kind,
          invalidInput('Expected one exact voteKey starting with cdep: or senat:.', 'voteKey')
        );
      const query = parsed.data;
      const result = await getVoteDetail(deps, query.voteKey);
      if (result.isErr()) return mcpToolError(kind, result.error);
      if (result.value === null)
        return {
          ok: true,
          kind,
          query,
          item: null,
          summary: 'No public division was returned. Outcome and group positions are unknown.',
        };
      const { vote, groupBreakdown } = result.value;
      const resolved =
        vote.resolutionStatus === 'resolved' || vote.resolutionStatus === 'adjudicated';
      return {
        ok: true,
        kind,
        query,
        link: voteLink(vote),
        item: {
          voteKey: vote.voteKey,
          chamber: vote.chamber,
          voteDate: vote.voteDate,
          title: vote.title,
          voteSubject: vote.voteSubject,
          tally: vote.tally,
          tallyMismatch: vote.tallyMismatch,
          sourceUrl: chamberSource(vote.sourceUrl),
          resolutionStatus: vote.resolutionStatus,
          resolvedDisplayBillKey: resolved ? vote.resolvedDisplayBillKey : null,
          groupBreakdown,
        },
        summary:
          (vote.tallyMismatch ? `At least one ${TALLY_MISMATCH} ` : '') +
          (groupBreakdown.length === 0
            ? 'No group breakdown was returned. '
            : 'Group counts cover public positions with an unambiguous group attribution. ') +
          'Did not vote is not absence. The counts alone do not say whether the motion carried: some laws need more than half of all members.',
      };
    },
  };

  const activityTool: KernelMcpTool = {
    name: 'get_parliament_member_activity',
    title: 'Activity of a deputy or senator',
    description:
      'Sample of votes, questions, interpellations, speeches and initiatives for one mandateKey or a personId. Person results include the linked mandates.',
    inputShape: getParliamentMemberActivityInput,
    strictInput: true,
    async handler(args): Promise<McpToolOutput> {
      const mandateKey = strArg(args, 'mandateKey');
      const personId = strArg(args, 'personId');
      const kinds = Array.isArray(args['kinds'])
        ? (args['kinds'] as unknown[]).filter(
            (x): x is MemberActivityKind =>
              typeof x === 'string' && ['votes', 'control', 'speeches', 'initiatives'].includes(x)
          )
        : undefined;
      const limit = intArg(args, 'limit', 20);
      const res = await getMemberActivityBundle(deps, {
        ...(mandateKey !== undefined && { mandateKey }),
        ...(personId !== undefined && { personId }),
        ...(kinds !== undefined && { kinds }),
        limit,
      });
      if (res.isErr()) return mcpToolError(PARLIAMENT_MCP_KINDS.memberActivity, res.error);
      const bundle = res.value;
      if (bundle === null) {
        return {
          ok: true,
          kind: PARLIAMENT_MCP_KINDS.memberActivity,
          query: { mandateKey, personId },
          summary: 'No such member/person.',
        };
      }
      const name =
        bundle.member?.fullName ?? bundle.person?.canonicalName ?? mandateKey ?? personId ?? '';
      const linkKey = bundle.member?.mandateKey;
      const memberLink = (key: string) =>
        `${clientBaseUrl}/parlament/membri/${encodeURIComponent(key)}`;
      const selectedKinds =
        kinds !== undefined && kinds.length > 0 ? [...new Set(kinds)] : MEMBER_ACTIVITY_KINDS;
      const counts = selectedKinds.map(
        (kind) => `${n(bundle[kind].length)} ${kind === 'control' ? 'control items' : kind}`
      );
      return {
        ok: true,
        kind: PARLIAMENT_MCP_KINDS.memberActivity,
        query: { mandateKey, personId, kinds: selectedKinds, limit },
        ...(linkKey !== undefined && {
          link: memberLink(linkKey),
        }),
        meta: { sampled: true },
        item: {
          ...bundle,
          votes: bundle.votes.map(withoutOutcome),
          mandates: bundle.mandates.map((m) => ({ ...m, link: memberLink(m.mandateKey) })),
        },
        summary:
          `${name} — sample shown: ${counts.join(', ')}. Totals unknown.` +
          (bundle.mandates.length > 1 ? ' The member and top link cover one mandate only.' : ''),
      };
    },
  };

  const comparisonTool: KernelMcpTool = {
    name: 'compare_parliament_groups',
    title: 'Parliamentary groups on the same votes',
    description:
      'How often two groups voted the same way or opposite ways (voturi comune). Compares clear for/against leads in one chamber, up to 500 public votes. Counts, exclusions and linked examples.',
    strictInput: true,
    inputShape: groupComparisonInput.shape,
    async handler(args) {
      const kind = PARLIAMENT_MCP_KINDS.comparison;
      const parsed = groupComparisonInput.safeParse(args);
      if (!parsed.success)
        return mcpToolError(
          kind,
          invalidInput('Expected two group labels, chamber and inclusive dates.')
        );
      const res = await compareParliamentGroups(deps.repo, parsed.data);
      if (res.isErr()) return mcpToolError(kind, res.error);
      const { examples, groups, chamber, from, to, ...item } = res.value;
      return {
        ok: true,
        kind,
        query: { groups, chamber, from, to },
        item,
        ...(item.comparable === 0 &&
          item.firstExcluded !== null && {
            link: voteLink({ chamber, voteKey: item.firstExcluded.voteKey }),
          }),
        items: examples.map((v) => ({ ...v, link: voteLink({ chamber, voteKey: v.voteKey }) })),
        meta: {
          ...(item.excluded.tallyMismatch > 0 && {
            tallyMismatch: `In each vote excluded for a tally mismatch, at least one ${TALLY_MISMATCH}`,
          }),
          method:
            'Each public roll call counts once. For or against must lead all four recorded choices outright for both groups. Abstention and non-vote leads have no direction.',
          coverage:
            'Public positions attributed to these exact labels at the vote. The lead in each group must exceed the count of unattributed public positions. A failure in one group excludes the vote. Coverage may be incomplete. Non-votes do not establish absence.',
          examples:
            'Earliest two per comparable outcome. If none qualify, the main link identifies the first exclusion. Links support individual votes, not the derived rate.',
        },
        summary:
          item.comparable === 0
            ? 'No comparable votes. Direction agreement is unavailable.'
            : 'Same direction among comparable votes only. This does not establish an alliance or continuous membership.',
      };
    },
  };

  const cohesionTool: KernelMcpTool = {
    name: 'rank_parliament_vote_cohesion',
    title: 'Parliamentary voting cohesion',
    description:
      'Groups ranked by pooled Rice index (coeziune), with separate vote shares. One bill key or a chamber and inclusive date range, up to 500 votes.',
    strictInput: true,
    inputShape: rankParliamentVoteCohesionInput,
    async handler(args): Promise<McpToolOutput> {
      const billKey = strArg(args, 'billKey');
      const chamber = strArg(args, 'chamber');
      const from = strArg(args, 'from');
      const to = strArg(args, 'to');
      const group = strArg(args, 'group');
      const res = await rankVoteCohesion(deps, {
        ...(billKey !== undefined && { billKey }),
        ...(chamber !== undefined && { chamber }),
        ...(from !== undefined && { from }),
        ...(to !== undefined && { to }),
        ...(group !== undefined && { group }),
      });
      if (res.isErr()) return mcpToolError(PARLIAMENT_MCP_KINDS.cohesion, res.error);
      const items = [...res.value].sort((a, b) => {
        if (a.cohesionIndex === b.cohesionIndex)
          return a.groupName.localeCompare(b.groupName, 'ro');
        return (a.cohesionIndex ?? -1) > (b.cohesionIndex ?? -1) ? -1 : 1;
      });
      const top = items[0]?.cohesionIndex;
      const link =
        items.length > 0 && billKey !== undefined && /^\d+$/u.test(billKey)
          ? `${clientBaseUrl}/parlament/proiecte/${billKey}/voturi`
          : undefined;
      const summary = [];
      if (
        group === undefined &&
        top !== undefined &&
        top !== null &&
        items[1]?.cohesionIndex === top
      ) {
        summary.push(`Groups tied at the highest reported index of ${top.toFixed(3)}.`);
      }
      summary.push('Pooled Rice = |for − against| / (for + against).');
      if (items.some((r) => r.cohesionIndex === null)) {
        summary.push(
          'Without for or against positions the index is null. A null score is neither higher nor lower than a numeric score, even zero.'
        );
      }
      if (items.some((r) => r.voteCount > 1)) {
        summary.push('The pooled score cannot show how the group split on each vote.');
      }
      summary.push(
        'voteCount counts distinct votes, not people. Shares include all recorded positions. absentPct means did not vote.'
      );
      if (billKey !== undefined) summary.push('Only direct bill-key matches are counted.');
      if (link !== undefined) summary.push('Link shows related votes.');
      return {
        ok: true,
        kind: PARLIAMENT_MCP_KINDS.cohesion,
        query: { billKey, chamber, from, to, ...(group !== undefined && { group }) },
        items,
        ...(link !== undefined && { link }),
        ...(items.some((row) => row.absentPct > 0) && {
          meta: {
            absentPct: 'Recorded nu_a_votat (did not vote). Physical attendance is unknown.',
          },
        }),
        summary: items.length === 0 ? 'No matching group data.' : summary.join(' '),
      };
    },
  };

  const speechesTool: KernelMcpTool = {
    name: 'search_parliament_speeches',
    title: 'Speeches in Parliament',
    description:
      'Individual parliamentary speeches (stenograme) by topic, chamber, mandate or date. best_match ranks transcript excerpts by relevance. recent lists speeches newest first. A speechKey identifies the turn in the debate.',
    strictInput: true,
    inputShape: searchParliamentSpeechesInput,
    async handler(args): Promise<McpToolOutput> {
      const q = strArg(args, 'q');
      const mandateKey = strArg(args, 'mandateKey');
      const chamber = strArg(args, 'chamber');
      const from = strArg(args, 'from');
      const to = strArg(args, 'to');
      const after = strArg(args, 'after');
      const limit = Math.min(Math.max(intArg(args, 'limit', 20), 1), 100);
      // Build the SAME FilterInput shape the GraphQL root takes; guard errors
      // (unbounded, bad dates, q too long, bad cursor) surface in-band as {ok:false, error}.
      const filter = {
        ...(mandateKey !== undefined && { mandateKey: { eq: mandateKey } }),
        ...(chamber !== undefined && { chamber: { eq: chamber } }),
        ...((from !== undefined || to !== undefined) && {
          spokenAt: {
            ...(from !== undefined && { gte: from }),
            ...(to !== undefined && { lte: to }),
          },
        }),
      };
      if (args['sort'] === 'best_match') {
        const { spokenAt, ...rest } = filter;
        const ranked = await searchParliamentSpeeches(deps, {
          q,
          filter: { ...rest, ...(spokenAt !== undefined && { sessionDate: spokenAt }) },
          page: { first: limit, ...(after !== undefined && { after }) },
        });
        if (ranked.isErr()) return stenogramErrorOut(PARLIAMENT_MCP_KINDS.speeches, ranked.error);
        const { edges, pageInfo, asOf, stale } = ranked.value;
        return {
          ok: true,
          kind: PARLIAMENT_MCP_KINDS.speeches,
          link: `${clientBaseUrl}/parlament/stenograme`,
          items: edges.map(({ node: { segment, session, excerpt } }) => ({
            speechKey: segment.speechKey,
            segmentKey: segment.segmentKey,
            sessionKey: session.sessionKey,
            position: segment.position,
            speakerName: segment.speakerName,
            mandateKey: segment.mandateKey,
            chamber: session.chamber,
            sessionDate: session.sessionDate,
            sourceUrl: segment.sourceUrl,
            sourceUrlKind: segment.sourceUrlKind,
            textChars: segment.textChars,
            excerpt,
          })),
          meta: {
            asOf,
            stale,
            sort: 'best_match',
            hasNextPage: pageInfo.hasNextPage,
            nextCursor: pageInfo.endCursor,
          },
          summary: `Showing ${n(edges.length)} ranked hit${edges.length === 1 ? '' : 's'} (up to ${n(SPEECH_SEARCH_SIZE)}). Any query word can match. Even the last page cannot establish how many speeches discussed the topic. Index as of ${asOf}${stale === true ? ' (stale)' : ''}.`,
        };
      }
      const res = await listParliamentSpeeches(deps, {
        filter,
        page: { first: limit, ...(after !== undefined && { after }) },
        q,
      });
      if (res.isErr()) return mcpToolError(PARLIAMENT_MCP_KINDS.speeches, res.error);
      const page = res.value;
      const count = page.totalEstimated ? '≥10000' : n(page.total);
      const depthWords =
        page.searchDepth === null
          ? ''
          : page.searchDepth === 'FULL_TEXT'
            ? '; substring in titles, summaries or available public transcripts'
            : speechesFullTextEligible(filter)
              ? '; titles and summaries only. Transcripts were not searched (unavailable for this request)'
              : '; titles and summaries only. Transcripts were not searched (requires a mandateKey or a window of up to 92 days inclusive)';
      const population =
        page.population === 'CANONICAL_PREFERRED'
          ? 'Canonical turns and legacy records without a public redirect to a public sitting. Counts can still include overlapping records.'
          : 'Legacy records can split a single speaking turn.';
      return {
        ok: true,
        kind: PARLIAMENT_MCP_KINDS.speeches,
        query: { q, mandateKey, chamber, from, to, limit },
        link: `${clientBaseUrl}/parlament/stenograme`,
        items: page.items,
        meta: {
          total: page.total,
          totalEstimated: page.totalEstimated,
          searchDepth: page.searchDepth,
          population: page.population,
          hasNextPage: page.next !== null,
          // Replay via the `after` input (same query args) to fetch older matches.
          nextCursor: page.next,
        },
        summary: `${count} speech record(s); showing ${n(page.items.length)}${depthWords}. ${population}`,
      };
    },
  };

  // ── canonical stenogram: one SEARCH tool + two READ tools ────────────────────
  // All three go through the SAME usecases the GraphQL roots and the REST transcript
  // route use, so boundedness, privacy and availability cannot differ per surface.
  // Availability/refusal errors surface IN-BAND as {ok:false, error:<code>} with the
  // SAME code vocabulary REST and GraphQL use (`parliamentStenogramErrorCode`).
  const stenogramErrorOut = (kind: string, error: ParliamentStenogramError): McpToolOutput => ({
    ok: false,
    kind,
    error:
      error.type === 'SearchUnavailable' && kind === PARLIAMENT_MCP_KINDS.speeches
        ? 'Ranked search unavailable. Recent speech search accepts a mandateKey or a date range of up to 366 days inclusive.'
        : error.message,
    // `errorCode` is the kernel's transport-neutral field, aligned with GraphQL's
    // extensions.code — so an agent branches on the SAME vocabulary REST and GraphQL
    // use. `errorType` only exists for the kernel variants (the two module-owned ones
    // are outside `ApiError['type']`), and is set only when it applies.
    errorCode: parliamentStenogramErrorCode(error),
    ...(error.type !== 'TranscriptUnavailable' &&
      error.type !== 'SearchUnavailable' && { errorType: error.type }),
    // A refusal must still be ACTIONABLE. For a sitting we hold but cannot read, the
    // session ref travels with the failure so an agent can cite the official
    // transcript URL (with its precision) instead of reporting a dead end — the same
    // payload REST and GraphQL attach.
    ...(error.type === 'TranscriptUnavailable' && {
      meta: {
        reason: error.reason,
        sessionKey: error.sessionKey,
        session: error.session,
      },
    }),
    ...(error.type === 'SearchUnavailable' && { meta: { docType: error.docType } }),
  });

  const versionDescription =
    ' canonicalDigest and captureDigest track stored versions. They can change without text changes. A missing capture has no token.';

  const stenogramSessionsTool: KernelMcpTool = {
    name: 'search_parliament_stenogram_sessions',
    title: 'Parliamentary sittings and transcripts',
    description:
      'Index of parliamentary sittings (ședințe și stenograme) by chamber, dates, year, availability or speaker mandate. Includes session keys, official links and counts with source precision. No date bound required. Free-text q ranks sittings by their best speech. Any matching word counts. Total covers up to 100 sittings. Incomplete searches return SEARCH_UNAVAILABLE.' +
      versionDescription,
    strictInput: true,
    inputShape: searchParliamentStenogramSessionsInput,
    async handler(args): Promise<McpToolOutput> {
      const q = strArg(args, 'q');
      const chamber = strArg(args, 'chamber');
      const from = strArg(args, 'from');
      const to = strArg(args, 'to');
      const availability = strArg(args, 'availability');
      const mandateKey = strArg(args, 'mandateKey');
      const after = strArg(args, 'after');
      const includeAlternateCaptures = args['includeAlternateCaptures'] === true;
      const yearRaw = args['year'];
      const year = typeof yearRaw === 'number' && Number.isInteger(yearRaw) ? yearRaw : undefined;
      const limit = Math.min(Math.max(intArg(args, 'limit', 20), 1), 100);
      // The SAME FilterInput shape the GraphQL root builds — one filter vocabulary.
      const filter: FilterInput = {
        ...(chamber !== undefined && { chamber: { eq: chamber } }),
        ...(availability !== undefined && { availability: { eq: availability } }),
        ...(mandateKey !== undefined && { mandateKey: { eq: mandateKey } }),
        ...(year !== undefined && { year: { eq: year } }),
        ...(includeAlternateCaptures && { includeAlternateCaptures: { eq: true } }),
        ...((from !== undefined || to !== undefined) && {
          sessionDate: {
            ...(from !== undefined && { gte: from }),
            ...(to !== undefined && { lte: to }),
          },
        }),
      };
      const res = await listParliamentStenogramSessions(deps, {
        filter,
        page: { first: limit, ...(after !== undefined && { after }) },
        q,
      });
      if (res.isErr()) return stenogramErrorOut(PARLIAMENT_MCP_KINDS.stenogramSessions, res.error);
      const page = res.value;
      const ranked = page.asOf !== null;
      const count = page.totalEstimated ? `≥${n(page.total)}` : n(page.total);
      return {
        ok: true,
        kind: PARLIAMENT_MCP_KINDS.stenogramSessions,
        query: {
          ...(!ranked && { q }),
          chamber,
          from,
          to,
          year,
          availability,
          mandateKey,
          includeAlternateCaptures,
          limit,
        },
        link: `${clientBaseUrl}/parlament/stenograme`,
        items: ranked
          ? page.edges.map(({ node, bestSpeech }) => ({ ...node, bestSpeech }))
          : page.items,
        meta: {
          total: page.total,
          totalEstimated: page.totalEstimated,
          hasNextPage: page.next !== null,
          nextCursor: page.next,
          searchScope: ranked ? 'full_history_canonical_blocks' : null,
          ...(ranked && { sort: 'best_match', asOf: page.asOf, stale: page.stale }),
        },
        summary: ranked
          ? `${n(page.items.length)} sitting(s), best match first; index as of ${page.asOf}.`
          : `${count} sitting(s); showing ${n(page.items.length)}.`,
      };
    },
  };

  const stenogramTranscriptTool: KernelMcpTool = {
    name: 'get_parliament_stenogram_session',
    title: 'Parliamentary sitting transcript',
    description:
      'Paged reading blocks (intervenții și context) for one sitting in printed order, including speeches, headings, votes, agenda references and source precision. Speakers appear as printed. mandateKey comes from a printed member ID verified against the roster. It stays null for guests and ministers. TRANSCRIPT_UNAVAILABLE distinguishes a source-only sitting from a missing one.' +
      versionDescription,
    inputShape: getParliamentStenogramSessionInput,
    async handler(args): Promise<McpToolOutput> {
      const sessionKey = strArg(args, 'sessionKey');
      if (sessionKey === undefined) {
        return mcpToolError(
          PARLIAMENT_MCP_KINDS.stenogramTranscript,
          invalidInput('sessionKey is required')
        );
      }
      const offset = Math.max(intArg(args, 'offset', 0), 0);
      // A tighter default than REST/GraphQL: an MCP result is read by a model, so the
      // block budget per call is deliberately small.
      const limit = Math.min(Math.max(intArg(args, 'limit', 100), 1), 500);
      const res = await getParliamentStenogramSession(deps, sessionKey, { offset, limit });
      if (res.isErr()) {
        return stenogramErrorOut(PARLIAMENT_MCP_KINDS.stenogramTranscript, res.error);
      }
      const { session, segments, totalSegments, navigation } = res.value;
      const shown = offset + segments.length;
      return {
        ok: true,
        kind: PARLIAMENT_MCP_KINDS.stenogramTranscript,
        query: { sessionKey, offset, limit },
        link: session.sourceUrl,
        item: { session, segments, navigation },
        meta: {
          totalSegments,
          offset,
          returned: segments.length,
          hasMore: shown < totalSegments,
          availability: session.availability,
          sourceUrlKind: session.sourceUrlKind,
          canonicalDigest: session.canonicalDigest,
          // Chamber-scoped neighbours, so an agent can walk a chamber's sittings
          // without re-deriving the ordering.
          previousSessionKey: navigation.previous?.sessionKey ?? null,
          nextSessionKey: navigation.next?.sessionKey ?? null,
        },
        summary:
          `${session.title ?? sessionKey} (${session.chamber}, ${session.sessionDate ?? 'undated'}): ` +
          `blocks ${n(offset)}–${n(shown)} of ${n(totalSegments)}, ${n(session.speechCount)} speeches by ${n(session.speakerCount)} speaker(s).`,
      };
    },
  };

  const speechContextTool: KernelMcpTool = {
    name: 'get_parliament_speech_context',
    title: 'Speech and neighboring contributions',
    description:
      'One speech (luare de cuvânt), its sitting and the previous and next speeches. Accepts canon:, cdep: or senat: keys. A session_only redirect confirms the sitting alone. An unmapped key returns no item.' +
      versionDescription,
    inputShape: getParliamentSpeechContextInput,
    async handler(args): Promise<McpToolOutput> {
      const speechKey = strArg(args, 'speechKey');
      if (speechKey === undefined) {
        return mcpToolError(
          PARLIAMENT_MCP_KINDS.speechContext,
          invalidInput('speechKey is required')
        );
      }
      const res = await getParliamentSpeechContext(deps, speechKey);
      if (res.isErr()) return stenogramErrorOut(PARLIAMENT_MCP_KINDS.speechContext, res.error);
      const context = res.value;
      if (context === null) {
        return {
          ok: true,
          kind: PARLIAMENT_MCP_KINDS.speechContext,
          query: { speechKey },
          summary: `No canonical stenogram context for speech ${speechKey} (unknown key, or not mapped to a canonical reading yet).`,
        };
      }
      const redirected = context.redirect !== null;
      return {
        ok: true,
        kind: PARLIAMENT_MCP_KINDS.speechContext,
        query: { speechKey },
        link: context.segment?.sourceUrl ?? context.session.sourceUrl,
        item: context,
        meta: {
          redirected,
          mappingKind: context.redirect?.mappingKind ?? null,
          position: context.segment?.position ?? null,
          sessionKey: context.session.sessionKey,
          sittingKey: context.session.sittingKey,
          speechCount: context.session.speechCount,
        },
        summary:
          (redirected ? `Legacy key ${speechKey} redirected to ` : '') +
          (context.segment !== null
            ? `block ${n(context.segment.position)} of ${context.session.sessionKey}` +
              ` (${context.segment.speakerName ?? 'unattributed'}), ` +
              (context.previousContribution === null ? 'first' : 'with a previous') +
              ` contribution and ${context.nextContribution === null ? 'no next' : 'a next'} one.`
            : `sitting ${context.session.sessionKey} only — no single reading block could be proven for this legacy row.`),
      };
    },
  };

  return [
    resolveTool,
    lineageTool,
    voteTool,
    activityTool,
    cohesionTool,
    comparisonTool,
    speechesTool,
    stenogramSessionsTool,
    stenogramTranscriptTool,
    speechContextTool,
  ];
};
