/**
 * Shared Kernel — kernel MCP tools (foundation §6.3, §7.4).
 *
 * The kernel ships two tools modules build on:
 *  - `resolve_entity` (shared discovery, §7.4): Romanian name / CUI → org +
 *    territory; the cross-source name→value resolver.
 *  - `get_entity_snapshot` (kernel query): a cross-source entity-360 snapshot.
 *
 * Both return the structured `{ ok, kind, query, link, item, summary }` object.
 * `link` is the client deep link; `clientBaseUrl` is supplied at wiring.
 */

import { z } from 'zod';

import { currentSearchHitUrl, landingSearchUrl } from '@/common/utils/landing-search-url.js';

import { mcpToolError } from './tool-error.js';
import { ENTITY_SEARCH_WIDGET_URI, ENTITY_SNAPSHOT_WIDGET_URI } from './widgets/resources.js';
import { describeKind, describeSum, kindsByAmount, listKinds } from '../../core/flow-totals.js';
import {
  SEARCH_ENTITY_DOC_TYPES,
  SEARCH_ENTITY_ROLES,
  type FlowSummary,
  type SearchHit,
} from '../../core/types.js';
import { makeEntity360, type Entity360Deps } from '../../core/usecases/entity-360.js';
import {
  confirmGlobalSearchServed,
  makeGlobalSearch,
  type GlobalSearchDeps,
} from '../../core/usecases/global-search.js';

import type { KernelMcpTool, McpToolOutput } from './types.js';
import type { IdentityRepo } from '../../core/ports.js';

export interface KernelMcpDeps {
  readonly identityRepo: IdentityRepo;
  readonly entity360Deps: Entity360Deps;
  readonly globalSearchDeps: GlobalSearchDeps;
  readonly clientBaseUrl: string;
}

const entityLink = (base: string, cui: string): string => `${base}/entities/${cui}`;

const snapshotAmounts = ({
  count,
  knownAmountCount,
  totalAmountRon,
}: Pick<FlowSummary, 'count' | 'knownAmountCount' | 'totalAmountRon'>) => ({
  count,
  knownAmountCount,
  totalAmountRon: knownAmountCount === count ? totalAmountRon : null,
  knownAmountRon: knownAmountCount > 0 || count === 0 ? totalAmountRon : null,
});

/** Why flows have no total: their kinds are never added, or records have no amount. */
const totalNullReason = (flow: FlowSummary): 'different_kinds' | 'missing_amounts' | null => {
  if (flow.totalAmountRon === null) return 'different_kinds';
  return flow.knownAmountCount === flow.count ? null : 'missing_amounts';
};

const snapshotFlows = (flow: FlowSummary) => ({
  direction: flow.direction,
  ...snapshotAmounts(flow),
  totalNullReason: totalNullReason(flow),
  minYear: flow.minYear,
  maxYear: flow.maxYear,
  byFlowType: kindsByAmount(flow.byFlowType).map((row) => ({
    flowType: row.flowType,
    ...snapshotAmounts(row),
  })),
  // Entity-360 does not request the additional yearly aggregate.
  byYear: null,
});

const describeSnapshotFlows = (flow: FlowSummary): string => {
  const direction = flow.direction === 'in' ? 'inbound' : 'outbound';
  const label = `${String(flow.count)} ${direction} ${flow.count === 1 ? 'record' : 'records'}`;
  const { count, knownAmountCount, totalAmountRon } = flow;
  if (totalAmountRon === null) {
    const kinds = listKinds(kindsByAmount(flow.byFlowType).map(describeKind));
    return `${label} of ${String(flow.byFlowType.length)} kinds, not added together: ${kinds}`;
  }
  const partial = knownAmountCount > 0 && knownAmountCount < count ? ', total unavailable' : '';
  return `${label} (${describeSum({ count, knownAmountCount, totalAmountRon })}${partial})`;
};

/**
 * A registry NGO's one client address, by the client's own search rule
 * (`entityHref` in the client's `entity-search-routing.ts`): the admitted CUI's
 * profile, else the registry number's — its `/` written `-`, a literal `-` as
 * `~-`, a `~` as `~~`, as the NGO module's `ngoProfileLink` writes it too
 * (`modules/ngos/shell/mcp/profile-links.ts`; the kernel may not import a source
 * module, so the rule is mirrored and a test pins it to that function). As the
 * client does: an INS matrix or an organisation outside the registry has none;
 * a registry organisation the index files under another type is still the
 * registry's; the CUI is the first non-empty one, read with a leading RO
 * dropped, digits only and not all zeros, and a CUI so read that is invalid
 * leaves the registry number; the number is trimmed.
 */
export const ngoSearchLink = (
  base: string,
  hit: Pick<SearchHit, 'docType' | 'cuis' | 'ngoRegistryNumber'>
): string | undefined => {
  if (hit.docType === 'ins_dataset' || hit.docType === 'organization_unclassified')
    return undefined;
  const registryNumber = hit.ngoRegistryNumber?.trim() ?? '';
  if (hit.docType !== 'ngo' && registryNumber === '') return undefined;
  const first = (hit.cuis ?? []).map((value) => value.trim()).find((value) => value !== '');
  const cui = first?.replace(/^ro/i, '');
  if (cui !== undefined && /^\d+$/.test(cui) && !/^0+$/.test(cui)) {
    return `${base}/ngos/${encodeURIComponent(cui)}`;
  }
  if (registryNumber === '') return undefined;
  const slug = registryNumber.replaceAll('~', '~~').replaceAll('-', '~-').replaceAll('/', '-');
  return `${base}/ngos/registry/${encodeURIComponent(slug)}`;
};

/** Read a string arg safely (MCP args are `unknown`). */
const strArg = (args: Record<string, unknown>, key: string): string => {
  const v = args[key];
  return typeof v === 'string' ? v : '';
};

export const makeKernelMcpTools = (deps: KernelMcpDeps): readonly KernelMcpTool[] => {
  const resolveEntity: KernelMcpTool = {
    name: 'resolve_entity',
    description:
      'Look up an organization by exact Romanian tax ID (CUI/CIF, optional RO prefix). A name returns one approximate candidate, not a disambiguated match; localities that share a name are not distinguished here.',
    inputShape: {
      query: z
        .string()
        .trim()
        .min(1)
        .describe('An organization name or CUI/CIF (with or without RO prefix).'),
    },
    async handler(args): Promise<McpToolOutput> {
      const query = strArg(args, 'query');
      const res = await deps.identityRepo.resolve(query);
      if (res.isErr()) return mcpToolError('entity_resolution', res.error);
      if (res.value === null) {
        return {
          ok: true,
          kind: 'entity_resolution',
          query,
          summary: `No entity matched "${query}".`,
        };
      }
      const org = res.value.org;
      const territoryRes =
        org.cui !== null ? await deps.identityRepo.territoryForCui(org.cui) : null;
      if (territoryRes?.isErr() === true) {
        return mcpToolError('entity_resolution', territoryRes.error);
      }
      const territory = territoryRes?.isOk() === true ? territoryRes.value : null;
      const exact = /^(?:RO)?[0-9]+$/iu.test(query.trim());
      return {
        ok: true,
        kind: 'entity_resolution',
        query,
        ...(org.cui !== null && { link: entityLink(deps.clientBaseUrl, org.cui) }),
        item: {
          orgId: org.orgId,
          cui: org.cui,
          name: org.name,
          kind: org.kind,
          countyName: org.countyName,
          matchType: exact ? 'exact_cui' : 'name_candidate',
          confidence: res.value.confidence,
          territory,
        },
        summary: `${org.name} (CUI ${org.cui ?? 'n/a'}, ${org.kind}) — ${exact ? 'exact CUI match' : 'name candidate; verify the county and organization type'}.`,
      };
    },
  };

  const getEntitySnapshot: KernelMcpTool = {
    name: 'get_entity_snapshot',
    title: 'Profil entitate Transparenta.eu',
    ui: { resourceUri: ENTITY_SNAPSHOT_WIDGET_URI },
    description:
      'Cross-source entity profile by CUI with territory, confirmed source badges, inbound and outbound flows (fluxuri de bani) without a yearly split. Direct acquisitions start in 2018 and are the reviewed purchases only (accepted, with a confirmed value); earlier ones are not in these flows; that none is shown does not say that there are none. Each flowType is its own kind of money: with several, totalAmountRon and knownAmountRon are null and byFlowType has the sum per kind. Never add different kinds; whoever wants procurement in all can add two named sums, procurement_contract and direct_acquisition. Missing amounts also make a total null, and knownAmountRon then sums recorded amounts only. totalNullReason says which.',
    inputShape: {
      cui: z
        .string()
        .trim()
        .regex(/^(?:RO)?[0-9]+$/iu)
        .describe('Romanian CUI/CIF in digits, optionally prefixed with RO.'),
    },
    async handler(args): Promise<McpToolOutput> {
      const cui = strArg(args, 'cui');
      const res = await makeEntity360(deps.entity360Deps, cui);
      if (res.isErr()) return mcpToolError('entity_snapshot', res.error);
      const e = res.value;
      const presenceLabels = e.presence.filter((p) => p.present).map((p) => p.label ?? p.source);
      const flowsIn = snapshotFlows(e.flowsIn);
      const flowsOut = snapshotFlows(e.flowsOut);
      const flowSummary = `${describeSnapshotFlows(e.flowsIn)}; ${describeSnapshotFlows(e.flowsOut)}.`;
      const present =
        presenceLabels.length > 0 ? presenceLabels.join(', ') : 'no source reported presence';
      return {
        ok: true,
        kind: 'entity_snapshot',
        query: { cui },
        link: entityLink(deps.clientBaseUrl, e.cui),
        item: {
          cui: e.cui,
          organization:
            e.organization === null
              ? null
              : {
                  orgId: e.organization.orgId,
                  firstSeenSource: e.organization.firstSeenSource,
                  cui: e.organization.cui,
                  name: e.organization.name,
                  kind: e.organization.kind,
                  registrationNumber: e.organization.registrationNumber,
                  countyName: e.organization.countyName,
                  localityName: e.organization.localityName,
                  sirutaCode: e.organization.sirutaCode,
                },
          territory: e.territory,
          flowsIn,
          flowsOut,
          presence: e.presence,
        },
        meta: { unavailableSources: e.unavailableSources },
        summary:
          e.organization !== null
            ? `${e.organization.name}: ${flowSummary} Present in: ${present}.`
            : `CUI ${e.cui}: no organization record. ${flowSummary}`,
      };
    },
  };

  const searchEntities: KernelMcpTool = {
    name: 'search_entities',
    title: 'Căutare entități Transparenta.eu',
    ui: { resourceUri: ENTITY_SEARCH_WIDGET_URI },
    description:
      'Search across sources by name, CUI or keyword. Find public institutions, companies, NGOs, public enterprises, PNRR entities, MPs, bills, committees, legislation, Monitorul Oficial and INS TEMPO catalogs. One hit per identity with IDs, docTypes and roles. For a town hall (primărie), check county and locality. isUat=true excludes county councils. Degraded search or withheld results cannot prove absence.',
    inputShape: {
      query: z.string().describe('Free-text query (entity name, keyword, or CUI).'),
      docTypes: z
        .array(z.enum(SEARCH_ENTITY_DOC_TYPES))
        .optional()
        .describe(
          'Restrict to these document types (e.g. ["company","legal_act","ins_dataset"]). INS results describe catalog matrices, not observation availability.'
        ),
      county: z
        .string()
        .optional()
        .describe(
          'County name (e.g. "Cluj", "București", "Caraș-Severin"). A county is matched under its diacritic (comma-below, cedilla or plain), dash-or-space and MUNICIPIUL spellings; another value is matched as given.'
        ),
      roles: z
        .array(z.enum(SEARCH_ENTITY_ROLES))
        .optional()
        .describe('Restrict to identities playing these roles (e.g. ["pnrr_entity"]).'),
      isActive: z
        .boolean()
        .optional()
        .describe(
          "Generic identity activity (any source); not the company directory same-identifier ONRC status criterion, and not an NGO's legal registry status, which ngoRegistryStatus carries on NGO hits (a struck-off NGO can still be generically active)."
        ),
      isUat: z
        .boolean()
        .optional()
        .describe('Public local authorities only when true; county councils excluded.'),
      entityTags: z
        .array(z.string())
        .max(100)
        .optional()
        .describe('OR within a tag facet, AND across facets (e.g. kind::school).'),
      excludeEntityTags: z
        .array(z.string())
        .max(100)
        .optional()
        .describe('Exclude entities carrying any of these tags.'),
      limit: z.number().int().optional().describe('Max hits to return (default 20, max 50).'),
      offset: z
        .number()
        .int()
        .min(0)
        .max(1000)
        .optional()
        .describe(
          'Candidate offset (0–1000). meta.continuation.nextOffset is the next page offset; a page can show no hits and still have a next candidate page.'
        ),
    },
    async handler(args): Promise<McpToolOutput> {
      const query = strArg(args, 'query');
      const docTypes = Array.isArray(args['docTypes'])
        ? args['docTypes'].filter((t): t is string => typeof t === 'string')
        : undefined;
      const county = typeof args['county'] === 'string' ? args['county'] : undefined;
      const roles = Array.isArray(args['roles'])
        ? args['roles'].filter((r): r is string => typeof r === 'string')
        : undefined;
      const isUat = typeof args['isUat'] === 'boolean' ? args['isUat'] : undefined;
      const entityTags = Array.isArray(args['entityTags'])
        ? args['entityTags'].filter((tag): tag is string => typeof tag === 'string')
        : undefined;
      const excludeEntityTags = Array.isArray(args['excludeEntityTags'])
        ? args['excludeEntityTags'].filter((tag): tag is string => typeof tag === 'string')
        : undefined;
      const isActive = typeof args['isActive'] === 'boolean' ? args['isActive'] : undefined;
      const limit = typeof args['limit'] === 'number' ? args['limit'] : undefined;
      // The continuation this tool advertises (`meta.continuation.nextOffset`);
      // the usecase applies the same 0–1000 bound as GraphQL.
      const offset = typeof args['offset'] === 'number' ? args['offset'] : undefined;

      const res = await makeGlobalSearch(deps.globalSearchDeps, {
        q: query,
        ...(docTypes !== undefined && { docTypes }),
        ...(county !== undefined && { county }),
        ...(roles !== undefined && { roles }),
        ...(isActive !== undefined && { isActive }),
        ...(isUat !== undefined && { isUat }),
        ...(entityTags !== undefined && { entityTags }),
        ...(excludeEntityTags !== undefined && { excludeEntityTags }),
        ...(limit !== undefined && { limit }),
        ...(offset !== undefined && { offset }),
      });
      if (res.isErr()) return mcpToolError('entity_search', res.error);
      // The same final decision GraphQL takes after its operation settled,
      // taken eagerly here: a refused answer is never serialized.
      const confirmed = await confirmGlobalSearchServed(deps.globalSearchDeps, res.value);
      if (confirmed.isErr()) {
        return mcpToolError('entity_search', confirmed.error);
      }

      const {
        searchedFor,
        engine,
        degraded,
        hits,
        facets,
        estimatedTotalHits,
        generation,
        companyScope,
        companyContribution,
        companyContributionReason,
        continuation,
      } = res.value;
      // Older index generations carry these public display labels under attrs.
      // Project them here so an index change cannot add fields to a tool result.
      const displayAttrs = (h: SearchHit): Record<string, string> | undefined => {
        const nested = h.attrs['attrs'];
        if (nested === null || typeof nested !== 'object' || Array.isArray(nested))
          return undefined;
        const labels: Record<string, string> = {};
        for (const key of [
          'kind',
          'status',
          'group_name',
          'chamber',
          'issuer',
          'act_type',
          'legal_form',
          'source',
        ]) {
          const value = (nested as Record<string, unknown>)[key];
          if (typeof value === 'string') labels[key] = value;
        }
        return labels;
      };
      const items = hits.map((h: SearchHit) => {
        const attrs = displayAttrs(h);
        // The client page a registry NGO opens on, where the index gives the hit no
        // url of its own (an index that still carries one keeps it, and the
        // environment's client the route it names).
        const link =
          h.url === undefined || h.url === '' ? ngoSearchLink(deps.clientBaseUrl, h) : undefined;
        return {
          docType: h.docType,
          ...(h.docKey !== undefined && { docKey: h.docKey }),
          ...(h.docId !== undefined && { docId: h.docId }),
          title: h.title,
          ...(h.subtitle !== undefined && { subtitle: h.subtitle }),
          ...(h.countyName !== undefined && { countyName: h.countyName }),
          ...(h.url !== undefined && { url: currentSearchHitUrl(h.url, deps.clientBaseUrl) }),
          ...(link !== undefined && { link }),
          ...(h.cuis !== undefined && { cuis: h.cuis }),
          ...(h.ngoRegistryNumber !== undefined && { ngoRegistryNumber: h.ngoRegistryNumber }),
          ...(h.ngoRegistryStatus !== undefined && { ngoRegistryStatus: h.ngoRegistryStatus }),
          ...(h.ngoIdentityMethod !== undefined && { ngoIdentityMethod: h.ngoIdentityMethod }),
          ...(h.ngoSourceSnapshotId !== undefined && {
            ngoSourceSnapshotId: h.ngoSourceSnapshotId,
          }),
          isUat: h.isUat ?? null,
          entityTags: h.entityTags ?? [],
          ...(attrs !== undefined && Object.keys(attrs).length > 0 && { attrs }),
          ...(h.company !== undefined && h.company !== null && { company: h.company }),
        };
      });
      const companyNote =
        companyContribution === 'current'
          ? ''
          : ` The company part of this search is ${companyContribution.toUpperCase()} (${companyContributionReason ?? 'unknown'}): company results may be missing, so this is NOT evidence that no such company exists.`;
      const secondTryNote =
        searchedFor === undefined
          ? ''
          : ` The text as typed found nothing or was too long, so "${searchedFor}" was searched instead: check that a result is the one meant.`;
      const moreNote =
        continuation.nextOffset === null
          ? ''
          : ` More candidates may follow: call again with offset ${String(continuation.nextOffset)}.`;
      // A later candidate page (nonzero offset) describes only itself. Without a
      // next offset it states only that no further page is offered: a null
      // continuation is a short candidate page OR the API's offset bound, so it
      // never proves the candidates exhausted, nor that the query matched nothing.
      const laterPage = offset !== undefined && offset > 0;
      const emptySummary = !laterPage
        ? companyNote === '' && moreNote === ''
          ? `No entities matched "${query}".`
          : `No entities are shown for "${query}" on this page.${companyNote}${moreNote}`
        : moreNote === ''
          ? `No entities are shown for "${query}" on this later page, and this tool offers no further page for this request. Earlier pages may have shown matches; this is not a claim that the query matched nothing.${companyNote}`
          : `No entities are shown for "${query}" on this later page.${companyNote}${moreNote}`;
      return {
        ok: true,
        kind: 'entity_search',
        query,
        link: landingSearchUrl(deps.clientBaseUrl, query),
        items,
        meta: {
          ...(searchedFor !== undefined && { searchedFor }),
          engine,
          degraded,
          estimatedTotalHits,
          returned: items.length,
          facets,
          generation,
          companyScope,
          companyContribution,
          companyContributionReason,
          continuation,
        },
        // "No entities matched" is a CLAIM ABOUT THE WORLD, and during an engine
        // outage it is false — the reduced path only resolves exact identifiers
        // (D5). An LLM caller relays this sentence to a user as fact, so a
        // degraded run has to describe its own limits instead of answering.
        // The outage path runs NO lookup at all (the exact-CUI fallback was
        // removed on 2026-08-26 because a second copy of the palette's collapse
        // rule could not be kept correct), so the degraded text must not promise one.
        // The same holds for a company part that is not current, for a page
        // whose candidates were all withheld while more candidates may follow,
        // and for an exhausted later page (only the initial page can establish
        // that the query matched nothing).
        summary: degraded
          ? `Search is DEGRADED: the search engine is unavailable, so "${searchedFor ?? query}" was not looked up at all. This is NOT evidence that no such entity exists. Retry later for a real answer, or resolve the entity by CUI through the entity tools.`
          : items.length === 0
            ? `${emptySummary}${secondTryNote}`
            : `${String(items.length)} of ~${String(estimatedTotalHits)} matches for "${searchedFor ?? query}" (engine: ${engine}).${secondTryNote}${companyNote}${moreNote}`,
      };
    },
  };

  return [resolveEntity, getEntitySnapshot, searchEntities];
};
