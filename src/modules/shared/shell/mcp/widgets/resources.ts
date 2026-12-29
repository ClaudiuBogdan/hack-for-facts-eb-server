/**
 * Kernel-owned MCP App widget resources (SEP-1865).
 *
 * Each `ui://` resource is a self-contained HTML document generated from
 * `widgets/src/` by `pnpm widgets:build`. Tools opt in by declaring
 * `ui: { resourceUri }` (see `KernelMcpToolUi`); hosts without MCP Apps
 * support ignore the metadata and fall back to the text content.
 */

import { entitySearchWidgetHtml, entitySearchWidgetUri } from './entity-search.gen.js';
import { entitySnapshotWidgetHtml, entitySnapshotWidgetUri } from './entity-snapshot.gen.js';

import type { KernelMcpResource } from '../types.js';

/**
 * Content-hashed by the build (hosts treat the URI as a cache key — a changed
 * widget must change its URI to invalidate host caches).
 */
export const ENTITY_SEARCH_WIDGET_URI = entitySearchWidgetUri;
export const ENTITY_SNAPSHOT_WIDGET_URI = entitySnapshotWidgetUri;

/**
 * Widgets draw their own border, so
 * hosts should not add another frame around the iframe.
 */
export const widgetMetadata = (description: string, clientBaseUrl: string) => ({
  ui: {
    prefersBorder: false,
    csp: { connectDomains: [], resourceDomains: [] },
  },
  // These self-contained views need no stable sandbox. Claude rejects a site URL
  // in ui.domain. Keep the public link origin in ChatGPT's namespaced metadata.
  'openai/widgetDomain': new URL(clientBaseUrl).origin,
  'openai/ui': { availableDisplayModes: ['inline'] },
  'openai/widgetDescription': description,
});

/** A source contributes the immutable HTML and its own public description. */
export const appResource = (
  clientBaseUrl: string,
  app: Pick<KernelMcpResource, 'uri' | 'text' | 'name'> & { title: string; description: string }
): KernelMcpResource => ({ ...app, meta: widgetMetadata(app.description, clientBaseUrl) });

export const makeKernelMcpResources = (
  clientBaseUrl = 'https://transparenta.eu'
): readonly KernelMcpResource[] => [
  {
    name: 'entity-search-widget',
    uri: ENTITY_SEARCH_WIDGET_URI,
    previousUris: [
      'ui://transparenta/entity-search.304ef05861e1.html',
      'ui://transparenta/entity-search.53815a23bf40.html',
      'ui://transparenta/entity-search.115e086e845f.html',
    ],
    title: 'Căutare entități — Transparenta.eu',
    description: 'Interactive result list for the search_entities tool.',
    meta: widgetMetadata(
      'Shows the returned search results with identifiers, source coverage and links to individual records.',
      clientBaseUrl
    ),
    text: entitySearchWidgetHtml,
  },
  {
    name: 'entity-snapshot-widget',
    uri: ENTITY_SNAPSHOT_WIDGET_URI,
    previousUris: [
      'ui://transparenta/entity-snapshot.5e8ac73ab93a.html',
      'ui://transparenta/entity-snapshot.5fbd08633c62.html',
      'ui://transparenta/entity-snapshot.17f45419cdd3.html',
      'ui://transparenta/entity-snapshot.98fdcb08e17e.html',
    ],
    title: 'Profil entitate — Transparenta.eu',
    description: 'Entity card for the get_entity_snapshot tool.',
    meta: widgetMetadata(
      'Shows the entity identity, inbound and outbound money flows, one figure per kind of money, and reported sources.',
      clientBaseUrl
    ),
    text: entitySnapshotWidgetHtml,
  },
];
