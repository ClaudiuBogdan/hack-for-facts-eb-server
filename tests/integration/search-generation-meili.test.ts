import { describe, expect, it } from 'vitest';

import { buildEntitiesFilter } from '@/modules/shared/core/filters/meili-array.js';
import { projectedCompanyValues } from '@/modules/shared/core/projected-company-values.js';
import { readGenerationControl } from '@/modules/shared/core/search-generation.js';
import { SEARCH_ENTITY_DOC_TYPES } from '@/modules/shared/core/types.js';
import { makeMeiliClient } from '@/modules/shared/shell/clients/meili-client.js';

import fixture from '../fixtures/palette-generation.json' with { type: 'json' };

// Run only on a fresh, disposable loopback instance. Refuse an existing index.
// The harness owns the instance and destroys it (including its keys) on exit.
const host = process.env['TEST_PALETTE_MEILI_URL'];
const master = process.env['TEST_PALETTE_MEILI_MASTER'];
describe.skipIf(host === undefined || host === '')(
  'generation search with only search permission on entities',
  () => {
    it('witnesses October and current generations without exposing the marker', async () => {
      if (
        host === undefined ||
        !/^http:\/\/127\.0\.0\.1:[0-9]+$/u.test(host) ||
        master === undefined ||
        master === ''
      ) {
        throw new Error('Expected a disposable loopback Meilisearch and test master');
      }
      const admin = async (path: string, method: string, body?: unknown) => {
        const response = await fetch(host + path, {
          method,
          redirect: 'error',
          headers: { Authorization: `Bearer ${master}`, 'Content-Type': 'application/json' },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        });
        expect(response.ok).toBe(true);
        return (await response.json()) as Record<string, unknown>;
      };
      const write = async (path: string, method: string, body: unknown) => {
        const task = await admin(path, method, body);
        for (let attempt = 0; attempt < 100; attempt++) {
          const state = await admin('/tasks/' + String(task['taskUid']), 'GET');
          if (state['status'] === 'succeeded') return;
          if (state['status'] === 'failed') throw new Error('Fixture task failed');
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error('Fixture task timed out');
      };

      await write('/indexes', 'POST', { uid: 'entities', primaryKey: 'id' });
      await write('/indexes/entities/settings', 'PATCH', fixture.settings);
      const scope = { actions: ['search'], indexes: ['entities'], expiresAt: null };
      const created = await admin('/keys', 'POST', scope);
      expect(created['actions']).toEqual(scope.actions);
      expect(created['indexes']).toEqual(scope.indexes);
      const apiKey = created['key'];
      if (typeof apiKey !== 'string') throw new Error('Missing test credential');
      const client = makeMeiliClient({ host, apiKey });
      // Projection of the same synthetic rows with the October writer
      // (8eb6ef9cdb8c101bfe228da3e1e6d656a21c4a7f) yielded identical
      // settings and documents. Only the generated index name differs.
      for (const control of [
        { ...fixture.control, generation_id: 'entities_build_test_oct' },
        fixture.control,
      ]) {
        await write('/indexes/entities/documents', 'POST', [...fixture.documents, control]);
        const denied = await fetch(`${host}/indexes/entities/documents/${control.id}`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        });
        expect(denied.status).toBe(403);
        expect((await client.readGenerationControl?.('entities'))?._unsafeUnwrap()).toStrictEqual(
          control
        );
        expect(await readGenerationControl(client, 'entities')).toMatchObject({
          state: 'valid',
          control: { generationId: control.generation_id },
        });
        const page = (
          await client.searchEntities('', 'entities', {
            filter: buildEntitiesFilter({ docTypes: SEARCH_ENTITY_DOC_TYPES }),
            facets: ['doc_type'],
            limit: 50,
          })
        )._unsafeUnwrap();
        expect(page.hits.map((hit) => hit.id).sort()).toEqual(
          fixture.documents
            .filter((doc) => doc.privacy_class === 'public')
            .map((doc) => doc.id)
            .sort()
        );
        expect(JSON.stringify(page)).not.toContain(control.id);
        expect(page.hits.find((hit) => hit.docKey === 'registry:102/A/2026')).toMatchObject({
          cuis: [],
          ngoRegistryNumber: '102/A/2026',
          ngoRegistryStatus: 'Radiat',
          ngoSourceSnapshotId: 'test-ngo',
        });
        expect(page.hits.find((hit) => hit.docKey === '46')).toMatchObject({
          cuis: ['46'],
          ngoIdentityMethod: 'document_registration_bridge',
          ngoRegistryNumber: '101/A/2026',
        });
        const companies = page.hits.filter((hit) => hit.roles?.includes('company') === true);
        expect(companies).toHaveLength(control.company_count);
        for (const hit of companies) {
          expect(projectedCompanyValues(hit)).toMatchObject({
            registryState: hit.docKey === '42' ? 'in_edition' : 'not_in_edition',
          });
        }
        expect(page.hits.find((hit) => hit.docKey === '42')).toMatchObject({
          cuis: ['42'],
          roles: ['company'],
          attrs: { identifier_exact: '42' },
        });
      }
    }, 30000);
  }
);
