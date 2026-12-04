/**
 * MCP tool display titles: every tool registered through the kernel server lists a title in
 * `tools/list` — its curated one when declared, else a default derived from its stable name —
 * at the top level and as `annotations.title`, while the name, read-only hints and widget
 * metadata are unchanged.
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createMcpHttpDispatcher } from '@/modules/shared/shell/mcp/http-dispatch.js';
import { createKernelMcpServer } from '@/modules/shared/shell/mcp/server.js';
import { defaultToolTitle, toolTitle } from '@/modules/shared/shell/mcp/tool-title.js';
import { ENTITY_SEARCH_WIDGET_URI } from '@/modules/shared/shell/mcp/widgets/resources.js';

import type { KernelMcpTool } from '@/modules/shared/shell/mcp/types.js';

const tool = (name: string, extra: Partial<KernelMcpTool> = {}): KernelMcpTool => ({
  name,
  description: `fixture ${name}`,
  inputShape: { query: z.string() },
  handler: () => Promise.resolve({ ok: true, kind: 'fixture' }),
  ...extra,
});

describe('defaultToolTitle', () => {
  it.each([
    ['resolve_entity', 'Resolve Entity'],
    ['get_budget_entity_snapshot', 'Get Budget Entity Snapshot'],
    ['search_reference_public_entities', 'Search Reference Public Entities'],
    ['get_pnrr_project', 'Get PNRR Project'],
    ['get_ins_territory_snapshot', 'Get INS Territory Snapshot'],
    ['get_ngo_registry_profile', 'Get NGO Registry Profile'],
    ['list_reference_uats', 'List Reference UATs'],
    ['count_mo_publications_by_issuer', 'Count Monitorul Oficial Publications by Issuer'],
    ['list_procurement_da_purchases', 'List Procurement Direct Acquisition Purchases'],
    ['list_primarii_entities', 'List City Hall Entities'],
    ['get_judicial_decision_by_source', 'Get Judicial Decision by Source'],
  ])('%s → %s', (name, title) => {
    expect(defaultToolTitle(name)).toBe(title);
  });

  it('reads a constructor-like segment as text, not as an inherited object property', () => {
    expect(defaultToolTitle('get_constructor_profile')).toBe('Get Constructor Profile');
  });

  it('keeps a curated title and replaces a blank one', () => {
    expect(toolTitle({ name: 'search_entities', title: 'Căutare entități' })).toBe(
      'Căutare entități'
    );
    expect(toolTitle({ name: 'resolve_entity', title: '  ' })).toBe('Resolve Entity');
    expect(toolTitle({ name: 'resolve_entity' })).toBe('Resolve Entity');
  });
});

describe('kernel MCP tools/list titles', () => {
  it('lists the title at the top level and in annotations, keeping names, hints and widget metadata', async () => {
    const tools = [
      tool('search_entities', {
        title: 'Căutare entități',
        ui: { resourceUri: ENTITY_SEARCH_WIDGET_URI },
      }),
      tool('resolve_entity'),
      tool('list_procurement_da_purchases'),
    ];
    const dispatcher = createMcpHttpDispatcher(() => createKernelMcpServer(tools));
    try {
      const res = await dispatcher.dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(res?.error).toBeUndefined();
      const listed = (res?.result as { tools: Record<string, unknown>[] }).tools;
      expect(listed.map((t) => t['name'])).toEqual(tools.map((t) => t.name));
      expect(listed.map((t) => t['title'])).toEqual([
        'Căutare entități',
        'Resolve Entity',
        'List Procurement Direct Acquisition Purchases',
      ]);
      for (const listedTool of listed) {
        // The same display title rides in annotations.title (directory scanners read it there).
        expect(listedTool['annotations']).toEqual({
          title: listedTool['title'],
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: false,
        });
      }
      expect((listed[0]?.['_meta'] as Record<string, unknown>)['openai/outputTemplate']).toBe(
        ENTITY_SEARCH_WIDGET_URI
      );
      expect(listed[1]?.['_meta']).toBeUndefined();
    } finally {
      await dispatcher.close();
    }
  });
});
