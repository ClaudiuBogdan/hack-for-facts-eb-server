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
 * only get_legal_node can also verify a short public article. It never computes totals beyond
 * graph edge counts it can ground.
 */

import { ACT_TEXT_MASK_VERSION } from '@/common/privacy/act-text.js';
import { CNP_MASK_VERSION } from '@/common/privacy/cnp.js';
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
  getLegalNodeSchema,
  getLegalRecentChangesInput,
  resolveLegalFiltersInput,
  searchLegalActsInput,
  LEGAL_MCP_KINDS,
} from './io.js';
import { legalReferencesWidgetUri } from './widgets/legal-references.gen.js';
import { LEGAL_FOLD_MASK_VERSION } from '../../core/mask-runs.js';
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
  statedRepeal,
  type LegalSearchDeps,
  type ResolveLegalFiltersDeps,
} from '../../core/usecases.js';
import { exposeBridged, unknownWhy } from '../../core/v2/bridge.js';
import { parseDocumentRef, type V2DefaultForm } from '../../core/v2/forms.js';
import { noticesShown } from '../../core/v2/notices.js';
import { soleArticlePath } from '../../core/v2/outline.js';
import { V2_CONSOLIDATION_CAVEAT } from '../../core/v2/search.js';

import type { LegalActsRepo, LegalGraphRepo, LegalOutlineRepo } from '../../core/ports.js';
import type { LegalActRef } from '../../core/repo-base.js';
import type {
  LegalActCard,
  LegalCountDimension,
  LegalEventSource,
  LegalRelation,
  LegalResolveDim,
  LegalVersionProvenance,
} from '../../core/types.js';
import type { ArticleReader, ExpectedArticle } from '../repo/v2/article-v2.js';
import type { V2OutlineReader } from '../repo/v2/outline-v2.js';

/** The client search page's `q` bound (`legalFinderSearchSchema`). */
const CLIENT_SEARCH_Q_MAX = 400;

/** An assistant cannot see what the default leaves out, so it is told. */
const REPEALED_LEFT_OUT =
  'O căutare după cuvinte nu include actele abrogate sau ieșite din vigoare; ca să le incluzi, folosește includeHistorical: true.';

export interface LegalMcpDeps {
  readonly article?: ArticleReader;
  readonly articleLocations?: V2OutlineReader['articleLocations'];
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

// The legacy field name suggests a time filter. The graph counts incoming
// modifica/completeaza rows without filtering dates or deduplicating sources.
const AMENDMENT_UNIT = {
  amendedAfterPublicationUnit:
    'Incoming amendment references across all dates. This total cannot establish distinct changes or the number of amending acts.',
};

const hasCount = (hit: { provenance: LegalVersionProvenance | null }): boolean =>
  hit.provenance?.amendedAfterPublication != null;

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
    note: string | null,
    cardCount: number | null = null
  ): Record<string, unknown> => ({
    textProvenance: note,
    versionProvenance: prov,
    ...((cardCount !== null || prov?.amendedAfterPublication != null) && AMENDMENT_UNIT),
    caveats: note === null ? [textCaveat] : [note, textCaveat],
  });

  const resolveFilters: KernelMcpTool = {
    name: 'resolve_legal_filters',
    title: 'Legal filter lookup',
    description:
      'Maps citations to act IDs and names to issuer, subject, category, act type or status filters.',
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
    title: 'Legal act details',
    description:
      'One act by numeric ID, exact unique citation (Legea 227/2015 or Law 227/2015), or common name such as codul rutier. HG names a decision of the Government alone. Includes status evidence, canonical document, AI summary, aliases and incoming amendment references. Several references can come from one act. Ambiguous citations return candidate IDs.',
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
      const count = card.bridged === false ? null : card.amendedAfterPublication;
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
        meta: provenanceMeta(provenance, note, count),
        summary:
          `${card.displayCitation} — ${
            card.statusStated !== false
              ? `status: ${card.status}`
              : card.bridged === false
                ? `status unknown (${unknownWhy(card)})`
                : 'status unknown (not evaluated)'
          }; ${amendmentCountPhrase(count)}.` + (note === null ? '' : ` ${note}`),
      };
    },
  };

  const searchLegalActs: KernelMcpTool = {
    name: 'search_legal_acts',
    title: 'Legislation and provision search',
    description:
      'Romanian legal acts and article excerpts from canonical text, with citations and reading links. Matches identifiers including repealed acts, then meaning where available or bounded text search. Supports status, subject, category, type and year filters.',
    inputShape: searchLegalActsInput,
    strictInput: true,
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
        ...(res.value.moreVerifiedActs === true && { moreVerifiedActs: true }),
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
        meta: {
          caveats,
          ...completeness,
          ...((actHits.some(hasCount) || sections.some(hasCount)) && AMENDMENT_UNIT),
        },
        summary:
          `${n(actHits.length)} acte / ${n(sections.length)} secțiuni pentru „${q}".` +
          (res.value.moreVerifiedActs === true
            ? ` Cel puțin ${n(actHits.length + 1)} acte distincte corespund. Totalul exact este necunoscut.`
            : '') +
          (caveats.length > 0 ? ` ${caveats.join(' ')}` : ''),
      };
    },
  };

  const getLegalActLinks: KernelMcpTool = {
    name: 'get_legal_act_links',
    ui: { resourceUri: legalReferencesWidgetUri },
    title: 'Legal citations and amendments',
    description:
      'Bounded incoming or outgoing references for one act, including citations, amendments and repeals. Filterable by relation.',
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
      // Reference counts belong to a page, a direction and the requested relation set.
      // Keep the cursor out of the display scope even on the last page.
      const query = { ...ref, direction, ...(relations !== undefined && { relation: relations }) };
      const scope = {
        actId: act.actId,
        displayCitation: act.displayCitation,
        hasPreviousPage: after !== undefined,
      };
      if (act.bridged === false) {
        // Links are bridged facts: unknown, not "0 references", for an act the
        // previous corpus lacks (the timeline tool's rule).
        return {
          ok: true,
          kind: LEGAL_MCP_KINDS.links,
          query,
          link: actLink(act.actId),
          items: [],
          meta: { ...scope, next: null, known: false },
          summary: `${act.displayCitation}: references unknown (${unknownWhy(act)}).`,
        };
      }
      if (direction === 'out') {
        const out = await getActLinksOut(graph, act.actId, relations, page);
        if (out.isErr()) return mcpToolError(LEGAL_MCP_KINDS.links, out.error);
        return {
          ok: true,
          kind: LEGAL_MCP_KINDS.links,
          query,
          link:
            out.value.items.length > 0
              ? `${actLink(act.actId)}#act-references-out-heading`
              : actLink(act.actId),
          items: out.value.items,
          meta: { ...scope, next: out.value.next },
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
        query,
        link:
          items.length > 0 ? `${actLink(act.actId)}#act-references-in-heading` : actLink(act.actId),
        items,
        meta: { ...scope, next: incoming.value.next },
        summary:
          `${n(incoming.value.items.length)} incoming reference(s) for ${act.displayCitation}.` +
          (incoming.value.next === null ? '' : ' More available via meta.next.'),
      };
    },
  };

  const getLegalActTimeline: KernelMcpTool = {
    name: 'get_legal_act_timeline',
    title: 'Legal act timeline',
    description:
      'Chronological status and amendment history from the portal and Monitorul Oficial. Excludes judicial decisions that merely cite amendments to non-court acts. Administrative court, court-to-court and repeal references remain in scope. One entry per changing act, kind of change and day. Repeals may be partial.',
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
      const stated = act.bridged === false ? statedRepeal(act) : null;
      if (act.bridged === false && stated === null) {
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
        meta: { complete, ...(stated !== null && { known: false }) },
        summary:
          stated !== null
            ? `${act.displayCitation}: repealed from ${stated.from}; the rest of its timeline is unknown (${unknownWhy(act)}).`
            : `${act.displayCitation}: ${n(events.length)} events from ${first} to ${last}.` +
              (complete ? '' : ' The timeline reached its bound and is incomplete.'),
      };
    },
  };

  const getLegalNode: KernelMcpTool = {
    name: 'get_legal_node',
    title: 'Legal article and section locator',
    strictInput: true,
    description:
      'Find an article by number or path in one legal edition. Short articles and numbered paragraphs may have citable text. Repeated numbers return locations. The edition alone cannot establish applicability.',
    inputShape: getLegalNodeInput,
    async handler(args): Promise<McpToolOutput> {
      const parsed = getLegalNodeSchema.safeParse(args);
      const invalid = () =>
        mcpToolError(
          LEGAL_MCP_KINDS.node,
          invalidInput(
            'Specify documentId and either articleNumber or path. A numbered paragraph belongs to an article.'
          )
        );
      if (!parsed.success || parsed.data.documentId.trim() === '') return invalid();
      const { documentId, articleNumber, paragraphNumber, includeText } = parsed.data;
      const unresolved = paragraphNumber === undefined ? {} : { paragraphStatus: 'not_resolved' };
      const paragraphNote =
        paragraphNumber === undefined ? '' : 'The requested paragraph could not be resolved. ';
      let { path } = parsed.data;
      let expected: ExpectedArticle | undefined;
      if (articleNumber !== undefined) {
        if (path !== undefined) return invalid();
        const base = {
          ok: true as const,
          kind: LEGAL_MCP_KINDS.node,
          query: {
            documentId,
            articleNumber,
            ...(includeText === true && { includeText }),
            ...(paragraphNumber !== undefined && { paragraphNumber }),
          },
        };
        const unavailable = (locatorStatus: string): McpToolOutput => ({
          ...base,
          items: [],
          meta: {
            locatorStatus,
            ...unresolved,
            ...(includeText === true && { textStatus: 'unavailable' }),
          },
          summary:
            paragraphNote +
            'Article lookup is unavailable for this selection. An exact f-form is required. Absence is unconfirmed.',
        });
        if (deps.v2 !== true || deps.articleLocations === undefined)
          return unavailable('unsupported_source');
        if (parseDocumentRef(documentId).kind !== 'form') return unavailable('exact_form_required');
        const found = await deps.articleLocations(documentId, String(articleNumber));
        if (found.isErr()) return mcpToolError(LEGAL_MCP_KINDS.node, found.error);
        if (found.value === null) return unavailable('unavailable');
        const { actId, candidates, ...counts } = found.value;
        const solePath = soleArticlePath(found.value);
        if ((includeText === true || paragraphNumber !== undefined) && solePath !== null) {
          path = solePath;
          expected = { actId, articleNumber: String(articleNumber) };
        } else {
          const link = `${actLink(actId)}?doc=${quoted(documentId)}`;
          return {
            ...base,
            link,
            items: candidates.map(({ path: candidate, addressable, ...fields }) => ({
              documentId,
              ...fields,
              path: addressable ? candidate : null,
              ...(addressable && { link: `${link}&nod=${quoted(candidate)}` }),
            })),
            meta: {
              actId,
              ...counts,
              ...unresolved,
              ...(includeText === true && { textStatus: 'no_unique_article' }),
            },
            summary:
              paragraphNote +
              `The public outline returned ${String(counts.matchCount)} exact article match${counts.matchCount === 1 ? '' : 'es'}. ` +
              (counts.unparsedArticles > 0
                ? `Articles without verified numbers were excluded (${String(counts.unparsedArticles)}). `
                : '') +
              (counts.truncated ? 'Only the first five are shown. ' : '') +
              (counts.matchCount === 0 ? 'Absence is unconfirmed. ' : '') +
              (counts.locatorStatus === 'ambiguous'
                ? 'The number repeats. Order alone cannot identify the intended provision. '
                : '') +
              (candidates.some((c) => !c.addressable)
                ? 'A null path has no unique reader anchor. '
                : '') +
              'Locations alone do not establish wording or legal effect.',
          };
        }
      }
      if (path === undefined || path.trim() === '') return invalid();
      if (includeText === true || paragraphNumber !== undefined) {
        const query = {
          documentId,
          ...(articleNumber === undefined ? { path } : { articleNumber }),
          ...(typeof includeText === 'boolean' && { includeText }),
          ...(paragraphNumber !== undefined && { paragraphNumber }),
        };
        const unavailable = (reason: string): McpToolOutput => ({
          ok: true,
          kind: LEGAL_MCP_KINDS.node,
          query,
          items: [],
          meta: { textStatus: reason, ...unresolved },
          summary:
            paragraphNote +
            'No verified article text for this selection. A locator alone cannot establish the wording or legal effect.',
        });
        if (deps.article === undefined || deps.v2 !== true)
          return unavailable('unsupported_source');
        if (parseDocumentRef(documentId).kind !== 'form') return unavailable('exact_form_required');
        const reading = await deps.article(
          documentId,
          path,
          paragraphNumber === undefined ? undefined : String(paragraphNumber),
          expected,
          includeText === true ? 'text' : 'location'
        );
        if (reading.isErr()) return mcpToolError(LEGAL_MCP_KINDS.node, reading.error);
        if (reading.value === null) return unavailable('unavailable');
        const { entry, paragraph, actId } = reading.value;
        if (
          entry.documentId !== documentId ||
          entry.path !== path ||
          (expected !== undefined &&
            (expected.actId !== actId || entry.numberKey !== expected.articleNumber)) ||
          (paragraphNumber === undefined
            ? paragraph !== undefined
            : paragraph?.documentId !== documentId ||
              paragraph.numberKey !== String(paragraphNumber))
        )
          return unavailable('unavailable');
        const target = paragraph ?? entry;
        const link = `${actLink(actId)}?doc=${quoted(documentId)}&nod=${quoted(target.path)}`;
        const selected = reading.value.edition;
        const edition =
          selected?.documentId === documentId && includeText === true
            ? {
                documentId,
                versionKind: selected.versionKind,
                versionDate: selected.versionDate,
                portalLabelDate: selected.portalLabelDate,
                caveat: selected.caveat,
                sourceUrl: selected.sourceUrl,
              }
            : undefined;
        const caveat = edition?.versionKind === 'consolidare' ? 'Unofficial consolidation. ' : '';
        if (includeText !== true || !('text' in reading.value)) {
          if (paragraph === undefined) return unavailable('unavailable');
          // A consolidation is ordered by its Portal label date. A republication
          // can legitimately have different Gazette and Portal dates.
          const dateConflict =
            edition?.versionKind === 'consolidare' &&
            edition.versionDate !== null &&
            edition.portalLabelDate !== null &&
            edition.versionDate !== edition.portalLabelDate;
          return {
            ok: true,
            kind: LEGAL_MCP_KINDS.node,
            query,
            link,
            items: [
              {
                documentId,
                path: paragraph.path,
                nodeKind: paragraph.nodeKind,
                numberKey: paragraph.numberKey,
              },
            ],
            meta: {
              actId,
              article: { path, numberKey: entry.numberKey },
              locatorStatus: 'paragraph',
              textStatus: includeText === true ? 'unavailable' : 'not_requested',
              ...(edition !== undefined && { edition }),
            },
            summary:
              caveat +
              'The parser assigned this position to the paragraph. It may fall inside quoted amendment text. No verified wording or legal effect is supplied.' +
              (edition === undefined
                ? ''
                : ' The Portal link was recorded for this edition. The page may have changed.') +
              (dateConflict
                ? ' The Portal label and ordering dates conflict. The consolidation date is uncertain.'
                : ''),
          };
        }
        if (edition === undefined) return unavailable('unavailable');
        const { text, generationToken, articleContext } = reading.value;
        const context =
          paragraph !== undefined && articleContext !== undefined
            ? {
                text: articleContext,
                link: `${actLink(actId)}?doc=${quoted(documentId)}&nod=${quoted(path)}`,
              }
            : undefined;
        return {
          ok: true,
          kind: LEGAL_MCP_KINDS.node,
          query,
          link,
          items: [{ ...target, text }],
          meta: {
            textStatus: paragraph === undefined ? 'public_article' : 'public_paragraph',
            ...(paragraph !== undefined && {
              article: { path, numberKey: entry.numberKey, ...context },
            }),
            actId,
            edition,
            generationToken,
            bodyMask: `cnp/${CNP_MASK_VERSION}+tldf-fold/${LEGAL_FOLD_MASK_VERSION}`,
            excerptMask: ACT_TEXT_MASK_VERSION,
          },
          summary:
            caveat +
            (paragraph === undefined
              ? 'Article as displayed in the selected edition.'
              : context === undefined
                ? 'Only the requested paragraph in this edition. Other provisions may qualify it.'
                : 'The requested paragraph is quoted separately. The complete article in this edition is included for context. Other provisions may qualify it.') +
            ' Display masks may apply. This establishes neither current force nor applicability.',
        };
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
    title: 'Legal act counts',
    description:
      'Counts legal acts (acte normative) by subject area (domain), type, status, issuer or year. Domains can overlap. Issuer and year groups omit unknowns. Results include filter keys and a truncation flag.',
    inputShape: countLegalActsInput,
    strictInput: true,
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
    title: 'Legislative status events by effective date',
    description:
      'Legislative status changes (modificări și abrogări) across acts, including entry into force and repeal. Newest effective date first. Future events lead unless bounded by until. Date limits are inclusive. Undated events appear only with undatedOnly. Next cursors require the same filters.',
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
