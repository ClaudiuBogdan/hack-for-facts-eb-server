/**
 * Legal module — MCP tools (plan §8). Each tool → the SAME usecase the GraphQL
 * resolver calls; output is the kernel `{ ok, kind, query?, link?, item|items?,
 * summary? }` object. Two families: discovery (`resolve_legal_filters`) + query
 * (`get_legal_act`, `search_legal_acts`, `get_legal_act_links`,
 * `get_legal_act_timeline`, `get_legal_node`, `count_legal_acts`,
 * `get_legal_recent_changes`). Naming is `<verb>_legal_<noun>`.
 *
 * `search_legal_acts` returns citations + grounded snippet + node locator (act +
 * node label + char range + portal deep link) so agent answers are verifiable —
 * WITHOUT claiming to serve full node text (§3.4). It never computes totals beyond
 * graph edge counts it can ground.
 */

import {
  invalidInput,
  mcpToolError,
  type FilterInput,
  type KernelMcpTool,
  type McpToolOutput,
} from '@/modules/shared/index.js';

import {
  countLegalActsInput,
  getLegalActInput,
  getLegalActLinksInput,
  getLegalActTimelineInput,
  getLegalNodeInput,
  getLegalRecentChangesInput,
  resolveLegalFiltersInput,
  searchLegalActsInput,
  LEGAL_MCP_KINDS,
} from './io.js';
import {
  LEGAL_ORIGINAL_TEXT_CAVEAT,
  amendmentCountPhrase,
  versionProvenanceNote,
} from '../../core/provenance.js';
import {
  countLegalActs,
  getAct,
  resolveCitedAct,
  getActLinksIn,
  getActLinksOut,
  getActTimeline,
  getOutlineEntry,
  getRecentChanges,
  resolveLegalFilters,
  searchLegal,
  type LegalSearchDeps,
  type ResolveLegalFiltersDeps,
} from '../../core/usecases.js';
import { exposeBridged, SEVERAL_ACTS_NOTE } from '../../core/v2/bridge.js';
import { noticesShown } from '../../core/v2/notices.js';
import { V2_CONSOLIDATION_CAVEAT } from '../../core/v2/search.js';

import type { LegalActsRepo, LegalGraphRepo, LegalOutlineRepo } from '../../core/ports.js';
import type { LegalActRef } from '../../core/repo-base.js';
import type {
  LegalAct,
  LegalActCard,
  LegalCountDimension,
  LegalEventSource,
  LegalRelation,
  LegalResolveDim,
  LegalVersionProvenance,
} from '../../core/types.js';
import type { V2DefaultForm } from '../../core/v2/forms.js';

/** The client search page's `q` bound (`legalFinderSearchSchema`). */
const CLIENT_SEARCH_Q_MAX = 400;

/** Why the previous corpus says nothing of an act (`bridged` is false). */
const unknownWhy = (act: LegalAct): string =>
  act.withheldReason === undefined
    ? 'the act is not in the previous corpus'
    : SEVERAL_ACTS_NOTE.replace(/\.$/u, '');

/** An assistant cannot see what the default leaves out, so it is told. */
const REPEALED_LEFT_OUT =
  'O căutare după cuvinte nu include actele abrogate sau ieșite din vigoare; ca să le incluzi, folosește includeHistorical: true.';

export interface LegalMcpDeps {
  readonly acts: LegalActsRepo;
  readonly graph: LegalGraphRepo;
  readonly outline: LegalOutlineRepo;
  readonly searchDeps: LegalSearchDeps;
  readonly resolveDeps: ResolveLegalFiltersDeps;
  readonly clientBaseUrl: string;
  /** legal_v2 source: the v2 caveat, and bridged facts null for an unbridged act. */
  readonly v2?: boolean;
}

const str = (args: Record<string, unknown>, key: string): string | undefined => {
  const v = args[key];
  return typeof v === 'string' && v !== '' ? v : undefined;
};
const intArg = (args: Record<string, unknown>, key: string, dflt: number): number => {
  const v = args[key];
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.floor(n) : dflt;
};
const boolArg = (args: Record<string, unknown>, key: string): boolean => args[key] === true;
const filterArg = (args: Record<string, unknown>): FilterInput => {
  const v = args['filter'];
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as FilterInput) : {};
};
const n = (x: number): string => String(x);

/** Build the act ref from `actId` or `citation` args. */
const refOf = (args: Record<string, unknown>): LegalActRef | null => {
  const actId = str(args, 'actId');
  const citation = str(args, 'citation');
  if (actId !== undefined) return { actId };
  if (citation !== undefined) return { citation };
  return null;
};

export const makeLegalMcpTools = (deps: LegalMcpDeps): readonly KernelMcpTool[] => {
  const { acts, graph, outline, searchDeps, resolveDeps, clientBaseUrl } = deps;
  // Client routes (I-23: `/legal/...` is not one). `doc`/`nod` are JSON-quoted
  // the way the client router writes them, so a numeric-looking value stays a
  // string.
  const actLink = (actId: string): string => `${clientBaseUrl}/legislation/acts/${actId}`;
  const quoted = (value: string): string => encodeURIComponent(JSON.stringify(value));
  // The client search drops a `q` longer than 400 characters; link the bare page.
  const searchLink = (q: string): string =>
    q.length > CLIENT_SEARCH_Q_MAX
      ? `${clientBaseUrl}/legislation/search`
      : `${clientBaseUrl}/legislation/search?q=${quoted(q)}`;
  // The legacy caveat says the text is the published form; on legal_v2 the
  // served form can be a consolidation, which carries its own caveat.
  const textCaveat = deps.v2 === true ? V2_CONSOLIDATION_CAVEAT : LEGAL_ORIGINAL_TEXT_CAVEAT;
  const noteFor = (prov: LegalVersionProvenance | null): string | null =>
    prov === null ? null : versionProvenanceNote(prov);

  /**
   * The provenance envelope every single-item tool returns, so an agent reads
   * the caveats programmatically instead of parsing them out of `summary`
   * (the same contract `search_legal_acts` gives for a result set).
   */
  const provenanceMeta = (
    prov: LegalVersionProvenance | null,
    note: string | null
  ): Record<string, unknown> => ({
    textProvenance: note,
    versionProvenance: prov,
    caveats: note === null ? [textCaveat] : [note, textCaveat],
  });

  const resolveFilters: KernelMcpTool = {
    name: 'resolve_legal_filters',
    description:
      'Resolve a free-text legal query to a filter value: citation → actId, issuer/domain/category/act_type/status name → value.',
    inputShape: resolveLegalFiltersInput,
    async handler(args): Promise<McpToolOutput> {
      const dim = str(args, 'dim') as LegalResolveDim | undefined;
      if (dim === undefined)
        return mcpToolError(LEGAL_MCP_KINDS.resolve, invalidInput('dim is required'));
      const q = str(args, 'q') ?? '';
      const res = await resolveLegalFilters(resolveDeps, dim, q, intArg(args, 'limit', 10));
      if (res.isErr()) return mcpToolError(LEGAL_MCP_KINDS.resolve, res.error);
      return {
        ok: true,
        kind: LEGAL_MCP_KINDS.resolve,
        query: { dim, q },
        items: res.value,
        summary: `Found ${n(res.value.length)} match(es) for «${q}» as ${dim}.`,
      };
    },
  };

  const getLegalAct: KernelMcpTool = {
    name: 'get_legal_act',
    description:
      'Get a legal act by numeric actId or by a citation exactly one act holds (a bare "legea 227/2015", a name like "codul de procedură penală"; several holders, as for "codul fiscal" (the 2015 and the 2003 codes), or extra words → an error listing candidate actIds): identity, status + evidence, canonical document, AI summary, aliases, and the "N referințe de modificare/completare" honesty badge (incoming reference edges, not distinct amending acts).',
    inputShape: getLegalActInput,
    async handler(args): Promise<McpToolOutput> {
      const ref = refOf(args);
      if (ref === null)
        return mcpToolError(LEGAL_MCP_KINDS.actCard, invalidInput('actId or citation is required'));
      const res = await getAct(acts, ref);
      if (res.isErr()) return mcpToolError(LEGAL_MCP_KINDS.actCard, res.error);
      const card = res.value;
      if (card === null)
        return { ok: true, kind: LEGAL_MCP_KINDS.actCard, query: ref, summary: 'No matching act.' };
      const provRes = await acts.versionProvenanceForActs([card.actId]);
      if (provRes.isErr()) return mcpToolError(LEGAL_MCP_KINDS.actCard, provRes.error);
      const provenance = provRes.value.get(card.actId) ?? null;
      const note = noteFor(provenance);
      // the notices shown beside the card's own newerNotAvailable count (core/v2/notices.ts)
      const shownCard: LegalActCard = {
        ...card,
        notices: noticesShown(card.notices, card.newerNotAvailable),
      };
      return {
        ok: true,
        kind: LEGAL_MCP_KINDS.actCard,
        query: ref,
        link: actLink(card.actId),
        item: exposeBridged(shownCard),
        meta: provenanceMeta(provenance, note),
        summary:
          `${card.displayCitation} — ${
            card.statusStated !== false
              ? `status: ${card.status}`
              : card.bridged === false
                ? `status unknown (${unknownWhy(card)})`
                : 'status unknown (not evaluated)'
          }; ${amendmentCountPhrase(card.bridged === false ? null : card.amendedAfterPublication)}.` +
          (note === null ? '' : ` ${note}`),
      };
    },
  };

  const searchLegalActs: KernelMcpTool = {
    name: 'search_legal_acts',
    description:
      'Legal retrieval: identifier router (citation → act, also a repealed one, with its status), then pgvector semantic search over acts + provisions when the legal semantic gate is on, else a bounded lexical fallback. Returns acts + section hits (citation + article label + grounded snippet + reader deep link). Honours status/domain/category/type/year filters; serves canonical text only.',
    inputShape: searchLegalActsInput,
    async handler(args): Promise<McpToolOutput> {
      const q = str(args, 'q');
      if (q === undefined)
        return mcpToolError(LEGAL_MCP_KINDS.search, invalidInput('q is required'));
      if (args['includeSuspicious'] === true)
        return mcpToolError(
          LEGAL_MCP_KINDS.search,
          invalidInput('Suspicious or stub extractions cannot be included in legal search.')
        );
      const channel = (str(args, 'channel') as 'auto' | 'sections' | 'docs' | undefined) ?? 'auto';
      const filter = filterArg(args);
      const res = await searchLegal(searchDeps, {
        q,
        filter,
        channel,
        includeHistorical: boolArg(args, 'includeHistorical'),
        limit: intArg(args, 'limit', 20),
      });
      if (res.isErr()) return mcpToolError(LEGAL_MCP_KINDS.search, res.error);
      const { acts: actHits, sections } = res.value;
      const caveats = boolArg(args, 'includeHistorical')
        ? res.value.caveats
        : [...res.value.caveats, REPEALED_LEFT_OUT];
      // What answered and how complete it is (I-23: these were dropped here).
      const completeness = {
        engine: res.value.engine,
        actsTotal: res.value.actsTotal,
        sectionsTotal: res.value.sectionsTotal,
        totalsExhaustive: res.value.totalsExhaustive,
        degraded: res.value.degraded,
        asOf: res.value.asOf,
        unhydratedHits: res.value.unhydratedHits,
      };
      // Stamp each hit with its own version note: an agent quoting one act must
      // not have to infer provenance from a set-level caveat.
      const unstated = new Set(
        actHits.filter((h) => h.act.statusStated === false).map((h) => h.act.actId)
      );
      const stampedActs = actHits.map((h) => ({
        ...h,
        act: exposeBridged(h.act),
        textProvenance: noteFor(h.provenance),
      }));
      const stampedSections = sections.map((s) => ({
        ...s,
        ...(unstated.has(s.actId) && { status: null }),
        textProvenance: noteFor(s.provenance),
      }));
      return {
        ok: true,
        kind: LEGAL_MCP_KINDS.search,
        query: { q, channel, filter, includeHistorical: boolArg(args, 'includeHistorical') },
        link: searchLink(q),
        items: stampedActs,
        item: { acts: stampedActs, sections: stampedSections, caveats, ...completeness },
        meta: { caveats, ...completeness },
        summary:
          `${n(actHits.length)} acte / ${n(sections.length)} secțiuni pentru „${q}".` +
          (caveats.length > 0 ? ` ${caveats.join(' ')}` : ''),
      };
    },
  };

  const getLegalActLinks: KernelMcpTool = {
    name: 'get_legal_act_links',
    description:
      'The citation/amendment graph for an act: direction=in (who cites/amends/abrogates it) or out (what it cites). Optionally filter by relation. Always bounded (hub guard).',
    inputShape: getLegalActLinksInput,
    async handler(args): Promise<McpToolOutput> {
      const ref = refOf(args);
      if (ref === null)
        return mcpToolError(LEGAL_MCP_KINDS.links, invalidInput('actId or citation is required'));
      const actRes = await resolveCitedAct(acts, ref);
      if (actRes.isErr()) return mcpToolError(LEGAL_MCP_KINDS.links, actRes.error);
      const act = actRes.value;
      if (act === null)
        return { ok: true, kind: LEGAL_MCP_KINDS.links, query: ref, summary: 'No matching act.' };
      const direction = str(args, 'direction') ?? 'in';
      const relRaw = Array.isArray(args['relation']) ? (args['relation'] as string[]) : undefined;
      const relations = relRaw?.map((r) => r as LegalRelation);
      const after = str(args, 'after');
      const page = { first: intArg(args, 'limit', 50), ...(after !== undefined && { after }) };
      if (act.bridged === false) {
        // Links are bridged facts: unknown, not "0 references", for an act the
        // previous corpus lacks (the timeline tool's rule).
        return {
          ok: true,
          kind: LEGAL_MCP_KINDS.links,
          query: { ...ref, direction },
          link: actLink(act.actId),
          items: [],
          meta: { next: null, known: false },
          summary: `${act.displayCitation}: references unknown (${unknownWhy(act)}).`,
        };
      }
      if (direction === 'out') {
        const out = await getActLinksOut(graph, act.actId, relations, page);
        if (out.isErr()) return mcpToolError(LEGAL_MCP_KINDS.links, out.error);
        return {
          ok: true,
          kind: LEGAL_MCP_KINDS.links,
          query: { ...ref, direction },
          link:
            out.value.items.length > 0
              ? `${actLink(act.actId)}#act-references-out-heading`
              : actLink(act.actId),
          items: out.value.items,
          meta: { next: out.value.next },
          summary:
            `${n(out.value.items.length)} outgoing reference(s) for ${act.displayCitation}.` +
            (out.value.next === null ? '' : ' More available via meta.next.'),
        };
      }
      const incoming = await getActLinksIn(graph, act.actId, relations, page);
      if (incoming.isErr()) return mcpToolError(LEGAL_MCP_KINDS.links, incoming.error);
      let items: readonly unknown[] = incoming.value.items;
      if (deps.v2 === true) {
        // legal_v2: the citing act as legal_v2 serves it (identity + gated
        // bridge), never the old corpus's row with its raw status evidence.
        const ids = incoming.value.items.flatMap((i) => {
          const id = i.sourceActId ?? i.sourceAct?.actId ?? null;
          return id === null ? [] : [id];
        });
        const found = await acts.findActsByIds(ids);
        if (found.isErr()) return mcpToolError(LEGAL_MCP_KINDS.links, found.error);
        // One batched default-form read for every citing act (no per-row query).
        const defaultsRes =
          acts.defaultFormsForActs === undefined ? null : await acts.defaultFormsForActs(ids);
        if (defaultsRes?.isErr() === true) {
          return mcpToolError(LEGAL_MCP_KINDS.links, defaultsRes.error);
        }
        const defaults: ReadonlyMap<string, V2DefaultForm> =
          defaultsRes?.isOk() === true ? defaultsRes.value : new Map<string, V2DefaultForm>();
        const byId = new Map(found.value.map((a) => [a.actId, a]));
        items = incoming.value.items.map((i) => {
          const citing = byId.get(i.sourceActId ?? i.sourceAct?.actId ?? '');
          if (citing === undefined) return { edge: i.edge, sourceAct: null };
          // The citing act's default-form facts, all from the same batch: an act whose latest
          // form has no text still names its readable older form (latestAvailableDocumentId).
          const d = defaults.get(citing.actId);
          const doc = (id: string | null | undefined): string | null =>
            id == null ? null : `f${id}`;
          return {
            edge: i.edge,
            sourceAct: {
              ...exposeBridged(citing),
              canonicalDocumentId: doc(d?.defaultFormId),
              defaultBasis: d?.posture ?? null,
              latestDocumentId: doc(d?.chosenFormId),
              latestAvailableDocumentId: doc(d?.latestAvailableFormId),
            },
          };
        });
      }
      return {
        ok: true,
        kind: LEGAL_MCP_KINDS.links,
        query: { ...ref, direction },
        link:
          items.length > 0 ? `${actLink(act.actId)}#act-references-in-heading` : actLink(act.actId),
        items,
        meta: { next: incoming.value.next },
        summary:
          `${n(incoming.value.items.length)} incoming reference(s) for ${act.displayCitation}.` +
          (incoming.value.next === null ? '' : ' More available via meta.next.'),
      };
    },
  };

  const getLegalActTimeline: KernelMcpTool = {
    name: 'get_legal_act_timeline',
    description:
      'The merged lifecycle of an act: status events (portal + monitorul-oficial) + amendment edges, in chronological order. A modifica/completeaza reference from a judicial court decision to an act that is not itself a court decision is left out: the decision cites a change, it does not make one (I-28). Administrative-court, court-on-court and repeal references stay, and every reference stays in the citation graph. A repeal reference reads "abrogare, posibil parțială, prin …" unless its act is known to repeal the whole act.',
    inputShape: getLegalActTimelineInput,
    async handler(args): Promise<McpToolOutput> {
      const ref = refOf(args);
      if (ref === null)
        return mcpToolError(
          LEGAL_MCP_KINDS.timeline,
          invalidInput('actId or citation is required')
        );
      const actRes = await resolveCitedAct(acts, ref);
      if (actRes.isErr()) return mcpToolError(LEGAL_MCP_KINDS.timeline, actRes.error);
      const act = actRes.value;
      if (act === null)
        return {
          ok: true,
          kind: LEGAL_MCP_KINDS.timeline,
          query: ref,
          summary: 'No matching act.',
        };
      if (act.bridged === false) {
        // Unknown, not an empty and complete history.
        return {
          ok: true,
          kind: LEGAL_MCP_KINDS.timeline,
          query: ref,
          link: `${actLink(act.actId)}#act-timeline-heading`,
          items: [],
          meta: { complete: null, known: false },
          summary: `${act.displayCitation}: timeline unknown (${unknownWhy(act)}).`,
        };
      }
      const res = await getActTimeline(acts, graph, act.actId);
      if (res.isErr()) return mcpToolError(LEGAL_MCP_KINDS.timeline, res.error);
      const { entries: events, complete } = res.value;
      const first = events[0]?.effectiveDate ?? '—';
      const last = events[events.length - 1]?.effectiveDate ?? '—';
      return {
        ok: true,
        kind: LEGAL_MCP_KINDS.timeline,
        query: ref,
        link: events.length > 0 ? `${actLink(act.actId)}#act-timeline-heading` : actLink(act.actId),
        items: events,
        meta: { complete },
        summary:
          `${act.displayCitation}: ${n(events.length)} events from ${first} to ${last}.` +
          (complete ? '' : ' The timeline reached its bound and is incomplete.'),
      };
    },
  };

  const getLegalNode: KernelMcpTool = {
    name: 'get_legal_node',
    description:
      'Locate a node within an act document by its stable (documentId, path) key: returns label, kind, numbering (with honesty status), char range into the rendered clean text, and a reader deep link. Resolves ANY addressable node, not only articles and headings — since TLDF v1.1 that includes presentation nodes (tabel/rand/celula/imagine/lista), which carry a null depth because they have no grammar rank. API documentation is listed at https://transparenta.eu/.well-known/api-catalog.',
    inputShape: getLegalNodeInput,
    async handler(args): Promise<McpToolOutput> {
      const documentId = str(args, 'documentId');
      const path = str(args, 'path');
      if (documentId === undefined || path === undefined) {
        return mcpToolError(LEGAL_MCP_KINDS.node, invalidInput('documentId and path are required'));
      }
      const res = await getOutlineEntry(outline, documentId, path);
      if (res.isErr()) return mcpToolError(LEGAL_MCP_KINDS.node, res.error);
      // The node belongs to THIS document, so it is stamped with that document's
      // own version rather than the act's canonical one.
      const provRes = await acts.versionProvenanceForDocument(documentId);
      if (provRes.isErr()) return mcpToolError(LEGAL_MCP_KINDS.node, provRes.error);
      const actIdRes = await acts.documentActId(documentId);
      if (actIdRes.isErr()) return mcpToolError(LEGAL_MCP_KINDS.node, actIdRes.error);
      const docLink =
        actIdRes.value === null ? null : `${actLink(actIdRes.value)}?doc=${quoted(documentId)}`;
      const provenance = provRes.value;
      const note = noteFor(provenance);
      const entry = res.value;
      const range =
        typeof entry?.charStart === 'number' && entry.charEnd !== null
          ? ` (chars ${String(entry.charStart)}–${String(entry.charEnd)})`
          : '';
      const items = entry === null ? [] : [entry];
      return {
        ok: true,
        kind: LEGAL_MCP_KINDS.node,
        query: { documentId, path },
        ...(docLink !== null && {
          link: entry === null ? docLink : `${docLink}&nod=${quoted(path)}`,
        }),
        items,
        meta: provenanceMeta(provenance, note),
        summary:
          (entry === null
            ? `No outline entry at ${path}.`
            : `${entry.label ?? entry.nodeKind} at ${path}${range}.`) +
          (note === null ? '' : ` ${note}`),
      };
    },
  };

  const countLegalActsTool: KernelMcpTool = {
    name: 'count_legal_acts',
    description:
      'Grouped act counts by domain / act_type / status / issuer / year, with the same optional LegalActs filter as legal-act search — one call for a whole facet grid. Bucket keys are RAW DB values ("fiscal-si-bugetar", "in-vigoare", "2015"); every key round-trips into the filter — domain/status are closed vocabularies and act_type (an OPEN vocabulary of 256 live values) is an open string filter. label is a display form when one exists. Partition contract: status/act_type partition the corpus; issuer/year omit acts without a value; domain OVERLAPS — a multi-tag on the canonical summary, an act counts once per domain it carries, so domain buckets sum above the act total. limit caps the served buckets (default 20); a cut list is flagged via meta.bucketsTruncated + meta.otherCount, never silently short.',
    inputShape: countLegalActsInput,
    async handler(args): Promise<McpToolOutput> {
      const dim = str(args, 'groupBy') as LegalCountDimension | undefined;
      if (dim === undefined)
        return mcpToolError(LEGAL_MCP_KINDS.counts, invalidInput('groupBy is required'));
      const filter = filterArg(args);
      const rawLimit = args['limit'];
      const topN = typeof rawLimit === 'number' ? Math.floor(rawLimit) : undefined;
      const res = await countLegalActs(acts, dim, filter, topN);
      if (res.isErr()) return mcpToolError(LEGAL_MCP_KINDS.counts, res.error);
      const { buckets, bucketsTruncated, otherCount } = res.value;
      const top = buckets[0];
      return {
        ok: true,
        kind: LEGAL_MCP_KINDS.counts,
        query: { groupBy: dim, filter, ...(topN !== undefined && { limit: topN }) },
        link: `${clientBaseUrl}/legislation/analytics`,
        items: buckets,
        meta: { bucketsTruncated, otherCount },
        summary:
          `${n(buckets.length)} ${dim} bucket(s) over the filtered acts` +
          (top !== undefined ? `; top: ${top.key} (${n(top.count)})` : '') +
          (bucketsTruncated
            ? `; truncated — ${n(otherCount)} more across the unserved tail.`
            : '.'),
      };
    },
  };

  const getLegalRecentChanges: KernelMcpTool = {
    name: 'get_legal_recent_changes',
    description:
      'The global date-ordered status-event feed ("Modificări"): each entry is one act_status_events row (kind, effective date, source portal|monitorul-oficial, evidence, acting act) plus the affected act identity. Ordered by EFFECTIVE date, so the unfiltered feed LEADS with future-dated, not-yet-in-force events; until = today limits it to "what already changed". since/until are inclusive YYYY-MM-DD bounds; 25.2% of events have NO effective_date and are reachable only via undatedOnly, never via a window. Keyset-paged via meta.next with the SAME filters.',
    inputShape: getLegalRecentChangesInput,
    async handler(args): Promise<McpToolOutput> {
      const since = str(args, 'since');
      const until = str(args, 'until');
      const kinds = Array.isArray(args['kinds']) ? (args['kinds'] as string[]) : undefined;
      const eventSource = str(args, 'eventSource');
      const undatedOnly = boolArg(args, 'undatedOnly');
      const after = str(args, 'after');
      const res = await getRecentChanges(acts, {
        ...(since !== undefined && { since }),
        ...(until !== undefined && { until }),
        ...(kinds !== undefined && { kinds }),
        // Cast only: membership is validated by the usecase normalizer.
        ...(eventSource !== undefined && { eventSource: eventSource as LegalEventSource }),
        ...(undatedOnly && { undatedOnly }),
        page: { first: intArg(args, 'limit', 20), ...(after !== undefined && { after }) },
      });
      if (res.isErr()) return mcpToolError(LEGAL_MCP_KINDS.changes, res.error);
      const { items, next } = res.value;
      const newest = items[0]?.effectiveDate ?? '—';
      const oldest = items[items.length - 1]?.effectiveDate ?? '—';
      return {
        ok: true,
        kind: LEGAL_MCP_KINDS.changes,
        query: { since, until, kinds, eventSource, undatedOnly },
        link: `${clientBaseUrl}/legislation/changes`,
        items,
        meta: { next },
        summary:
          items.length === 0
            ? 'No status events match.'
            : `${n(items.length)} status event(s), ${newest} → ${oldest} (newest first).` +
              (next === null ? '' : ' More available via meta.next.'),
      };
    },
  };

  return [
    resolveFilters,
    getLegalAct,
    searchLegalActs,
    getLegalActLinks,
    getLegalActTimeline,
    getLegalNode,
    countLegalActsTool,
    getLegalRecentChanges,
  ];
};
