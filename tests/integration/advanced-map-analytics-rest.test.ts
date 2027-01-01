import fastifyLib, { type FastifyInstance } from 'fastify';
import { err, ok } from 'neverthrow';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNotFoundError } from '@/modules/advanced-map-analytics/core/errors.js';
import {
  createInvalidInputError as createGroupedSeriesInvalidInputError,
  createNotFoundError as createGroupedSeriesNotFoundError,
  createProviderError as createGroupedSeriesProviderError,
} from '@/modules/advanced-map-analytics/grouped-series/core/errors.js';
import { makeNativeMapSeriesProvider } from '@/modules/advanced-map-analytics/grouped-series/shell/providers/native-map-series-provider.js';
import { makeAdvancedMapAnalyticsRoutes } from '@/modules/advanced-map-analytics/shell/rest/routes.js';
import { createTestAuthProvider, makeAuthMiddleware } from '@/modules/auth/index.js';

import { makeFakeRepo as makeFakeInsRepo } from '../fixtures/ins-native/fake-repo.js';

import type {
  AdvancedMapAnalyticsRepository,
  AppendSnapshotParams,
  CreateMapParams,
  UpdateMapParams,
} from '@/modules/advanced-map-analytics/core/ports.js';
import type {
  AdvancedMapAnalyticsMap,
  AdvancedMapAnalyticsPublicView,
  AdvancedMapAnalyticsSnapshotDetail,
  AdvancedMapAnalyticsSnapshotSummary,
} from '@/modules/advanced-map-analytics/core/types.js';
import type { GroupedSeriesProvider } from '@/modules/advanced-map-analytics/grouped-series/core/ports.js';
import type { AdvancedMapDatasetRepository } from '@/modules/advanced-map-datasets/index.js';

type InMemoryMapRecord = AdvancedMapAnalyticsMap;
type InMemorySnapshotRecord = AdvancedMapAnalyticsSnapshotDetail;

class InMemoryAdvancedMapAnalyticsRepo implements AdvancedMapAnalyticsRepository {
  private maps = new Map<string, InMemoryMapRecord>();
  private snapshots = new Map<string, InMemorySnapshotRecord[]>();
  private deletedMapIds = new Set<string>();
  private failIncrementPublicViewCount = false;

  setFailIncrementPublicViewCount(value: boolean) {
    this.failIncrementPublicViewCount = value;
  }

  async createMap(input: CreateMapParams) {
    const now = new Date('2026-03-01T10:00:00.000Z');
    const record: InMemoryMapRecord = {
      mapId: input.mapId,
      userId: input.userId,
      title: input.title,
      description: input.description,
      visibility: input.visibility,
      publicId: input.publicId,
      lastSnapshotId: null,
      lastSnapshot: null,
      snapshotCount: 0,
      viewCount: 0,
      createdAt: now,
      updatedAt: now,
    };

    this.maps.set(record.mapId, record);
    this.snapshots.set(record.mapId, []);
    this.deletedMapIds.delete(record.mapId);

    return ok(record);
  }

  async getMapForUser(mapId: string, userId: string) {
    if (this.deletedMapIds.has(mapId)) {
      return ok(null);
    }

    const map = this.maps.get(mapId);
    if (map?.userId !== userId) {
      return ok(null);
    }

    return ok(map);
  }

  async listMapsForUser(userId: string) {
    return ok(
      Array.from(this.maps.values()).filter(
        (map) => map.userId === userId && !this.deletedMapIds.has(map.mapId)
      )
    );
  }

  async updateMap(input: UpdateMapParams) {
    if (this.deletedMapIds.has(input.mapId)) {
      return ok(null);
    }

    const map = this.maps.get(input.mapId);
    if (map?.userId !== input.userId) {
      return ok(null);
    }

    const updated: InMemoryMapRecord = {
      ...map,
      title: input.title,
      description: input.description,
      visibility: input.visibility,
      publicId: input.publicId,
      updatedAt: new Date('2026-03-01T10:00:00.000Z'),
    };

    this.maps.set(updated.mapId, updated);
    return ok(updated);
  }

  async appendSnapshot(input: AppendSnapshotParams) {
    if (this.deletedMapIds.has(input.mapId)) {
      return err(createNotFoundError('Map not found'));
    }

    const map = this.maps.get(input.mapId);

    if (map?.userId !== input.userId) {
      return err(createNotFoundError('Map not found'));
    }

    const snapshot: InMemorySnapshotRecord = {
      snapshotId: input.snapshotId,
      mapId: input.mapId,
      createdAt: new Date('2026-03-01T11:00:00.000Z'),
      title: input.snapshotTitle,
      description: input.snapshotDescription,
      snapshot: input.snapshotDocument,
    };

    const current = this.snapshots.get(input.mapId) ?? [];
    const nextSnapshots = [snapshot, ...current];
    this.snapshots.set(input.mapId, nextSnapshots);

    const updatedMap: InMemoryMapRecord = {
      ...map,
      title: input.nextMapTitle,
      description: input.nextMapDescription,
      visibility: input.nextVisibility,
      publicId: input.nextPublicId,
      lastSnapshotId: input.snapshotId,
      lastSnapshot: input.snapshotDocument,
      snapshotCount: map.snapshotCount + 1,
      updatedAt: new Date('2026-03-01T11:00:00.000Z'),
    };

    this.maps.set(input.mapId, updatedMap);

    return ok({
      map: updatedMap,
      snapshot,
    });
  }

  async listSnapshotsForMap(mapId: string) {
    const snapshots = this.snapshots.get(mapId) ?? [];

    const list: AdvancedMapAnalyticsSnapshotSummary[] = snapshots.map((snapshot) => ({
      snapshotId: snapshot.snapshotId,
      mapId: snapshot.mapId,
      createdAt: snapshot.createdAt,
      title: snapshot.title,
      description: snapshot.description,
    }));

    return ok(list);
  }

  async getSnapshotById(mapId: string, snapshotId: string) {
    const snapshots = this.snapshots.get(mapId) ?? [];
    const snapshot = snapshots.find((item) => item.snapshotId === snapshotId) ?? null;
    return ok(snapshot);
  }

  async getPublicViewByPublicId(publicId: string) {
    const map = Array.from(this.maps.values()).find(
      (item) =>
        item.publicId === publicId &&
        item.visibility === 'public' &&
        item.lastSnapshot !== null &&
        !this.deletedMapIds.has(item.mapId)
    );

    if (map?.publicId == null || map?.lastSnapshotId == null || map?.lastSnapshot == null) {
      return ok(null);
    }

    const view: AdvancedMapAnalyticsPublicView = {
      mapId: map.mapId,
      publicId: map.publicId,
      title: map.title,
      description: map.description,
      snapshotId: map.lastSnapshotId,
      snapshot: map.lastSnapshot,
      updatedAt: map.updatedAt,
    };

    return ok(view);
  }

  async softDeleteMap(mapId: string, userId: string, _allowPublicWrite: boolean) {
    const map = this.maps.get(mapId);
    if (map?.userId !== userId || this.deletedMapIds.has(mapId)) {
      return ok(false);
    }

    this.deletedMapIds.add(mapId);
    this.maps.set(mapId, {
      ...map,
      updatedAt: new Date('2026-03-01T12:00:00.000Z'),
    });
    return ok(true);
  }

  async incrementPublicViewCount(mapId: string) {
    if (this.failIncrementPublicViewCount) {
      throw new Error('Failed to increment public view count');
    }

    if (this.deletedMapIds.has(mapId)) {
      return ok(undefined);
    }

    const map = this.maps.get(mapId);
    if (map?.visibility !== 'public') {
      return ok(undefined);
    }

    const updatedMap: InMemoryMapRecord = {
      ...map,
      viewCount: map.viewCount + 1,
    };

    this.maps.set(mapId, updatedMap);
    return ok(undefined);
  }
}

function makeGroupedSeriesProvider(): GroupedSeriesProvider {
  return {
    fetchGroupedSeriesVectors: async (request) =>
      ok({
        sirutaUniverse: ['1001', '1002'],
        vectors: request.series.map((series, index) => ({
          seriesId: series.id,
          unit: 'RON',
          valuesBySirutaCode: new Map<string, number | undefined>([
            ['1001', index + 1],
            ['1002', (index + 1) * 2],
          ]),
        })),
        warnings: [],
      }),
  };
}

interface CreateTestAppOptions {
  failIncrementPublicViewCount?: boolean;
  datasetRepo?: AdvancedMapDatasetRepository;
  canWritePublic?: boolean;
  groupedSeriesProvider?: GroupedSeriesProvider;
  logStream?: { write: (line: string) => void };
}

const createTestApp = async (options: CreateTestAppOptions = {}) => {
  const testAuth = createTestAuthProvider();
  const app = fastifyLib({
    logger: options.logStream === undefined ? false : { level: 'warn', stream: options.logStream },
  });
  const publicWritePermissionChecker = {
    canWrite: vi.fn(async () => options.canWritePublic ?? true),
  };

  app.setErrorHandler((err, _request, reply) => {
    const error = err as { statusCode?: number; name?: string; message?: string };
    const statusCode = typeof error.statusCode === 'number' ? error.statusCode : 500;

    void reply.status(statusCode).send({
      ok: false,
      error: error.name ?? 'Error',
      message: error.message ?? 'An error occurred',
    });
  });

  app.addHook('preHandler', makeAuthMiddleware({ authProvider: testAuth.provider }));

  const repo = new InMemoryAdvancedMapAnalyticsRepo();
  repo.setFailIncrementPublicViewCount(options.failIncrementPublicViewCount ?? false);
  let mapIdCounter = 0;
  let snapshotIdCounter = 0;

  await app.register(
    makeAdvancedMapAnalyticsRoutes({
      repo,
      ...(options.datasetRepo !== undefined ? { datasetRepo: options.datasetRepo } : {}),
      groupedSeriesProvider: options.groupedSeriesProvider ?? makeGroupedSeriesProvider(),
      idGenerator: {
        generateMapId: () => {
          mapIdCounter += 1;
          return `map_${String(mapIdCounter)}`;
        },
        generateSnapshotId: () => {
          snapshotIdCounter += 1;
          return `snap_${String(snapshotIdCounter)}`;
        },
        generatePublicId: () => 'public_1',
      },
      publicWritePermissionChecker,
      now: () => new Date('2026-03-01T11:00:00.000Z'),
    })
  );

  await app.ready();

  return {
    app,
    testAuth,
    repo,
    publicWritePermissionChecker,
  };
};

describe('Advanced Map Analytics REST API', () => {
  let app: FastifyInstance;
  let testAuth: ReturnType<typeof createTestAuthProvider>;
  let repo: InMemoryAdvancedMapAnalyticsRepo;
  let publicWritePermissionChecker: { canWrite: ReturnType<typeof vi.fn> };

  afterAll(async () => {
    if (app !== undefined) {
      await app.close();
    }
  });

  beforeEach(async () => {
    if (app !== undefined) {
      await app.close();
    }

    const setup = await createTestApp();
    app = setup.app;
    testAuth = setup.testAuth;
    repo = setup.repo;
    publicWritePermissionChecker = setup.publicWritePermissionChecker;
  });

  it('rejects private uploaded datasets when saving a snapshot on an already-public map', async () => {
    const datasetRepo: AdvancedMapDatasetRepository = {
      createDataset: async () => {
        throw new Error('Not implemented');
      },
      getDatasetForUser: async () => {
        throw new Error('Not implemented');
      },
      listDatasetsForUser: async () => {
        throw new Error('Not implemented');
      },
      updateDatasetMetadata: async () => {
        throw new Error('Not implemented');
      },
      replaceDatasetRows: async () => {
        throw new Error('Not implemented');
      },
      softDeleteDataset: async () => {
        throw new Error('Not implemented');
      },
      listPublicDatasets: async () => {
        throw new Error('Not implemented');
      },
      getPublicDatasetByPublicId: async () => {
        throw new Error('Not implemented');
      },
      getShareableDatasetHeadById: async () =>
        ok({
          id: '00000000-0000-4000-8000-000000000001',
          publicId: '11111111-1111-4111-8111-111111111111',
          userId: 'user_test_1',
          title: 'Public dataset',
          description: null,
          markdown: null,
          unit: 'RON',
          visibility: 'public',
          rowCount: 1,
          replacedAt: null,
          createdAt: new Date('2026-03-01T10:00:00.000Z'),
          updatedAt: new Date('2026-03-01T10:00:00.000Z'),
        }),
      getAccessibleDatasetHead: async () =>
        ok({
          id: '00000000-0000-4000-8000-000000000001',
          publicId: '11111111-1111-4111-8111-111111111111',
          userId: 'user_test_1',
          title: 'Private dataset',
          description: null,
          markdown: null,
          unit: 'RON',
          visibility: 'private',
          rowCount: 0,
          replacedAt: null,
          createdAt: new Date('2026-03-01T10:00:00.000Z'),
          updatedAt: new Date('2026-03-01T10:00:00.000Z'),
        }),
      getAccessibleDataset: async () =>
        ok({
          id: '00000000-0000-4000-8000-000000000001',
          publicId: '11111111-1111-4111-8111-111111111111',
          userId: 'user_1',
          title: 'Private dataset',
          description: null,
          markdown: null,
          unit: 'RON',
          visibility: 'private',
          rowCount: 1,
          replacedAt: null,
          createdAt: new Date('2026-03-01T10:00:00.000Z'),
          updatedAt: new Date('2026-03-01T10:00:00.000Z'),
          rows: [{ sirutaCode: '1001', valueNumber: '1', valueJson: null }],
        }),
      listDatasetRows: async () => ok([{ sirutaCode: '1001', valueNumber: '1', valueJson: null }]),
      listReferencingMaps: async () => ok([]),
      listPublicReferencingMaps: async () => ok([]),
    };

    if (app !== undefined) {
      await app.close();
    }

    const setup = await createTestApp({ datasetRepo });
    app = setup.app;
    testAuth = setup.testAuth;
    repo = setup.repo;

    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Public uploaded dataset map',
        visibility: 'public',
      },
    });

    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;

    const saveSnapshotResponse = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Private dataset snapshot',
        state: {
          series: [
            {
              id: 'uploaded_1',
              type: 'uploaded-map-dataset',
              datasetId: '00000000-0000-4000-8000-000000000001',
            },
          ],
        },
      },
    });

    expect(saveSnapshotResponse.statusCode).toBe(400);
    expect(saveSnapshotResponse.json<{ message: string }>().message).toContain(
      'Public maps can reference only unlisted or public uploaded datasets'
    );
  });

  it('accepts uploaded dataset series with persisted UI metadata when saving a snapshot', async () => {
    const datasetRepo: AdvancedMapDatasetRepository = {
      createDataset: async () => {
        throw new Error('Not implemented');
      },
      getDatasetForUser: async () => {
        throw new Error('Not implemented');
      },
      listDatasetsForUser: async () => {
        throw new Error('Not implemented');
      },
      updateDatasetMetadata: async () => {
        throw new Error('Not implemented');
      },
      replaceDatasetRows: async () => {
        throw new Error('Not implemented');
      },
      softDeleteDataset: async () => {
        throw new Error('Not implemented');
      },
      listPublicDatasets: async () => {
        throw new Error('Not implemented');
      },
      getPublicDatasetByPublicId: async () => {
        throw new Error('Not implemented');
      },
      getShareableDatasetHeadById: async () =>
        ok({
          id: '00000000-0000-4000-8000-000000000001',
          publicId: '11111111-1111-4111-8111-111111111111',
          userId: 'user_test_1',
          title: 'Uploaded dataset',
          description: null,
          markdown: null,
          unit: 'RON',
          visibility: 'public',
          rowCount: 1,
          replacedAt: null,
          createdAt: new Date('2026-03-01T10:00:00.000Z'),
          updatedAt: new Date('2026-03-01T10:00:00.000Z'),
        }),
      getAccessibleDatasetHead: async () =>
        ok({
          id: '00000000-0000-4000-8000-000000000001',
          publicId: '11111111-1111-4111-8111-111111111111',
          userId: 'user_test_1',
          title: 'Uploaded dataset',
          description: null,
          markdown: null,
          unit: 'RON',
          visibility: 'public',
          rowCount: 1,
          replacedAt: null,
          createdAt: new Date('2026-03-01T10:00:00.000Z'),
          updatedAt: new Date('2026-03-01T10:00:00.000Z'),
        }),
      getAccessibleDataset: async () =>
        ok({
          id: '00000000-0000-4000-8000-000000000001',
          publicId: '11111111-1111-4111-8111-111111111111',
          userId: 'user_test_1',
          title: 'Uploaded dataset',
          description: null,
          markdown: null,
          unit: 'RON',
          visibility: 'public',
          rowCount: 1,
          replacedAt: null,
          createdAt: new Date('2026-03-01T10:00:00.000Z'),
          updatedAt: new Date('2026-03-01T10:00:00.000Z'),
          rows: [{ sirutaCode: '1001', valueNumber: '1', valueJson: null }],
        }),
      listDatasetRows: async () => ok([{ sirutaCode: '1001', valueNumber: '1', valueJson: null }]),
      listReferencingMaps: async () => ok([]),
      listPublicReferencingMaps: async () => ok([]),
    };

    if (app !== undefined) {
      await app.close();
    }

    const setup = await createTestApp({ datasetRepo });
    app = setup.app;
    testAuth = setup.testAuth;
    repo = setup.repo;

    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Uploaded dataset map',
      },
    });

    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;

    const saveSnapshotResponse = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Snapshot with uploaded dataset metadata',
        state: {
          series: [
            {
              id: 'uploaded_1',
              type: 'uploaded-map-dataset',
              enabled: true,
              label: 'Uploaded dataset',
              unit: '',
              datasetId: '00000000-0000-4000-8000-000000000001',
              config: {
                showDataLabels: false,
                color: '#2563eb',
              },
              createdAt: '2026-04-09T22:21:54.872Z',
              updatedAt: '2026-04-10T07:17:55.155Z',
            },
          ],
        },
      },
    });

    expect(saveSnapshotResponse.statusCode).toBe(201);
  });

  it('keeps datasetPublicId references readable for shared datasets on owner map reads', async () => {
    const datasetRepo: AdvancedMapDatasetRepository = {
      createDataset: async () => {
        throw new Error('Not implemented');
      },
      getDatasetForUser: async () => {
        throw new Error('Not implemented');
      },
      listDatasetsForUser: async () => {
        throw new Error('Not implemented');
      },
      updateDatasetMetadata: async () => {
        throw new Error('Not implemented');
      },
      replaceDatasetRows: async () => {
        throw new Error('Not implemented');
      },
      softDeleteDataset: async () => {
        throw new Error('Not implemented');
      },
      listPublicDatasets: async () => {
        throw new Error('Not implemented');
      },
      getPublicDatasetByPublicId: async () => {
        throw new Error('Not implemented');
      },
      getShareableDatasetHeadById: async () => {
        throw new Error('Not implemented');
      },
      getAccessibleDatasetHead: async () => {
        throw new Error('Not implemented');
      },
      getAccessibleDataset: async (input) => {
        if (input.datasetPublicId !== '11111111-1111-4111-8111-111111111111') {
          return ok(null);
        }

        return ok({
          id: '00000000-0000-4000-8000-000000000001',
          publicId: '11111111-1111-4111-8111-111111111111',
          userId: 'user_test_2',
          title: 'Shared dataset',
          description: null,
          markdown: null,
          unit: 'RON',
          visibility: 'public',
          rowCount: 1,
          replacedAt: null,
          createdAt: new Date('2026-03-01T10:00:00.000Z'),
          updatedAt: new Date('2026-03-01T10:00:00.000Z'),
          rows: [{ sirutaCode: '1001', valueNumber: '1', valueJson: null }],
        });
      },
      listDatasetRows: async () => ok([{ sirutaCode: '1001', valueNumber: '1', valueJson: null }]),
      listReferencingMaps: async () => ok([]),
      listPublicReferencingMaps: async () => ok([]),
    };

    if (app !== undefined) {
      await app.close();
    }

    const setup = await createTestApp({
      datasetRepo,
      groupedSeriesProvider: {
        fetchGroupedSeriesVectors: async (request) => {
          const uploadedSeries = request.series[0] as Record<string, unknown> | undefined;
          if (uploadedSeries !== undefined && 'datasetId' in uploadedSeries) {
            return err(createNotFoundError('Uploaded map dataset not found'));
          }

          expect(uploadedSeries?.['datasetPublicId']).toBe('11111111-1111-4111-8111-111111111111');

          return ok({
            sirutaUniverse: ['1001'],
            vectors: request.series.map((series) => ({
              seriesId: series.id,
              valuesBySirutaCode: new Map([['1001', 1]]),
            })),
            warnings: [],
          });
        },
      },
    });
    app = setup.app;
    testAuth = setup.testAuth;
    repo = setup.repo;

    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Shared dataset map',
      },
    });

    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;

    const saveSnapshotResponse = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Shared dataset snapshot',
        state: {
          series: [
            {
              id: 'uploaded_1',
              type: 'uploaded-map-dataset',
              datasetPublicId: '11111111-1111-4111-8111-111111111111',
            },
          ],
        },
      },
    });

    expect(saveSnapshotResponse.statusCode).toBe(201);

    const mapResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
      },
    });

    expect(mapResponse.statusCode).toBe(200);
    const snapshotSeries = mapResponse.json<{
      data: {
        lastSnapshot: {
          state: {
            series: Record<string, unknown>[];
          };
        };
      };
    }>().data.lastSnapshot.state.series;

    expect(snapshotSeries[0]).not.toHaveProperty('datasetId');
    expect(snapshotSeries[0]?.['datasetPublicId']).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('accepts non-numeric uploaded datasets when saving a snapshot', async () => {
    const datasetRepo: AdvancedMapDatasetRepository = {
      createDataset: async () => {
        throw new Error('Not implemented');
      },
      getDatasetForUser: async () => {
        throw new Error('Not implemented');
      },
      listDatasetsForUser: async () => {
        throw new Error('Not implemented');
      },
      updateDatasetMetadata: async () => {
        throw new Error('Not implemented');
      },
      replaceDatasetRows: async () => {
        throw new Error('Not implemented');
      },
      softDeleteDataset: async () => {
        throw new Error('Not implemented');
      },
      listPublicDatasets: async () => {
        throw new Error('Not implemented');
      },
      getPublicDatasetByPublicId: async () => {
        throw new Error('Not implemented');
      },
      getShareableDatasetHeadById: async () =>
        ok({
          id: '00000000-0000-4000-8000-000000000001',
          publicId: '11111111-1111-4111-8111-111111111111',
          userId: 'user_test_1',
          title: 'Uploaded string dataset',
          description: null,
          markdown: null,
          unit: null,
          visibility: 'public',
          rowCount: 1,
          replacedAt: null,
          createdAt: new Date('2026-03-01T10:00:00.000Z'),
          updatedAt: new Date('2026-03-01T10:00:00.000Z'),
        }),
      getAccessibleDatasetHead: async () =>
        ok({
          id: '00000000-0000-4000-8000-000000000001',
          publicId: '11111111-1111-4111-8111-111111111111',
          userId: 'user_test_1',
          title: 'Uploaded string dataset',
          description: null,
          markdown: null,
          unit: null,
          visibility: 'public',
          rowCount: 1,
          replacedAt: null,
          createdAt: new Date('2026-03-01T10:00:00.000Z'),
          updatedAt: new Date('2026-03-01T10:00:00.000Z'),
        }),
      getAccessibleDataset: async () =>
        ok({
          id: '00000000-0000-4000-8000-000000000001',
          publicId: '11111111-1111-4111-8111-111111111111',
          userId: 'user_test_1',
          title: 'Uploaded string dataset',
          description: null,
          markdown: null,
          unit: null,
          visibility: 'public',
          rowCount: 1,
          replacedAt: null,
          createdAt: new Date('2026-03-01T10:00:00.000Z'),
          updatedAt: new Date('2026-03-01T10:00:00.000Z'),
          rows: [
            {
              sirutaCode: '1001',
              valueNumber: null,
              valueJson: {
                type: 'text',
                value: {
                  text: 'alpha',
                },
              },
            },
          ],
        }),
      listDatasetRows: async () =>
        ok([
          {
            sirutaCode: '1001',
            valueNumber: null,
            valueJson: {
              type: 'text',
              value: {
                text: 'alpha',
              },
            },
          },
        ]),
      listReferencingMaps: async () => ok([]),
      listPublicReferencingMaps: async () => ok([]),
    };

    if (app !== undefined) {
      await app.close();
    }

    const setup = await createTestApp({ datasetRepo });
    app = setup.app;
    testAuth = setup.testAuth;

    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Uploaded string dataset map',
      },
    });

    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;

    const saveSnapshotResponse = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Snapshot with string dataset',
        state: {
          series: [
            {
              id: 'uploaded_1',
              type: 'uploaded-map-dataset',
              datasetId: '00000000-0000-4000-8000-000000000001',
            },
          ],
        },
      },
    });

    expect(saveSnapshotResponse.statusCode).toBe(201);
  });

  it('publishes a snapshot whose remote series omit explicit ids', async () => {
    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Id-less grouped series map',
      },
    });

    expect(createMapResponse.statusCode).toBe(201);
    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;

    const saveSnapshotResponse = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Id-less grouped series snapshot',
        state: {
          series: [
            {
              type: 'line-items-aggregated-yearly',
              filter: {
                account_category: 'ch',
                report_type: 'Executie bugetara agregata la nivel de ordonator principal',
                report_period: {
                  type: 'YEAR',
                  selection: {
                    interval: {
                      start: '2025',
                      end: '2025',
                    },
                  },
                },
              },
            },
          ],
        },
      },
    });

    expect(saveSnapshotResponse.statusCode).toBe(201);

    const publishResponse = await app.inject({
      method: 'PATCH',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        visibility: 'public',
      },
    });

    expect(publishResponse.statusCode).toBe(200);

    const publicResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/advanced-map-analytics/public/public_1',
    });

    expect(publicResponse.statusCode).toBe(200);
    const publicBody = publicResponse.json<{
      data: {
        groupedSeriesData: {
          manifest: {
            series: { series_id: string }[];
          };
          payload: {
            data: string;
          };
        };
      };
    }>();

    expect(publicBody.data.groupedSeriesData.manifest.series.map((item) => item.series_id)).toEqual(
      ['series_1']
    );
    expect(
      publicBody.data.groupedSeriesData.payload.data.startsWith('siruta_code,series_1\n')
    ).toBe(true);
  });

  it('rejects snapshot saves when a series id uses a reserved system prefix', async () => {
    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Reserved prefix map',
      },
    });

    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;
    const saveSnapshotResponse = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Snapshot',
        state: {
          series: [
            {
              id: 'group_total',
              type: 'line-items-aggregated-yearly',
              filter: {
                account_category: 'ch',
                report_type: 'Executie bugetara agregata la nivel de ordonator principal',
                report_period: {
                  type: 'YEAR',
                  selection: {
                    interval: {
                      start: '2025',
                      end: '2025',
                    },
                  },
                },
              },
            },
          ],
        },
      },
    });

    expect(saveSnapshotResponse.statusCode).toBe(400);
    expect(saveSnapshotResponse.json<{ message: string }>().message).toContain('reserved prefix');
  });

  it('rejects publishing a map when the current snapshot has an invalid grouped-series id', async () => {
    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Publish invalid grouped-series map',
      },
    });

    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;
    const mapStore = (repo as unknown as { maps: Map<string, InMemoryMapRecord> }).maps;
    const currentMap = mapStore.get(mapId);

    expect(currentMap).toBeDefined();
    if (currentMap === undefined) {
      return;
    }

    mapStore.set(mapId, {
      ...currentMap,
      lastSnapshotId: 'snap_existing',
      snapshotCount: 1,
      lastSnapshot: {
        title: 'Stored snapshot',
        description: null,
        savedAt: '2026-03-01T10:30:00.000Z',
        state: {
          series: [
            {
              id: 'group_total',
              type: 'line-items-aggregated-yearly',
              filter: {
                account_category: 'ch',
                report_type: 'Executie bugetara agregata la nivel de ordonator principal',
                report_period: {
                  type: 'YEAR',
                  selection: {
                    interval: {
                      start: '2025',
                      end: '2025',
                    },
                  },
                },
              },
            },
          ],
        },
      },
    });

    const publishResponse = await app.inject({
      method: 'PATCH',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        visibility: 'public',
      },
    });

    expect(publishResponse.statusCode).toBe(400);
    expect(publishResponse.json<{ message: string }>().message).toContain('reserved prefix');
  });

  it('rewrites uploaded dataset snapshot references to datasetPublicId on public map reads', async () => {
    const seenSeries: Record<string, unknown>[][] = [];
    const datasetRepo: AdvancedMapDatasetRepository = {
      createDataset: async () => {
        throw new Error('Not implemented');
      },
      getDatasetForUser: async () => {
        throw new Error('Not implemented');
      },
      listDatasetsForUser: async () => {
        throw new Error('Not implemented');
      },
      updateDatasetMetadata: async () => {
        throw new Error('Not implemented');
      },
      replaceDatasetRows: async () => {
        throw new Error('Not implemented');
      },
      softDeleteDataset: async () => {
        throw new Error('Not implemented');
      },
      listPublicDatasets: async () => {
        throw new Error('Not implemented');
      },
      getPublicDatasetByPublicId: async () => {
        throw new Error('Not implemented');
      },
      getShareableDatasetHeadById: async () =>
        ok({
          id: '00000000-0000-4000-8000-000000000001',
          publicId: '11111111-1111-4111-8111-111111111111',
          userId: 'user_test_1',
          title: 'Public dataset',
          description: null,
          markdown: null,
          unit: 'RON',
          visibility: 'public',
          rowCount: 1,
          replacedAt: null,
          createdAt: new Date('2026-03-01T10:00:00.000Z'),
          updatedAt: new Date('2026-03-01T10:00:00.000Z'),
        }),
      getAccessibleDatasetHead: async () =>
        ok({
          id: '00000000-0000-4000-8000-000000000001',
          publicId: '11111111-1111-4111-8111-111111111111',
          userId: 'user_test_1',
          title: 'Public dataset',
          description: null,
          markdown: null,
          unit: 'RON',
          visibility: 'public',
          rowCount: 1,
          replacedAt: null,
          createdAt: new Date('2026-03-01T10:00:00.000Z'),
          updatedAt: new Date('2026-03-01T10:00:00.000Z'),
        }),
      getAccessibleDataset: async () =>
        ok({
          id: '00000000-0000-4000-8000-000000000001',
          publicId: '11111111-1111-4111-8111-111111111111',
          userId: 'user_test_1',
          title: 'Public dataset',
          description: null,
          markdown: null,
          unit: 'RON',
          visibility: 'public',
          rowCount: 1,
          replacedAt: null,
          createdAt: new Date('2026-03-01T10:00:00.000Z'),
          updatedAt: new Date('2026-03-01T10:00:00.000Z'),
          rows: [{ sirutaCode: '1001', valueNumber: '1', valueJson: null }],
        }),
      listDatasetRows: async () => ok([{ sirutaCode: '1001', valueNumber: '1', valueJson: null }]),
      listReferencingMaps: async () => ok([]),
      listPublicReferencingMaps: async () => ok([]),
    };

    if (app !== undefined) {
      await app.close();
    }

    const setup = await createTestApp({
      datasetRepo,
      groupedSeriesProvider: {
        fetchGroupedSeriesVectors: async (request) => {
          seenSeries.push(request.series as unknown as Record<string, unknown>[]);
          return ok({
            sirutaUniverse: ['1001'],
            vectors: request.series.map((series) => ({
              seriesId: series.id,
              valuesBySirutaCode: new Map([['1001', 1]]),
            })),
            warnings: [],
          });
        },
      },
    });
    app = setup.app;
    testAuth = setup.testAuth;
    repo = setup.repo;

    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Public uploaded map',
        visibility: 'public',
      },
    });

    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;

    const saveSnapshotResponse = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Uploaded snapshot',
        state: {
          series: [
            {
              id: 'uploaded_1',
              type: 'uploaded-map-dataset',
              datasetId: '00000000-0000-4000-8000-000000000001',
            },
          ],
        },
        mapPatch: {
          visibility: 'public',
        },
      },
    });

    expect(saveSnapshotResponse.statusCode).toBe(201);

    const publicResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/advanced-map-analytics/public/public_1',
    });

    expect(publicResponse.statusCode).toBe(200);
    expect(seenSeries).toHaveLength(1);
    expect(seenSeries[0]?.[0]).not.toHaveProperty('datasetId');
    expect(seenSeries[0]?.[0]?.['datasetPublicId']).toBe('11111111-1111-4111-8111-111111111111');
    const snapshotSeries = publicResponse.json<{
      data: {
        snapshot: {
          state: {
            series: Record<string, unknown>[];
          };
        };
      };
    }>().data.snapshot.state.series;

    expect(snapshotSeries[0]).not.toHaveProperty('datasetId');
    expect(snapshotSeries[0]?.['datasetPublicId']).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('preserves stored grouped-series order when rebuilding bundled map data', async () => {
    const seenSeriesIds: string[][] = [];

    if (app !== undefined) {
      await app.close();
    }

    const setup = await createTestApp({
      groupedSeriesProvider: {
        fetchGroupedSeriesVectors: async (request) => {
          seenSeriesIds.push(request.series.map((series) => series.id));
          return ok({
            sirutaUniverse: ['1001'],
            vectors: request.series.map((series, index) => ({
              seriesId: series.id,
              valuesBySirutaCode: new Map([['1001', index + 1]]),
            })),
            warnings: [],
          });
        },
      },
    });
    app = setup.app;
    testAuth = setup.testAuth;

    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Ordered grouped series map',
      },
    });

    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;

    const saveSnapshotResponse = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Ordered snapshot',
        state: {
          series: [
            {
              id: 'z_series',
              type: 'line-items-aggregated-yearly',
              filter: {
                account_category: 'ch',
                report_type: 'Executie bugetara agregata la nivel de ordonator principal',
                report_period: {
                  type: 'YEAR',
                  selection: {
                    interval: {
                      start: '2025',
                      end: '2025',
                    },
                  },
                },
              },
            },
            {
              id: 'a_series',
              type: 'line-items-aggregated-yearly',
              filter: {
                account_category: 'ch',
                report_type: 'Executie bugetara agregata la nivel de ordonator principal',
                report_period: {
                  type: 'YEAR',
                  selection: {
                    interval: {
                      start: '2025',
                      end: '2025',
                    },
                  },
                },
              },
            },
          ],
        },
      },
    });

    expect(saveSnapshotResponse.statusCode).toBe(201);

    const mapResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
      },
    });

    expect(mapResponse.statusCode).toBe(200);
    expect(seenSeriesIds).toEqual([['z_series', 'a_series']]);
    expect(
      mapResponse.json<{
        data: {
          groupedSeriesData: {
            payload: {
              data: string;
            };
          };
        };
      }>().data.groupedSeriesData.payload.data
    ).toContain('siruta_code,z_series,a_series');
  });

  it('returns 401 when unauthenticated', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        'content-type': 'application/json',
      },
      payload: {
        title: 'No auth',
      },
    });

    expect(response.statusCode).toBe(401);
  });

  it('requires public-write permission for public map create', async () => {
    await app.close();
    const setup = await createTestApp({ canWritePublic: false });
    app = setup.app;
    testAuth = setup.testAuth;
    repo = setup.repo;
    publicWritePermissionChecker = setup.publicWritePermissionChecker;

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Public map',
        visibility: 'public',
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json<{ message: string }>().message).toBe(
      'You do not have permission to manage public advanced maps'
    );
    expect(publicWritePermissionChecker.canWrite).toHaveBeenCalledOnce();
  });

  it('requires public-write permission when promoting a map to public', async () => {
    await app.close();
    const setup = await createTestApp({ canWritePublic: false });
    app = setup.app;
    testAuth = setup.testAuth;
    repo = setup.repo;
    publicWritePermissionChecker = setup.publicWritePermissionChecker;

    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Private map',
      },
    });

    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        visibility: 'public',
      },
    });

    expect(response.statusCode).toBe(403);
    expect(publicWritePermissionChecker.canWrite).toHaveBeenCalledOnce();
  });

  it('requires public-write permission when publishing a snapshot to a public map', async () => {
    await app.close();
    const setup = await createTestApp({ canWritePublic: false });
    app = setup.app;
    testAuth = setup.testAuth;
    repo = setup.repo;
    publicWritePermissionChecker = setup.publicWritePermissionChecker;

    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Private map',
      },
    });

    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Publish snapshot',
        state: {
          bins: [1],
        },
        mapPatch: {
          visibility: 'public',
        },
      },
    });

    expect(response.statusCode).toBe(403);
    expect(publicWritePermissionChecker.canWrite).toHaveBeenCalledOnce();
  });

  it('requires public-write permission when editing an already-public map snapshot', async () => {
    await app.close();
    const setup = await createTestApp({ canWritePublic: true });
    app = setup.app;
    testAuth = setup.testAuth;
    repo = setup.repo;
    publicWritePermissionChecker = setup.publicWritePermissionChecker;

    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Public map',
        visibility: 'public',
      },
    });

    expect(createMapResponse.statusCode).toBe(201);
    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;
    publicWritePermissionChecker.canWrite.mockResolvedValue(false);

    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Edit public snapshot',
        state: {
          bins: [2],
        },
      },
    });

    expect(response.statusCode).toBe(403);
    expect(publicWritePermissionChecker.canWrite).toHaveBeenCalledTimes(2);
  });

  it('requires public-write permission when saving a snapshot that downgrades a current public map', async () => {
    await app.close();
    const setup = await createTestApp({ canWritePublic: true });
    app = setup.app;
    testAuth = setup.testAuth;
    repo = setup.repo;
    publicWritePermissionChecker = setup.publicWritePermissionChecker;

    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Public map',
        visibility: 'public',
      },
    });

    expect(createMapResponse.statusCode).toBe(201);
    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;
    publicWritePermissionChecker.canWrite.mockResolvedValue(false);

    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Downgrade snapshot',
        state: {
          bins: [2],
        },
        mapPatch: {
          visibility: 'private',
        },
      },
    });

    expect(response.statusCode).toBe(403);
    expect(publicWritePermissionChecker.canWrite).toHaveBeenCalledTimes(2);
  });

  it('requires public-write permission when deleting a public map', async () => {
    await app.close();
    const setup = await createTestApp({ canWritePublic: true });
    app = setup.app;
    testAuth = setup.testAuth;
    repo = setup.repo;
    publicWritePermissionChecker = setup.publicWritePermissionChecker;

    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Public map',
        visibility: 'public',
      },
    });

    expect(createMapResponse.statusCode).toBe(201);
    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;
    publicWritePermissionChecker.canWrite.mockResolvedValue(false);

    const response = await app.inject({
      method: 'DELETE',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
      },
    });

    expect(response.statusCode).toBe(403);
    expect(publicWritePermissionChecker.canWrite).toHaveBeenCalledTimes(2);
  });

  it('creates snapshot with description and lists it from metadata fields', async () => {
    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Economic map',
        description: 'Map description',
      },
    });

    expect(createMapResponse.statusCode).toBe(201);
    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;

    const saveSnapshotResponse = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Snapshot 1',
        description: 'Snapshot description',
        state: {
          series: ['s1'],
        },
      },
    });

    expect(saveSnapshotResponse.statusCode).toBe(201);

    const listResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
      },
    });

    expect(listResponse.statusCode).toBe(200);
    const listBody = listResponse.json<{ data: { description: string | null; title: string }[] }>();
    expect(listBody.data[0]?.description).toBe('Snapshot description');
    expect(listBody.data[0]?.title).toBe('Snapshot 1');
  });

  it('falls back to map description when snapshot description is omitted', async () => {
    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Map with fallback',
        description: 'Parent description fallback',
      },
    });

    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;

    const saveSnapshotResponse = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Snapshot fallback',
        state: {
          filters: {},
        },
      },
    });

    expect(saveSnapshotResponse.statusCode).toBe(201);

    const body = saveSnapshotResponse.json<{
      data: {
        snapshot: { description: string | null };
      };
    }>();

    expect(body.data.snapshot.description).toBe('Parent description fallback');
  });

  it.each(['membership', 'group count', 'period', 'work budget'])(
    'rejects invalid %s before save, publish and historical replay',
    async (kind) => {
      const fetchGroupedSeriesVectors = vi.fn(
        makeGroupedSeriesProvider().fetchGroupedSeriesVectors
      );
      const setup = await createTestApp({ groupedSeriesProvider: { fetchGroupedSeriesVectors } });
      try {
        const headers = { authorization: `Bearer ${setup.testAuth.tokens.user1}` };
        const state = {
          series: [
            {
              id: 'money',
              type: 'line-items-aggregated-yearly',
              filter: {
                normalization: 'per_capita',
                account_category: 'ch',
                report_type: 'Executie bugetara agregata la nivel de ordonator principal',
                report_period: {
                  type: 'YEAR',
                  selection: {
                    interval: { start: '1000', end: kind === 'period' ? '3000' : '1999' },
                  },
                },
              },
            },
            {
              id: 'grouped',
              type: 'map-grouped-value-series',
              sourceSeriesId: 'money',
              groupWorkspaceId: 'w',
            },
          ],
          groupWorkspaces: [
            {
              id: 'w',
              groups: Array.from({ length: kind === 'group count' ? 257 : 1 }, (_, index) => ({
                id: `g${String(index)}`,
                memberSirutaCodes:
                  kind === 'membership'
                    ? [123]
                    : Array.from({ length: kind === 'work budget' ? 1049 : 1 }, (_, member) =>
                        String(index * 2000 + member + 1)
                      ),
              })),
            },
          ],
        };
        const created = await setup.app.inject({
          method: 'POST',
          url: '/api/v1/advanced-map-analytics/maps',
          headers,
          payload: { title: 'Guard', visibility: 'private' },
        });
        const mapId = created.json().data.mapId as string;
        const saved = await setup.app.inject({
          method: 'POST',
          url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
          headers,
          payload: { title: 'Invalid', state },
        });
        expect(saved.statusCode).toBe(400);
        const owner = (await setup.repo.getMapForUser(mapId, 'user_test_1'))._unsafeUnwrap();
        // Seed an old snapshot directly in the in-memory fixture, bypassing today's save gate.
        expect(owner).toBeDefined();
        const seeded = await setup.repo.appendSnapshot({
          mapId,
          userId: owner!.userId,
          snapshotId: 'historical',
          snapshotTitle: 'Old',
          snapshotDescription: null,
          snapshotDocument: {
            savedAt: '2026-03-01T11:00:00.000Z',
            title: 'Old',
            description: null,
            state,
          },
          nextMapTitle: 'Guard',
          nextMapDescription: null,
          nextVisibility: 'private',
          nextPublicId: null,
          allowPublicWrite: true,
          snapshotCap: 10,
        });
        expect(seeded.isOk()).toBe(true);
        const published = await setup.app.inject({
          method: 'PATCH',
          url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
          headers,
          payload: { visibility: 'public' },
        });
        expect(published.statusCode).toBe(400);
        const replay = await setup.app.inject({
          method: 'GET',
          url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
          headers,
        });
        expect(replay.statusCode).toBe(400);
        expect(fetchGroupedSeriesVectors).not.toHaveBeenCalled();
      } finally {
        await setup.app.close();
      }
    }
  );

  it('bundles exact financial groups for owner and anonymous snapshot reads', async () => {
    const captured: Parameters<GroupedSeriesProvider['fetchGroupedSeriesVectors']>[0][] = [];
    const provider = makeGroupedSeriesProvider();
    const setup = await createTestApp({
      groupedSeriesProvider: {
        fetchGroupedSeriesVectors: async (request) => {
          captured.push(request);
          const result = await provider.fetchGroupedSeriesVectors(request);
          return result.map((data) => ({
            ...data,
            groupValues: (request.groups ?? []).map((group) => ({
              ...group,
              value: group.groupId === 'missing' ? null : '9007199254740993.123456789',
              unit: 'RON/capita',
              missingYears: group.groupId === 'missing' ? [2025] : [],
            })),
          }));
        },
      },
    });
    try {
      const headers = { authorization: `Bearer ${setup.testAuth.tokens.user1}` };
      const created = await setup.app.inject({
        method: 'POST',
        url: '/api/v1/advanced-map-analytics/maps',
        headers,
        payload: { title: 'Annual unions', visibility: 'public' },
      });
      const mapId = created.json().data.mapId as string;
      const saved = await setup.app.inject({
        method: 'POST',
        url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
        headers,
        payload: {
          title: 'Fixed membership',
          state: {
            series: [
              {
                id: 'money',
                type: 'line-items-aggregated-yearly',
                enabled: false,
                filter: {
                  normalization: 'per_capita',
                  account_category: 'ch',
                  report_type: 'Executie bugetara agregata la nivel de ordonator principal',
                  report_period: { type: 'YEAR', selection: { dates: ['2025'] } },
                },
              },
              {
                id: 'grouped',
                type: 'map-grouped-value-series',
                sourceSeriesId: 'money',
                groupWorkspaceId: 'w',
              },
            ],
            groupWorkspaces: [
              {
                id: 'w',
                groups: [
                  { id: 'available', memberSirutaCodes: ['1002', '1001'] },
                  { id: 'missing', memberSirutaCodes: ['1003'] },
                ],
              },
            ],
          },
        },
      });
      expect(saved.statusCode).toBe(201);
      const owner = await setup.app.inject({
        method: 'GET',
        url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
        headers,
      });
      const outsider = await setup.app.inject({
        method: 'GET',
        url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
        headers: { authorization: `Bearer ${setup.testAuth.tokens.user2}` },
      });
      expect(outsider.statusCode).toBe(404);
      const publicRead = await setup.app.inject({
        method: 'GET',
        url: '/api/v1/advanced-map-analytics/public/public_1',
      });
      expect(owner.statusCode).toBe(200);
      expect(publicRead.statusCode).toBe(200);
      expect(captured).toHaveLength(2);
      expect(captured[0]?.requestUserId).toBeDefined();
      expect(captured[1]?.requestUserId).toBeUndefined();
      expect(captured[1]?.groups).toEqual(captured[0]?.groups);
      const expectedGroups = [
        {
          groupWorkspaceId: 'w',
          groupId: 'available',
          sourceSeriesId: 'money',
          memberTerritoryCodes: ['1001', '1002'],
          value: '9007199254740993.123456789',
          unit: 'RON/capita',
          missingYears: [],
        },
        {
          groupWorkspaceId: 'w',
          groupId: 'missing',
          sourceSeriesId: 'money',
          memberTerritoryCodes: ['1003'],
          value: null,
          unit: 'RON/capita',
          missingYears: [2025],
        },
      ];
      expect(owner.json().data.groupedSeriesData.groupValues).toEqual(expectedGroups);
      expect(publicRead.json().data.groupedSeriesData.groupValues).toEqual(expectedGroups);
    } finally {
      await setup.app.close();
    }
  });

  it('preserves county boundaries and INS interval selection when replaying a saved map', async () => {
    const captured: Parameters<GroupedSeriesProvider['fetchGroupedSeriesVectors']>[0][] = [];
    const provider = makeGroupedSeriesProvider();
    const setup = await createTestApp({
      groupedSeriesProvider: {
        fetchGroupedSeriesVectors: async (request) => {
          captured.push(request);
          return provider.fetchGroupedSeriesVectors(request);
        },
      },
    });
    try {
      const headers = { authorization: `Bearer ${setup.testAuth.tokens.user1}` };
      const created = await setup.app.inject({
        method: 'POST',
        url: '/api/v1/advanced-map-analytics/maps',
        headers,
        payload: { title: 'County INS', visibility: 'public' },
      });
      const mapId = created.json<{ data: { mapId: string } }>().data.mapId;
      const saved = await setup.app.inject({
        method: 'POST',
        url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
        headers,
        payload: {
          title: 'County selection',
          state: {
            mapViewType: 'County',
            series: [
              {
                id: 'ins',
                type: 'ins-series',
                datasetCode: 'POP107D',
                periodicity: 'ANNUAL',
                intervalOperation: 'average',
                period: { type: 'YEAR', selection: { dates: ['2024', '2025'] } },
              },
            ],
          },
        },
      });
      expect(saved.statusCode).toBe(201);
      const reloaded = await setup.app.inject({
        method: 'GET',
        url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
        headers,
      });
      expect(reloaded.statusCode).toBe(200);
      expect(reloaded.json().data.groupedSeriesData.manifest.granularity).toBe('County');
      expect(captured.at(-1)).toMatchObject({
        granularity: 'County',
        series: [
          {
            intervalOperation: 'average',
            periodicity: 'ANNUAL',
            period: { selection: { dates: ['2024', '2025'] } },
          },
        ],
      });
    } finally {
      await setup.app.close();
    }
  });

  it('opens a saved map whose INS selection cannot be used, for its owner and for readers', async () => {
    const setup = await createTestApp({
      groupedSeriesProvider: makeNativeMapSeriesProvider({
        territoryLookup: () => async () => ['CJ'],
        datasetRepo: { getAccessibleDataset: async () => ok(null) },
        budget: {
          repo: { yearlyAmounts: async (queries) => ok(queries.map(() => [])) },
          factors: { yearly: async () => ok(null) },
          population: { annualUnions: async () => ok([]) },
        },
        readCommitments: async () => ok({ unit: 'RON', values: [], years: [], populations: [] }),
        createInsReadSession: () => ({
          getRepo: async () => ok(makeFakeInsRepo({ seriesValue: '12.5' })),
          close: async () => ok(undefined),
        }),
      }),
    });
    try {
      const headers = { authorization: `Bearer ${setup.testAuth.tokens.user1}` };
      const created = await setup.app.inject({
        method: 'POST',
        url: '/api/v1/advanced-map-analytics/maps',
        headers,
        payload: { title: 'Two INS series', visibility: 'public' },
      });
      const mapId = created.json<{ data: { mapId: string } }>().data.mapId;
      const series = [
        { id: 'good', type: 'ins-series', datasetCode: 'POPTEST' },
        { id: 'refused', type: 'ins-series', datasetCode: 'POPTEST', aggregation: 'first' },
      ];
      const saved = await setup.app.inject({
        method: 'POST',
        url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
        headers,
        payload: { title: 'Saved', state: { mapViewType: 'County', series } },
      });
      expect(saved.statusCode).toBe(201);
      for (const read of [
        { url: `/api/v1/advanced-map-analytics/maps/${mapId}`, headers },
        { url: '/api/v1/advanced-map-analytics/public/public_1' },
      ]) {
        const response = await setup.app.inject({ method: 'GET', ...read });
        expect(response.statusCode).toBe(200);
        const { groupedSeriesData } = response.json<{
          data: {
            groupedSeriesData: {
              payload: { data: string };
              warnings: { type: string; seriesId: string; details: { reason?: string } }[];
            };
          };
        }>().data;
        expect(groupedSeriesData.payload.data).toBe('siruta_code,good,refused\nCJ,12.5,null');
        expect(groupedSeriesData.warnings.map(({ seriesId, type }) => [seriesId, type])).toEqual([
          ['good', 'INS_MAP_COVERAGE'],
          ['refused', 'INS_MAP_SELECTION_REFUSED'],
        ]);
        expect(groupedSeriesData.warnings[1]?.details.reason).toMatch(/Reselect this legacy INS/u);
      }
    } finally {
      await setup.app.close();
    }
  });

  it('returns map detail with grouped series data in one request', async () => {
    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Bundled map',
      },
    });

    expect(createMapResponse.statusCode).toBe(201);
    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;

    const saveSnapshotResponse = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Snapshot with remote series',
        state: {
          series: [
            {
              id: 's_exec',
              type: 'line-items-aggregated-yearly',
              filter: {
                account_category: 'ch',
                report_type: 'Executie bugetara agregata la nivel de ordonator principal',
                report_period: {
                  type: 'YEAR',
                  selection: {
                    interval: {
                      start: '2025',
                      end: '2025',
                    },
                  },
                },
              },
            },
          ],
        },
      },
    });

    expect(saveSnapshotResponse.statusCode).toBe(201);

    const mapResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
      },
    });

    expect(mapResponse.statusCode).toBe(200);
    const mapBody = mapResponse.json<{
      ok: boolean;
      data: {
        groupedSeriesData: {
          manifest: { format: string; series: { series_id: string }[] };
          payload: { data: string };
          warnings: unknown[];
        };
      };
    }>();

    expect(mapBody.ok).toBe(true);
    expect(mapBody.data.groupedSeriesData.manifest.format).toBe('wide_matrix_v1');
    expect(mapBody.data.groupedSeriesData.manifest.series[0]?.series_id).toBe('s_exec');
    expect(mapBody.data.groupedSeriesData.payload.data.startsWith('siruta_code,s_exec\n')).toBe(
      true
    );
    expect(Array.isArray(mapBody.data.groupedSeriesData.warnings)).toBe(true);
  });

  it('returns empty grouped series payload when snapshot has no remote series', async () => {
    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Local only map',
      },
    });

    expect(createMapResponse.statusCode).toBe(201);
    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;

    const saveSnapshotResponse = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Local snapshot',
        state: {
          series: [
            {
              id: 'geo_1',
              type: 'geojson-dataset-series',
              datasetKey: 'insPop2021',
            },
          ],
        },
      },
    });

    expect(saveSnapshotResponse.statusCode).toBe(201);

    const mapResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
      },
    });

    expect(mapResponse.statusCode).toBe(200);
    const mapBody = mapResponse.json<{
      data: {
        groupedSeriesData: {
          manifest: { series: unknown[] };
          payload: { data: string };
        };
      };
    }>();

    expect(mapBody.data.groupedSeriesData.manifest.series).toHaveLength(0);
    expect(mapBody.data.groupedSeriesData.payload.data).toBe('siruta_code');
  });

  it('rejects snapshot saves when remote series config is invalid', async () => {
    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Invalid bundled config map',
      },
    });

    expect(createMapResponse.statusCode).toBe(201);
    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;

    const saveSnapshotResponse = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Invalid remote snapshot',
        state: {
          series: [
            {
              id: 'broken_exec',
              type: 'line-items-aggregated-yearly',
            },
          ],
        },
      },
    });

    expect(saveSnapshotResponse.statusCode).toBe(400);
    const saveBody = saveSnapshotResponse.json<{ ok: boolean; error: string }>();
    expect(saveBody.ok).toBe(false);
    expect(saveBody.error).toBe('InvalidInputError');
  });

  it('soft deletes map for owner and makes it inaccessible', async () => {
    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Delete candidate',
      },
    });

    expect(createMapResponse.statusCode).toBe(201);
    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;

    const deleteResponse = await app.inject({
      method: 'DELETE',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
      },
    });

    expect(deleteResponse.statusCode).toBe(200);
    expect(deleteResponse.json<{ ok: boolean }>().ok).toBe(true);

    const getResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
      },
    });

    expect(getResponse.statusCode).toBe(404);
    expect(getResponse.json<{ error: string }>().error).toBe('NotFoundError');

    const listResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
      },
    });

    expect(listResponse.statusCode).toBe(200);
    expect(listResponse.json<{ data: { mapId: string }[] }>().data).toEqual([]);
  });

  it('returns 404 when deleting the same map twice', async () => {
    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Delete twice candidate',
      },
    });

    expect(createMapResponse.statusCode).toBe(201);
    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;

    const firstDeleteResponse = await app.inject({
      method: 'DELETE',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
      },
    });
    expect(firstDeleteResponse.statusCode).toBe(200);

    const secondDeleteResponse = await app.inject({
      method: 'DELETE',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
      },
    });
    expect(secondDeleteResponse.statusCode).toBe(404);
    expect(secondDeleteResponse.json<{ error: string }>().error).toBe('NotFoundError');
  });

  it('returns 404 for public endpoint after map soft delete', async () => {
    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Public delete candidate',
      },
    });

    expect(createMapResponse.statusCode).toBe(201);
    const mapId = createMapResponse.json<{ data: { mapId: string } }>().data.mapId;

    const saveSnapshotResponse = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Published snapshot',
        state: { bins: [1] },
        mapPatch: { visibility: 'public' },
      },
    });

    expect(saveSnapshotResponse.statusCode).toBe(201);

    const deleteResponse = await app.inject({
      method: 'DELETE',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
      },
    });

    expect(deleteResponse.statusCode).toBe(200);

    const publicResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/advanced-map-analytics/public/public_1',
    });

    expect(publicResponse.statusCode).toBe(404);
    expect(publicResponse.json<{ error: string }>().error).toBe('NotFoundError');
  });

  it('returns latest snapshot from public endpoint when map is public', async () => {
    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Public candidate',
      },
    });

    const mapBody = createMapResponse.json<{ data: { mapId: string } }>();
    const mapId = mapBody.data.mapId;

    const saveSnapshotResponse = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Published snapshot',
        state: {
          bins: [1, 2, 3],
          series: [
            {
              id: 's_public_exec',
              type: 'line-items-aggregated-yearly',
              filter: {
                account_category: 'ch',
                report_type: 'Executie bugetara agregata la nivel de ordonator principal',
                report_period: {
                  type: 'YEAR',
                  selection: {
                    interval: {
                      start: '2025',
                      end: '2025',
                    },
                  },
                },
              },
            },
          ],
        },
        mapPatch: {
          visibility: 'public',
        },
      },
    });

    expect(saveSnapshotResponse.statusCode).toBe(201);

    const snapshotBody = saveSnapshotResponse.json<{
      data: { map: { publicId: string | null } };
    }>();
    expect(snapshotBody.data.map.publicId).toBe('public_1');

    const publicResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/advanced-map-analytics/public/public_1',
    });

    expect(publicResponse.statusCode).toBe(200);
    const publicBody = publicResponse.json<{
      ok: boolean;
      data: {
        mapId: string;
        publicId: string;
        snapshotId: string;
        groupedSeriesData: {
          manifest: { format: string; series: { series_id: string }[] };
          payload: { data: string };
        };
      };
    }>();

    expect(publicBody.ok).toBe(true);
    expect(publicBody.data.mapId).toBe(mapId);
    expect(publicBody.data.publicId).toBe('public_1');
    expect(typeof publicBody.data.snapshotId).toBe('string');
    expect(publicBody.data.groupedSeriesData.manifest.format).toBe('wide_matrix_v1');
    expect(publicBody.data.groupedSeriesData.manifest.series[0]?.series_id).toBe('s_public_exec');
    expect(
      publicBody.data.groupedSeriesData.payload.data.startsWith('siruta_code,s_public_exec\n')
    ).toBe(true);

    const ownerMapResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
      },
    });

    expect(ownerMapResponse.statusCode).toBe(200);
    const ownerMapBody = ownerMapResponse.json<{
      data: {
        viewCount: number;
      };
    }>();
    expect(ownerMapBody.data.viewCount).toBe(1);
  });

  it('still returns 200 from public endpoint when view counter increment fails', async () => {
    repo.setFailIncrementPublicViewCount(true);

    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Public counter failure',
      },
    });

    const mapBody = createMapResponse.json<{ data: { mapId: string } }>();
    const mapId = mapBody.data.mapId;

    const saveSnapshotResponse = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Published snapshot',
        state: { bins: [1] },
        mapPatch: { visibility: 'public' },
      },
    });

    expect(saveSnapshotResponse.statusCode).toBe(201);

    const publicResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/advanced-map-analytics/public/public_1',
    });

    expect(publicResponse.statusCode).toBe(200);
    const publicBody = publicResponse.json<{ ok: boolean }>();
    expect(publicBody.ok).toBe(true);

    const ownerMapResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
      },
    });

    expect(ownerMapResponse.statusCode).toBe(200);
    const ownerMapBody = ownerMapResponse.json<{
      data: {
        viewCount: number;
      };
    }>();
    expect(ownerMapBody.data.viewCount).toBe(0);
  });

  it('does not increment view counter for HEAD public endpoint requests', async () => {
    const createMapResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/advanced-map-analytics/maps',
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Public HEAD candidate',
      },
    });

    const mapBody = createMapResponse.json<{ data: { mapId: string } }>();
    const mapId = mapBody.data.mapId;

    const saveSnapshotResponse = await app.inject({
      method: 'POST',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
        'content-type': 'application/json',
      },
      payload: {
        title: 'Published snapshot',
        state: { bins: [1] },
        mapPatch: { visibility: 'public' },
      },
    });

    expect(saveSnapshotResponse.statusCode).toBe(201);

    const headResponse = await app.inject({
      method: 'HEAD',
      url: '/api/v1/advanced-map-analytics/public/public_1',
    });

    expect(headResponse.statusCode).toBe(200);

    const ownerMapResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
      headers: {
        authorization: `Bearer ${testAuth.tokens.user1}`,
      },
    });

    expect(ownerMapResponse.statusCode).toBe(200);
    const ownerMapBody = ownerMapResponse.json<{
      data: {
        viewCount: number;
      };
    }>();
    expect(ownerMapBody.data.viewCount).toBe(0);
  });
});

type GroupedSeriesRequest = Parameters<GroupedSeriesProvider['fetchGroupedSeriesVectors']>[0];

/** Boundaries 1001 and 1002, a group value for every group, and the failure each test asks for. */
type GroupAwareFailure =
  | 'optional'
  | 'always'
  | 'optional-not-found'
  | 'renamed-membership'
  | 'untyped-membership'
  | 'omit-optional-then-timeout'
  | 'omit-required-once';

/** Boundaries 1001 and 1002, a group value for every group, and the failure each test asks for. */
function makeGroupAwareProvider(fail?: GroupAwareFailure) {
  const calls: GroupedSeriesRequest[] = [];
  const base = makeGroupedSeriesProvider();
  const provider: GroupedSeriesProvider = {
    fetchGroupedSeriesVectors: async (request) => {
      calls.push(request);
      const groups = request.groups ?? [];
      const hasActiveSet = groups.some((group) => group.groupWorkspaceId === 'active');
      if (fail === 'always' || (fail === 'optional' && hasActiveSet))
        return err(createGroupedSeriesProviderError('Map data timed out'));
      if (fail === 'optional-not-found' && hasActiveSet)
        return err(createGroupedSeriesNotFoundError('Map data source not found'));
      // A later call without the active set times out: the first call's output must be enough.
      if (fail === 'omit-optional-then-timeout' && !hasActiveSet) throw new Error('timeout');
      if (
        groups.some((group) =>
          group.memberTerritoryCodes.some((code) => code !== '1001' && code !== '1002')
        )
      )
        return err(
          fail === 'untyped-membership'
            ? createGroupedSeriesInvalidInputError(
                'Group members must belong to the selected map boundaries'
              )
            : createGroupedSeriesInvalidInputError(
                fail === 'renamed-membership'
                  ? 'Unknown boundary member'
                  : 'Group members must belong to the selected map boundaries',
                'unknown_member'
              )
        );
      const omitted = (group: { groupWorkspaceId: string }) =>
        (fail === 'omit-optional-then-timeout' && group.groupWorkspaceId === 'active') ||
        (fail === 'omit-required-once' && hasActiveSet && group.groupWorkspaceId === 'w');
      const result = await base.fetchGroupedSeriesVectors(request);
      return result.map((data) => ({
        ...data,
        groupValues: groups
          .filter((group) => !omitted(group))
          .map((group) => ({
            ...group,
            value: '1.5',
            unit: 'RON/capita',
            missingYears: [],
          })),
      }));
    },
  };
  return { provider, calls };
}

describe('Advanced Map Analytics REST API: optional active-set groups', () => {
  const filter = {
    normalization: 'per_capita',
    account_category: 'ch',
    report_type: 'Executie bugetara agregata la nivel de ordonator principal',
    report_period: { type: 'YEAR', selection: { dates: ['2025'] } },
  };
  const requiredGroup = {
    groupWorkspaceId: 'w',
    groupId: 'g',
    sourceSeriesId: 'money',
    memberTerritoryCodes: ['1001'],
    value: '1.5',
    unit: 'RON/capita',
    missingYears: [],
  };
  /** A grouped-value series on w (required) and the active set for the same per-inhabitant source. */
  const stateWith = (
    activeGroups: unknown[],
    options: { period?: unknown; groupedMembers?: unknown[]; sourceId?: string } = {}
  ) => ({
    series: [
      {
        id: options.sourceId ?? 'money',
        type: 'line-items-aggregated-yearly',
        enabled: true,
        filter: {
          ...filter,
          ...(options.period === undefined ? {} : { report_period: options.period }),
        },
      },
      {
        id: 'grouped',
        type: 'map-grouped-value-series',
        sourceSeriesId: options.sourceId ?? 'money',
        groupWorkspaceId: 'w',
      },
    ],
    groupWorkspaces: [
      {
        id: 'w',
        key: 'custom',
        groups: [{ id: 'g', memberSirutaCodes: options.groupedMembers ?? ['1001'] }],
      },
      { id: 'active', key: 'custom', groups: activeGroups },
    ],
    activeGroupWorkspaceId: 'active',
  });

  async function runMap(
    state: unknown,
    provider: GroupedSeriesProvider
  ): Promise<{
    mapId: string;
    statuses: { save: number; publish: number; owner: number; public: number };
    owner: { data?: { groupedSeriesData?: { groupValues?: unknown[] } } };
    publicRead: { data?: { groupedSeriesData?: { groupValues?: unknown[] } } };
    /** Warn-level log lines, as pino writes them. */
    warnings: string[];
    logText: string;
  }> {
    const lines: string[] = [];
    const setup = await createTestApp({
      groupedSeriesProvider: provider,
      logStream: { write: (line) => lines.push(line) },
    });
    try {
      const headers = { authorization: `Bearer ${setup.testAuth.tokens.user1}` };
      const created = await setup.app.inject({
        method: 'POST',
        url: '/api/v1/advanced-map-analytics/maps',
        headers,
        payload: { title: 'Active set', visibility: 'private' },
      });
      const mapId = created.json().data.mapId as string;
      const save = await setup.app.inject({
        method: 'POST',
        url: `/api/v1/advanced-map-analytics/maps/${mapId}/snapshots`,
        headers,
        payload: { title: 'Active set', state },
      });
      const publish = await setup.app.inject({
        method: 'PATCH',
        url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
        headers,
        payload: { visibility: 'public' },
      });
      const owner = await setup.app.inject({
        method: 'GET',
        url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
        headers,
      });
      const publicRead = await setup.app.inject({
        method: 'GET',
        url: '/api/v1/advanced-map-analytics/public/public_1',
      });
      return {
        mapId,
        statuses: {
          save: save.statusCode,
          publish: publish.statusCode,
          owner: owner.statusCode,
          public: publicRead.statusCode,
        },
        owner: owner.json(),
        publicRead: publicRead.json(),
        warnings: lines.filter((line) => line.includes('"level":40')),
        logText: lines.join(''),
      };
    } finally {
      await setup.app.close();
    }
  }

  const fallbackWarnings = (warnings: string[]) =>
    warnings.map((line) => ({
      mapId: /"mapId":"([^"]*)"/u.exec(line)?.[1],
      reason: /"reason":"([^"]*)"/u.exec(line)?.[1],
    }));

  it('bundles the active set with the required groups when every request succeeds', async () => {
    const { provider, calls } = makeGroupAwareProvider();
    const run = await runMap(stateWith([{ id: 'a1', memberSirutaCodes: ['1002'] }]), provider);
    expect(run.statuses).toEqual({ save: 201, publish: 200, owner: 200, public: 200 });
    const expected = [
      {
        ...requiredGroup,
        groupWorkspaceId: 'active',
        groupId: 'a1',
        memberTerritoryCodes: ['1002'],
      },
      requiredGroup,
    ];
    expect(run.owner.data?.groupedSeriesData?.groupValues).toEqual(expected);
    expect(run.publicRead.data?.groupedSeriesData?.groupValues).toEqual(expected);
    expect(calls).toHaveLength(2);
    expect(run.warnings).toEqual([]);
  });

  it('reads a stale active-set member with the required bundle and one warning per read', async () => {
    const { provider, calls } = makeGroupAwareProvider();
    const run = await runMap(stateWith([{ id: 'a1', memberSirutaCodes: ['1003'] }]), provider);
    expect(run.statuses).toEqual({ save: 201, publish: 200, owner: 200, public: 200 });
    expect(run.owner.data?.groupedSeriesData?.groupValues).toEqual([requiredGroup]);
    expect(run.publicRead.data?.groupedSeriesData?.groupValues).toEqual([requiredGroup]);
    // Each read: the combined request, then the required groups once.
    expect(calls.map((call) => call.groups?.length)).toEqual([2, 1, 2, 1]);
    expect(fallbackWarnings(run.warnings)).toEqual([
      { mapId: run.mapId, reason: 'membership' },
      { mapId: run.mapId, reason: 'membership' },
    ]);
    expect(run.logText).not.toContain('1003');
  });

  it('saves, publishes and reads an over-budget active set with the required groups only', async () => {
    const { provider, calls } = makeGroupAwareProvider();
    const members = (offset: number) =>
      Array.from({ length: 600 }, (_, index) => String(offset + index));
    const run = await runMap(
      stateWith(
        [
          { id: 'a1', memberSirutaCodes: members(10000) },
          { id: 'a2', memberSirutaCodes: members(20000) },
        ],
        { period: { type: 'YEAR', selection: { interval: { start: '1000', end: '1999' } } } }
      ),
      provider
    );
    expect(run.statuses).toEqual({ save: 201, publish: 200, owner: 200, public: 200 });
    expect(run.owner.data?.groupedSeriesData?.groupValues).toEqual([requiredGroup]);
    expect(run.publicRead.data?.groupedSeriesData?.groupValues).toEqual([requiredGroup]);
    // The budget fails before any query, so each read queries the required groups once.
    expect(calls.map((call) => call.groups?.length)).toEqual([1, 1]);
    expect(fallbackWarnings(run.warnings)).toEqual(
      Array.from({ length: 4 }, () => ({ mapId: run.mapId, reason: 'budget' }))
    );
    expect(run.logText).not.toContain('10000');
  });

  it('saves, publishes and reads an active group id over 200 characters with the required groups', async () => {
    const { provider, calls } = makeGroupAwareProvider();
    const run = await runMap(
      stateWith([{ id: 'a'.repeat(201), memberSirutaCodes: ['1002'] }]),
      provider
    );
    expect(run.statuses).toEqual({ save: 201, publish: 200, owner: 200, public: 200 });
    expect(run.owner.data?.groupedSeriesData?.groupValues).toEqual([requiredGroup]);
    expect(run.publicRead.data?.groupedSeriesData?.groupValues).toEqual([requiredGroup]);
    expect(calls.map((call) => call.groups?.length)).toEqual([1, 1]);
    expect(fallbackWarnings(run.warnings)).toEqual(
      Array.from({ length: 4 }, () => ({ mapId: run.mapId, reason: 'schema' }))
    );
  });

  it('reads with the required bundle when the provider fails on the optional part', async () => {
    const { provider, calls } = makeGroupAwareProvider('optional');
    const run = await runMap(stateWith([{ id: 'a1', memberSirutaCodes: ['1002'] }]), provider);
    expect(run.statuses).toEqual({ save: 201, publish: 200, owner: 200, public: 200 });
    expect(run.owner.data?.groupedSeriesData?.groupValues).toEqual([requiredGroup]);
    expect(run.publicRead.data?.groupedSeriesData?.groupValues).toEqual([requiredGroup]);
    expect(calls.map((call) => call.groups?.length)).toEqual([2, 1, 2, 1]);
    expect(fallbackWarnings(run.warnings)).toEqual([
      { mapId: run.mapId, reason: 'provider' },
      { mapId: run.mapId, reason: 'provider' },
    ]);
  });

  it('falls back at most once: a provider that keeps failing returns its error after two calls', async () => {
    const { provider, calls } = makeGroupAwareProvider('always');
    const run = await runMap(stateWith([{ id: 'a1', memberSirutaCodes: ['1002'] }]), provider);
    expect(run.statuses.owner).toBe(500);
    expect(run.statuses.public).toBe(500);
    expect(calls.map((call) => call.groups?.length)).toEqual([2, 1, 2, 1]);
  });

  it('fails as today, without a fallback, on an error outside the four reasons', async () => {
    const { provider, calls } = makeGroupAwareProvider('optional-not-found');
    const run = await runMap(stateWith([{ id: 'a1', memberSirutaCodes: ['1002'] }]), provider);
    expect(run.statuses.owner).toBe(404);
    expect(run.statuses.public).toBe(404);
    expect(calls.map((call) => call.groups?.length)).toEqual([2, 2]);
    expect(run.warnings).toEqual([]);
  });

  it('still rejects a broken grouped-value set with 400, whatever the active set', async () => {
    const { provider, calls } = makeGroupAwareProvider();
    const run = await runMap(
      stateWith([{ id: 'a1', memberSirutaCodes: ['1002'] }], { groupedMembers: [123] }),
      provider
    );
    expect(run.statuses.save).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('still rejects a stale grouped-value member on read', async () => {
    const { provider } = makeGroupAwareProvider();
    const run = await runMap(
      stateWith([{ id: 'a1', memberSirutaCodes: ['1002'] }], { groupedMembers: ['1003'] }),
      provider
    );
    expect(run.statuses).toEqual({ save: 201, publish: 200, owner: 400, public: 400 });
  });

  it('falls back on a typed membership error whatever its message', async () => {
    const { provider, calls } = makeGroupAwareProvider('renamed-membership');
    const run = await runMap(stateWith([{ id: 'a1', memberSirutaCodes: ['1003'] }]), provider);
    expect(run.statuses).toEqual({ save: 201, publish: 200, owner: 200, public: 200 });
    expect(run.owner.data?.groupedSeriesData?.groupValues).toEqual([requiredGroup]);
    expect(calls.map((call) => call.groups?.length)).toEqual([2, 1, 2, 1]);
    expect(fallbackWarnings(run.warnings)).toEqual([
      { mapId: run.mapId, reason: 'membership' },
      { mapId: run.mapId, reason: 'membership' },
    ]);
  });

  it('does not fall back on a membership message without the typed reason', async () => {
    const { provider, calls } = makeGroupAwareProvider('untyped-membership');
    const run = await runMap(stateWith([{ id: 'a1', memberSirutaCodes: ['1003'] }]), provider);
    expect(run.statuses.owner).toBe(400);
    expect(run.statuses.public).toBe(400);
    expect(calls.map((call) => call.groups?.length)).toEqual([2, 2]);
    expect(run.warnings).toEqual([]);
  });

  it('keeps the required groups from a partial provider output: one call, and a later timeout cannot fail the read', async () => {
    const { provider, calls } = makeGroupAwareProvider('omit-optional-then-timeout');
    const run = await runMap(stateWith([{ id: 'a1', memberSirutaCodes: ['1002'] }]), provider);
    expect(run.statuses).toEqual({ save: 201, publish: 200, owner: 200, public: 200 });
    expect(run.owner.data?.groupedSeriesData?.groupValues).toEqual([requiredGroup]);
    expect(run.publicRead.data?.groupedSeriesData?.groupValues).toEqual([requiredGroup]);
    expect(calls.map((call) => call.groups?.length)).toEqual([2, 2]);
    expect(fallbackWarnings(run.warnings)).toEqual([
      { mapId: run.mapId, reason: 'provider' },
      { mapId: run.mapId, reason: 'provider' },
    ]);
  });

  it('fetches the required groups once more when the output lacks one of them', async () => {
    const { provider, calls } = makeGroupAwareProvider('omit-required-once');
    const run = await runMap(stateWith([{ id: 'a1', memberSirutaCodes: ['1002'] }]), provider);
    expect(run.statuses).toEqual({ save: 201, publish: 200, owner: 200, public: 200 });
    expect(run.owner.data?.groupedSeriesData?.groupValues).toEqual([requiredGroup]);
    expect(calls.map((call) => call.groups?.length)).toEqual([2, 1, 2, 1]);
    expect(fallbackWarnings(run.warnings)).toEqual([
      { mapId: run.mapId, reason: 'provider' },
      { mapId: run.mapId, reason: 'provider' },
    ]);
  });

  it('still rejects a blank grouped-value source id with 400, as before S1', async () => {
    const { provider, calls } = makeGroupAwareProvider();
    const run = await runMap(stateWith([], { sourceId: ' ' }), provider);
    expect(run.statuses.save).toBe(400);
    expect(calls).toHaveLength(0);
  });
});
