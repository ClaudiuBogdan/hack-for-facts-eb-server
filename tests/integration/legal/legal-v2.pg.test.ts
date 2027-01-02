/**
 * legal_v2 source — real-DDL proof of the privacy gates, the bridge's nulls
 * and the search verification, through the real repositories, GraphQL and MCP.
 *
 * TARGET GUARD. Touches ONLY an explicitly provided throwaway database:
 * `LEGAL_V2_TEST_PG_URL` + `LEGAL_V2_TEST_DB_NAME` (`server_legal_v2_<run-id>`),
 * a loopback URL whose database path equals that name and carries no query or
 * fragment, holding no `legal_v2`/`legal` schema before setup. Seeding writes
 * rows with triggers off (`session_replication_role = replica`), so the role
 * must be a superuser of that throwaway cluster. Without the inputs it SKIPS;
 * with `TEST_E2E_REQUIRED=1` it FAILS instead.
 *
 * SCHEMA. legal_v2 is the scrapper's own prod migration, hash-pinned, imported
 * from `SCRAPPER_REPO_ROOT` and executed (`up`). The old `legal` corpus is a
 * stub of the columns the bridge reads.
 *
 * FIXTURE. Act 7 (public, in the old corpus), act 8 (public, NOT in the old
 * corpus), act 9 (restricted in legal_v2, in the old corpus). Independently
 * restricted children: a restricted chunk (form 103), a restricted image
 * occurrence, a link to the restricted act, a status event and a reference
 * whose acting act is the restricted one. Default-form cases: act 10 (latest
 * form without text over an older readable one), act 12 (its newest form is
 * ended), act 13 (its only readable form is an original with no Portal
 * ordering date), act 14 (in the old corpus with a summary, no v2 text).
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { makeExecutableSchema } from '@graphql-tools/schema';
import fastifyLib from 'fastify';
import { graphql, type GraphQLSchema } from 'graphql';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { ok } from 'neverthrow';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { legalGenerationToken } from '@/modules/legal/core/generation-token.js';
import { provenFold } from '@/modules/legal/core/tldf/fold.js';
import { reassembleTldf } from '@/modules/legal/core/tldf/reassemble.js';
import { resolveCitedAct } from '@/modules/legal/core/usecases.js';
import { computeDefaultForm } from '@/modules/legal/core/v2/forms.js';
import { makePassageActs } from '@/modules/legal/core/v2/passage-acts.js';
import {
  searchLegalV2Engine,
  type LegalV2SearchEngine,
  type V2EngineHit,
} from '@/modules/legal/core/v2/search.js';
import { actIndexing, servedSubject } from '@/modules/legal/core/v2/seo.js';
import { monitorulTypeDefs } from '@/modules/legal/mo/graphql.js';
import { makeMonitorulRepo } from '@/modules/legal/mo/repo.js';
import { makeLegalResolvers } from '@/modules/legal/shell/graphql/resolvers.js';
import { legalTypeDefs } from '@/modules/legal/shell/graphql/typedefs.js';
import { makeLegalActLoader } from '@/modules/legal/shell/loader/legal-act-loader.js';
import { makeLegalMcpTools } from '@/modules/legal/shell/mcp/tools.js';
import { makeLegalActsRepo } from '@/modules/legal/shell/repo/acts-repo.js';
import { makeLegalGraphRepo } from '@/modules/legal/shell/repo/graph-repo.js';
import { makeLegalActsRepoV2 } from '@/modules/legal/shell/repo/v2/acts-repo-v2.js';
import { makeV2ArticleReader } from '@/modules/legal/shell/repo/v2/article-v2.js';
import { makeV2BridgeGate } from '@/modules/legal/shell/repo/v2/held-status.js';
import {
  makeLegalOutlineRepoV2,
  makeV2OutlineReader,
  type V2ProvisionPaths,
} from '@/modules/legal/shell/repo/v2/outline-v2.js';
import {
  makeLegalRenderRepoV2,
  makeLegalRenderSourceV2,
} from '@/modules/legal/shell/repo/v2/render-v2.js';
import { makeLegalV2HitVerifier } from '@/modules/legal/shell/repo/v2/search-verify-v2.js';
import { readFormsForActs, toFormState } from '@/modules/legal/shell/repo/v2/v2-reads.js';
import { makeLegalVocabRepo } from '@/modules/legal/shell/repo/vocab-repo.js';
import { makeLegalRoutes } from '@/modules/legal/shell/rest/routes.js';
import { scalarResolvers, scalarTypeDefs } from '@/modules/shared/shell/graphql/scalars.js';

import {
  ACT_DETAIL_QUERY,
  LEGAL_CLIENT_CASES,
  OUTLINE_QUERY,
  RESOLVE_DOCUMENT_QUERY,
} from '../../fixtures/legal/client-documents.js';

import type { CursorPageRequest, LegalActsRepo } from '@/modules/legal/core/ports.js';
import type { TldfPhysicalRow } from '@/modules/legal/core/tldf/types.js';
import type { FilterInput, KernelMcpTool, ProdDatabase } from '@/modules/shared/index.js';

const REQUIRED = process.env['TEST_E2E_REQUIRED'] === '1';
const TARGET_URL = process.env['LEGAL_V2_TEST_PG_URL'] ?? '';
const TARGET_DB = process.env['LEGAL_V2_TEST_DB_NAME'] ?? '';
const CONFIGURED = TARGET_URL !== '' && TARGET_DB !== '';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

const assertThrowawayTarget = (targetUrl: string, targetDb: string): void => {
  if (!/^server_legal_v2_[a-z0-9_]{1,40}$/u.test(targetDb)) {
    throw new Error('LEGAL_V2_TEST_DB_NAME must be server_legal_v2_<run-id>');
  }
  const url = new URL(targetUrl);
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('LEGAL_V2_TEST_PG_URL must be a postgres URL');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error('LEGAL_V2_TEST_PG_URL must carry no query parameters or fragment');
  }
  if (!LOOPBACK.has(url.hostname)) throw new Error('LEGAL_V2_TEST_PG_URL must be loopback');
  if (decodeURIComponent(url.pathname.slice(1)) !== targetDb) {
    throw new Error('LEGAL_V2_TEST_PG_URL database does not equal LEGAL_V2_TEST_DB_NAME');
  }
};

describe('legal_v2 pg target guard (pure)', () => {
  it('refuses anything but a loopback throwaway database', () => {
    expect(() => {
      assertThrowawayTarget('postgres://x@10.0.0.1/server_legal_v2_a', 'server_legal_v2_a');
    }).toThrow(/loopback/u);
    expect(() => {
      assertThrowawayTarget('postgres://x@127.0.0.1/transparenta_prod', 'transparenta_prod');
    }).toThrow(/server_legal_v2_/u);
    expect(() => {
      assertThrowawayTarget('postgres://x@127.0.0.1/server_legal_v2_a?host=x', 'server_legal_v2_a');
    }).toThrow(/no query/u);
  });
});

const MIGRATION = '20261116T100000__legal_v2_schema.ts';
const MIGRATION_SHA256 = '6e2a5f738148d2b2638ae715cd36b4a2bed21599aaa1e11bbea1922c739070b7';
/** The act notices' tables; applied by their case only when the scrapper checkout carries them. */
const NOTICES_MIGRATION = '20261201T100000__legal_v2_act_notices.ts';
const NOTICES_MIGRATION_SHA256 = '3d6362bac9bd1e0039e61324aa7d93abbbb2a0e2ff8bd25545c5dc21952db95f';
const NOTICES_MIGRATION_PRESENT = ((): boolean => {
  const root = process.env['SCRAPPER_REPO_ROOT'] ?? '';
  return (
    root !== '' && fs.existsSync(path.join(root, 'src', 'db', 'prod-migrations', NOTICES_MIGRATION))
  );
})();

/** What the held texts say about a status: whole-act repeals, reviewed statuses; the same way. */
const HELD_MIGRATIONS = {
  '20261223T100000__legal_v2_act_repeals.ts':
    'd72b89e807efe8868ebc1d840ae73dbef74e91b975cfb320941986db06801eb3',
  '20261223T100001__legal_v2_act_status_reviews.ts':
    'e1e5a116b150b92cb891584dc05c1daaacb82540973de5508ae557675a53ffeb',
};
const HELD_MIGRATIONS_PRESENT = ((): boolean => {
  const root = process.env['SCRAPPER_REPO_ROOT'] ?? '';
  return (
    root !== '' &&
    Object.keys(HELD_MIGRATIONS).every((name) =>
      fs.existsSync(path.join(root, 'src', 'db', 'prod-migrations', name))
    )
  );
})();

/**
 * The owner's default-form policy as the scrapper implements it: the raw
 * function portal_acts.p2a_default_form (writer/sql/21-form-states.sql),
 * hash-pinned. legal_v2.default_forms() is NOT the oracle: its header says it
 * predates the 2026-11-12 decisions and it still applies the older rule.
 */
const FORM_STATES_SQL = 'src/sources/portal-legislativ/prod/rebuild/writer/sql/21-form-states.sql';
const DEFAULT_FORM_FN_SHA256 = '6cc15fddba2042862aa1bb03c581ba08afff112ff926cd6d4d0f292c5041c4dc';

/** The old corpus: only what the bridge reads. */
const LEGACY_STUB = `
  create schema legal;
  create table legal.acts (act_id bigint primary key, act_natural_key text, act_type text,
    act_number text, act_year smallint, issuer_slug text, canonical_document_id text,
    display_citation text, status text, status_evidence jsonb, entry_into_force date,
    in_degree integer);
  create table legal.act_documents (document_id text primary key, act_id bigint,
    version_kind text, version_date date, is_canonical boolean, den text, title text,
    issuer_raw text, publication_raw text, entry_into_force date, first_publication_date date,
    status_markers text[], extraction_status text, compatibility_tier text, mo_part smallint,
    mo_number text, mo_date date, source_url text);
  create table legal.document_summaries (document_id text primary key, description text,
    summary text, plain_language_summary text, document_category text, domains text[],
    affected_audiences text[], keywords text[], key_dates jsonb, penalties_mentioned boolean,
    fiscal_impact text, confidence real, source_extraction_status text);
  create table legal.document_render (document_id text, run_id bigint, chunk_index int,
    privacy_class text);
  create table legal.act_references (source_document_id text, ref_index smallint,
    relation text, target_raw text, target_class text, target_act_id bigint,
    target_external_act_id bigint, target_fragment text, resolution text, confidence real,
    resolver_version text);
  create table legal.act_status_events (event_id bigint primary key, act_id bigint,
    event_kind text, effective_date date, source_act_id bigint, evidence jsonb,
    event_source text, privacy_class text);
  create table legal.mo_act_publications (mo_act_key text, privacy_class text);
  create table legal.document_link_edges (edge_id bigint primary key, document_id text,
    source_node_path text, ordinal int, link_text text, link_kind text, target_act_id bigint,
    target_fragment text, target_node_path text, target_resolution text, char_start int,
    char_end int, privacy_class text);
`;

const HEADER = 'Antet 😀';
const BODY = 'Corp articol';
const PAIR_TEXT = HEADER + '\n' + BODY;
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const portalUrl = (page: string): string =>
  `https://legislatie.just.ro/Public/DetaliiDocumentAfis/${page}`;

// Both captures have art:1. The body occurrence is provision 1 in its second chunk.
const pairHits: V2EngineHit[] = [
  { unitId: '6', provisionSeq: 0, charStart: 0, charEnd: 5, contentKey: 'k1:header' },
  { unitId: '7', provisionSeq: 1, charStart: 5, charEnd: 8, contentKey: 'k1:article' },
].map((use) => ({
  actId: '7',
  score: 1,
  citationPath: 'art:1',
  inArticle: true,
  headingPath: null,
  snippet: '<em>match</em>',
  uses: [{ ...use, formId: '106' }],
}));

const run = CONFIGURED || REQUIRED ? describe : describe.skip;

run('legal_v2 on real DDL', () => {
  let setup: pg.Client;
  let db: Kysely<ProdDatabase>;
  let schema: GraphQLSchema;
  let tools: readonly KernelMcpTool[];
  let v2Acts: LegalActsRepo;
  let fakedEngine: LegalV2SearchEngine;
  /** The faked index's hits; a test may swap them and must restore them. */
  const sectionHit: V2EngineHit = {
    actId: '7',
    score: 2,
    citationPath: 'art:999',
    inArticle: true,
    headingPath: 'INDEX HEADING',
    snippet: '<em>Art</em>',
    uses: [
      // the exporter's first use: a replaced unit (never verified)
      {
        formId: '101',
        unitId: '99',
        provisionSeq: 0,
        charStart: 0,
        charEnd: 3,
        contentKey: 'k1:abc',
      },
      {
        formId: '101',
        unitId: '2',
        provisionSeq: 0,
        charStart: 0,
        charEnd: 3,
        contentKey: 'k1:abc',
      },
    ],
  };
  let actHits: V2EngineHit[] = [];
  let unitHits: V2EngineHit[] = [sectionHit];
  const q = (text: string, params: unknown[] = []): Promise<pg.QueryResult> =>
    setup.query(text, params);

  /** The legal slice as mounted; again after a migration, which it looks for once a minute. */
  const mount = (): void => {
    const gate = makeV2BridgeGate(db);
    const legacy = makeLegalActsRepo(db, gate);
    const acts = makeLegalActsRepoV2({
      db,
      legacy,
      gate,
      today: () => '2026-11-20',
    });
    v2Acts = acts;
    const graph = makeLegalGraphRepo(db, gate);
    // As mounted: search names a provision by the outline's own path (one reader).
    const outlineReader = makeV2OutlineReader(db);
    const outline = outlineReader.repo;
    const render = makeLegalRenderRepoV2(db);
    const vocab = makeLegalVocabRepo(db, gate);
    // The index is faked (no OpenSearch here); its hits are verified by the
    // REAL verifier against this database.
    const v2Engine: LegalV2SearchEngine = {
      searchActs: () =>
        Promise.resolve(
          ok({ hits: actHits, total: null, totalExhaustive: false, asOf: '2026-11-18' })
        ),
      searchUnits: (query) =>
        Promise.resolve(
          ok({
            hits: query === 'pereche' ? pairHits : unitHits,
            total: null,
            totalExhaustive: false,
            asOf: '2026-11-18',
          })
        ),
    };
    fakedEngine = v2Engine;
    const searchDeps = {
      retrieval: {} as never,
      acts,
      synthetic: {} as never,
      capabilities: {} as never,
      embeddingModel: 'none',
      semanticReady: false,
      clientBaseUrl: 'https://t',
      v2Mode: true,
      v2Search: {
        engine: v2Engine,
        verifier: makeLegalV2HitVerifier(db, outlineReader.provisionPaths),
        // The fixture has no insights layer, so no act is placed; see the case on passages below.
        passageActs: (ids: readonly string[]) =>
          Promise.resolve(
            ok(
              new Map(
                ids.map((id) => [
                  id,
                  { open: true, sanctions: false, individual: false, aid: false },
                ])
              )
            )
          ),
      },
    };
    const resolveDeps = { base: acts, acts, vocab };
    schema = makeExecutableSchema({
      // The legal slice as mounted, Monitorul included (its fields answer
      // empty here: Monitorul is unchanged by the v2 source).
      typeDefs: `${scalarTypeDefs}
        type PageInfo { hasNextPage: Boolean!, endCursor: String }
        type Entity { _stub: String }
        type Query { _root: String }
        ${legalTypeDefs}
        ${monitorulTypeDefs}`,
      resolvers: [
        scalarResolvers,
        makeLegalResolvers({ acts, graph, outline, render, searchDeps, resolveDeps }) as never,
        {
          LegalAct: { gazettePublications: () => [] },
          Query: {
            moIssues: () => ({
              edges: [],
              pageInfo: { hasNextPage: false, endCursor: null },
              total: 0,
            }),
          },
        },
      ],
    });
    tools = makeLegalMcpTools({
      article: makeV2ArticleReader(db, gate),
      articleLocations: outlineReader.articleLocations,
      acts,
      graph,
      outline,
      searchDeps,
      resolveDeps,
      clientBaseUrl: 'https://t',
      v2: true,
    });
  };

  beforeAll(async () => {
    assertThrowawayTarget(TARGET_URL, TARGET_DB);
    setup = new pg.Client({ connectionString: TARGET_URL });
    await setup.connect();
    const before = await q(
      `select count(*)::int as n from pg_namespace where nspname in ('legal', 'legal_v2')`
    );
    if ((before.rows[0] as { n: number }).n !== 0) throw new Error('target is not empty');
    db = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: TARGET_URL, max: 2 }) }),
    });
    const root = process.env['SCRAPPER_REPO_ROOT'] ?? '';
    if (root === '') throw new Error('SCRAPPER_REPO_ROOT is required for the pinned migration');
    const full = path.join(root, 'src', 'db', 'prod-migrations', MIGRATION);
    const actual = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    if (actual !== MIGRATION_SHA256) throw new Error(`migration drift: ${MIGRATION} ${actual}`);
    const mod = (await import(pathToFileURL(full).href)) as {
      up: (d: Kysely<unknown>) => Promise<void>;
    };
    await mod.up(db as unknown as Kysely<unknown>);
    await q(LEGACY_STUB);
    await seed(q);

    mount();
  }, 120_000);

  afterAll(async () => {
    await db?.destroy();
    await setup?.end();
  });

  const gql = async (source: string): Promise<Record<string, unknown>> => {
    const res = await graphql({ schema, source });
    expect(res.errors ?? []).toEqual([]);
    return res.data as Record<string, unknown>;
  };

  it('serves an act the old corpus lacks with every bridged fact null, never zero or empty', async () => {
    const data = await gql(`{ legalAct(actId: "8") {
      actId status statusEvidence inDegree amendedAfterPublication dataSource bridgedFields
      timeline { kind } timelineComplete
      links(direction: IN) { edges { relation } } incomingAnchors { totalCount }
      newerNotAvailable versionProvenance { amendedAfterPublication } } }`);
    expect(data['legalAct']).toEqual({
      actId: '8',
      status: null,
      statusEvidence: null,
      inDegree: null,
      amendedAfterPublication: null,
      dataSource: 'legal_v2',
      bridgedFields: [],
      timeline: null,
      timelineComplete: null,
      links: null,
      incomingAnchors: null,
      newerNotAvailable: 0,
      versionProvenance: { amendedAfterPublication: null },
    });
    const mcp = tools.find((t) => t.name === 'get_legal_act');
    const out = (await mcp?.handler({ actId: '8' })) as unknown as {
      item: Record<string, unknown>;
      summary: string;
      meta: { caveats: string[] };
    };
    expect(out.item).toMatchObject({ status: null, statusEvidence: null, inDegree: null });
    expect(out.summary).toContain('status unknown');
    expect(out.summary).not.toContain('status: necunoscut');
    expect(out.meta.caveats.join(' ')).not.toContain('versiunile publicate');
  });

  it('never shows a restricted act, on either end of a bridged fact', async () => {
    const data = await gql(`{
      restricted: legalAct(actId: "9") { actId }
      bridged: legalAct(actId: "7") {
        status inDegree
        links(direction: IN) { edges { sourceAct { actId } } }
        incomingAnchors { totalCount edges { node { sourceAct { actId } } } }
        timeline { relatedActId }
      }
      feed: legalRecentChanges(first: 20) { edges { node { actId sourceActId } } }
    }`);
    expect(data['restricted']).toBeNull();
    const bridged = data['bridged'] as Record<string, unknown>;
    expect(bridged['status']).toBe('MODIFICAT');
    expect(JSON.stringify(bridged)).not.toContain('"9"');
    expect((bridged['incomingAnchors'] as { totalCount: number }).totalCount).toBe(1);
    const feed = data['feed'] as {
      edges: { node: { actId: string; sourceActId: string | null } }[];
    };
    expect(feed.edges.map((e) => e.node.actId)).toEqual(['7']);
    expect(JSON.stringify(feed)).not.toContain('"9"');
    const issuers = await gql(`{ legalResolve(dim: "issuer", q: "secret") { value } }`);
    expect(issuers['legalResolve']).toEqual([]);
  });

  it('gates render metadata, link locators and image descriptions', async () => {
    const data = await gql(`{ legalAct(actId: "7") { documents { documentId readable
      render { renderStatus privacyClass generationToken textSha256 compilerVersion compiledAt chunkCount } } } }`);
    const docs = (data['legalAct'] as { documents: Record<string, unknown>[] }).documents;
    const byId = new Map(docs.map((d) => [d['documentId'], d]));
    expect(byId.get('f103')).toEqual({
      documentId: 'f103',
      readable: false,
      render: {
        renderStatus: 'content_unavailable',
        privacyClass: 'restricted',
        generationToken: '',
        textSha256: '',
        compilerVersion: '',
        compiledAt: '',
        chunkCount: null,
      },
    });
    expect(byId.has('f104')).toBe(false);
    const source = makeLegalRenderSourceV2(db);
    expect((await source.read('f103', 0))._unsafeUnwrapErr()).toMatchObject({
      reason: 'render_restricted',
    });
    expect((await source.read('f104', 0))._unsafeUnwrapErr()).toMatchObject({
      reason: 'render_not_found',
    });
    const body = (await source.read('f101', 0))._unsafeUnwrap();
    const text = JSON.stringify(body.tldf);
    expect(text).not.toContain('Imagine secreta');
    expect(text).not.toContain('/777');
    expect(body.extraMeta?.['servedForm']).toMatchObject({
      documentId: 'f101',
      versionKind: 'consolidare',
      caveat: 'unofficial_consolidation',
      portalLabelDate: '2024-03-01',
      sourceUrl: 'https://legislatie.just.ro/Public/DetaliiDocumentAfis/5101',
    });
    expect((await source.read('f105', 0))._unsafeUnwrapErr()).toMatchObject({
      renderStatus: 'label_missing',
    });
  });

  it('resolves an old page id by its preferred route, never falling through a held one', async () => {
    const source = makeLegalRenderSourceV2(db);
    expect((await source.read('5101', 0))._unsafeUnwrap().info.documentId).toBe('f101');
    expect((await source.read('5200', 0))._unsafeUnwrapErr()).toMatchObject({
      reason: 'render_unavailable',
    });
    const data = await gql(`{ legalAct(actId: "7") {
      a: resolveDocument(documentId: "5101") b: resolveDocument(documentId: "5200") } }`);
    // GraphQL and REST agree: page 5200's preferred route is held, so neither
    // falls through to the bound detail route.
    expect(data['legalAct']).toEqual({ a: 'f101', b: null });
    const other = await gql(`{ legalAct(actId: "8") { resolveDocument(documentId: "5101") } }`);
    expect(other['legalAct']).toEqual({ resolveDocument: null });
  });

  it('verifies search hits against the current public unit, provision and chunks', async () => {
    const verifier = makeLegalV2HitVerifier(db);
    const use = (
      formId: string,
      unitId: string,
      provisionSeq: number | null,
      charEnd = 3,
      contentKey: string | null = 'k1:abc'
    ) => ({ formId, unitId, provisionSeq, charStart: 0, charEnd, contentKey });
    const res = await verifier.verifyUses([
      { key: 0, actId: '7', uses: [use('101', '99', 0), use('101', '2', 0)] },
      { key: 1, actId: '7', uses: [use('101', '99', 0)] },
      { key: 2, actId: '7', uses: [use('101', '2', 1)] },
      { key: 3, actId: '7', uses: [use('103', '3', 0)] },
      { key: 4, actId: '9', uses: [use('901', '9', 0)] },
      { key: 5, actId: '7', uses: [use('101', '2', 0, 4)] },
      { key: 6, actId: '7', uses: [use('101', '2', 0, 3, 'k1:other')] },
    ]);
    const verified = res._unsafeUnwrap();
    expect([...verified.keys()].sort()).toEqual([0, 6]);
    // The verified occurrence (the second use), not the exporter's first use.
    expect(verified.get(0)).toMatchObject({
      use: { unitId: '2' },
      address: 'art:1',
      label: 'Articolul 1',
      inArticle: true,
      sameWording: true,
      servedForm: {
        documentId: 'f101',
        caveat: 'unofficial_consolidation',
        sourceUrl: 'https://legislatie.just.ro/Public/DetaliiDocumentAfis/5101',
      },
    });
    expect(verified.get(6)?.sameWording).toBe(false);
  });

  it.each([
    ['articol', null, true],
    ['ART', null, true],
    ['alineat', 'art:5/alin:2', true],
    ['punct', 'anexa:1/art:5', true],
    ['alineat', 'cap:1/art:5/alin:2', true],
    ['punct', 'pct:2/art:5', true],
    ['punct', 'pct:II/pct:10', false],
    ['litera', 'cap:IV/lit:A', false],
    ['litera', null, false],
    ['anexa', 'part:1', false],
  ])('knows a provision of kind %s at %s for an article: %s', async (kind, address, inArticle) => {
    const trx = await db.startTransaction().execute();
    try {
      // units are sealed; the test alone writes past their guard
      await sql`set local session_replication_role = replica`.execute(trx);
      await sql`update legal_v2.unit_provisions set kind = ${kind}, address = ${address}
        where unit_id = 2 and provision_seq = 0`.execute(trx);
      const verified = await makeLegalV2HitVerifier(trx).verifyUses([
        {
          key: 0,
          actId: '7',
          uses: [
            {
              ...{ formId: '101', unitId: '2', provisionSeq: 0 },
              ...{ charStart: 0, charEnd: 3, contentKey: 'k1:abc' },
            },
          ],
        },
      ]);
      expect(verified._unsafeUnwrap().get(0)?.inArticle).toBe(inArticle);
    } finally {
      await trx.rollback().execute();
    }
  });

  it('verifies text outside every provision by its unit, and nothing over a withheld provision', async () => {
    const outside = (formId: string, unitId: string, charStart: number, charEnd: number) => ({
      ...{ formId, unitId, provisionSeq: null, charStart, charEnd, contentKey: null },
    });
    const verified = (
      await makeLegalV2HitVerifier(db).verifyUses([
        { key: 0, actId: '7', uses: [outside('106', '6', 0, 2)] },
        // a replaced unit, a restricted act, a range past the text
        { key: 1, actId: '7', uses: [outside('106', '99', 0, 2)] },
        { key: 2, actId: '9', uses: [outside('901', '9', 0, 2)] },
        { key: 3, actId: '7', uses: [outside('106', '6', 0, 4_000)] },
        // unit 2 holds a withheld provision over this range
        { key: 4, actId: '7', uses: [outside('101', '2', 0, 2)] },
      ])
    )._unsafeUnwrap();
    expect([...verified.keys()]).toEqual([0]);
    expect(verified.get(0)).toMatchObject({
      ...{ path: null, address: null, label: null, inArticle: false, sameWording: true },
      ...{ charStart: 0, charEnd: 2, servedForm: { documentId: 'f106' } },
    });
  });

  it('reads the newest version with text alone when asked for it', async () => {
    const read = makeLegalRenderRepoV2(db).mastheadsForActs;
    const all = (await read?.(['7', '10']))?._unsafeUnwrap();
    const newest = (await read?.(['7', '10'], { newestOnly: true }))?._unsafeUnwrap();
    expect([...(all?.get('7')?.keys() ?? [])]).toContain('f101');
    expect([...(newest?.get('7')?.entries() ?? [])]).toEqual([
      ['f106', all?.get('7')?.get('f106')],
    ]);
    expect(newest?.get('10')?.size).toBe(1);
  });

  it('shows no passage of an act whose placement cannot be read', async () => {
    const facts = makePassageActs(v2Acts, makeLegalRenderRepoV2(db));
    const read = await facts!(['7']);
    expect(read.isErr() || read.value.get('7')?.open === false).toBe(true);
    const result = await searchLegalV2Engine(
      {
        engine: fakedEngine,
        acts: v2Acts,
        verifier: makeLegalV2HitVerifier(db),
        passageActs: facts!,
        clientBaseUrl: 'https://t',
      },
      { q: 'art', filter: {}, channel: 'auto', includeHistorical: true, limit: 20 }
    );
    const { acts, sections } = result._unsafeUnwrap();
    expect(acts.map((h) => h.act.actId)).toContain('7');
    expect(sections.map((x) => x.snippet)).toEqual([null]);
  });

  it('answers with the newest version of a wording that several hold', async () => {
    const trx = await db.startTransaction().execute();
    try {
      await sql`set local session_replication_role = replica`.execute(trx);
      const pair = pairHits[0]!.uses[0]!;
      const uses = [pair, { ...pair, formId: '101', unitId: '2', charEnd: 3 }];
      const served = async (date: string | null) => {
        await sql`update legal_v2.forms set portal_order_date = ${date}::date where form_id = 101`.execute(
          trx
        );
        return (await makeLegalV2HitVerifier(trx).verifyUses([{ key: 0, actId: '7', uses }]))
          ._unsafeUnwrap()
          .get(0)?.servedForm.documentId;
      };
      // form 106 is of 2025-05-06
      expect(await served('2024-03-01')).toBe('f106');
      expect(await served('2026-03-01')).toBe('f101');
      expect(await served(null)).toBe('f106');
    } finally {
      await trx.rollback().execute();
    }
  });

  it('serves the section from the verified occurrence, with the served form and its link', async () => {
    const data = await gql(`{ legalSearch(q: "art", channel: sections, includeHistorical: true) {
      sections { documentId nodePath nodeLabel snippet portalDeepLink
        servedForm { documentId caveat sourceUrl amendedAfterPublication } }
      sectionsTotal unhydratedHits } }`);
    expect(data['legalSearch']).toEqual({
      sections: [
        {
          documentId: 'f101',
          // The outline's path of the provision (its render block), not the parser address.
          nodePath: 'b1',
          nodeLabel: 'Articolul 1',
          snippet: '<em>Art</em>',
          portalDeepLink: `https://t/legislation/acts/7?doc=${encodeURIComponent('"f101"')}`,
          servedForm: {
            documentId: 'f101',
            caveat: 'unofficial_consolidation',
            sourceUrl: 'https://legislatie.just.ro/Public/DetaliiDocumentAfis/5101',
            // D7b's and D10b's modifica: D9's comes from the restricted act 9.
            amendedAfterPublication: 2,
          },
        },
      ],
      sectionsTotal: null,
      unhydratedHits: 0,
    });
  });

  it('serves a dated pair through its header, both page routes, and ordered physical chunks', async () => {
    const source = makeLegalRenderSourceV2(db);
    const rows: TldfPhysicalRow[] = [];
    for (const [i, id] of ['5108', 'f106', '5106', 'f106'].entries()) {
      const { kind, info, tldf, extraMeta } = (await source.read(id, i))._unsafeUnwrap();
      expect(info).toMatchObject({ documentId: 'f106', chunkCount: 4, textSha256: sha(PAIR_TEXT) });
      expect(extraMeta?.['servedForm']).toMatchObject({
        portalLabelRaw: 'Consolidarea din 06.05.2025',
        portalLabelDate: '2025-05-06',
        caveat: 'unofficial_consolidation',
        sourceUrl: portalUrl('5106'),
      });
      expect(kind).toBe(i === 0 ? 'manifest' : 'chunk');
      const payload = tldf as unknown as TldfPhysicalRow['payload'];
      rows.push({
        chunkIndex: i,
        chunkCount: 4,
        blockId: 'blocks' in payload ? payload.blocks[0]!.id : null,
        payload,
      });
    }
    const envelope = reassembleTldf(rows)._unsafeUnwrap();
    expect(provenFold(envelope)._unsafeUnwrap()).toBe(PAIR_TEXT);
    expect(envelope.contains_non_bmp).toBe(true);
    expect(envelope.shape).toBe('standard_articles');
    expect(envelope.accounting.emitted_chars + envelope.accounting.separator_chars).toBe(
      PAIR_TEXT.length
    );
    expect(envelope.marks.map((m) => [m.ordinal, m.span, m.link?.href])).toEqual([
      [0, [0, 5], portalUrl('5108')],
      [1, [HEADER.length + 6, HEADER.length + 9], '#1.id_art1'],
    ]);
    expect(JSON.stringify(envelope.blocks)).not.toContain('hidden header image');
    const bodyArticle = envelope.blocks.find((b) => b.id === '1.1');
    expect(bodyArticle).toMatchObject({
      source_element_id: '1.id_art1',
      children: [{ id: '1.1.1', asset: { alt: 'body image', sha256: sha('image') } }],
    });
    expect((await source.read('f106', 4))._unsafeUnwrapErr()).toMatchObject({
      reason: 'render_not_found',
    });

    const result = await gql(`{ legalAct(actId: "7") { canonical { documentId readable sourceUrl
      render { renderStatus generationToken textSha256 chunkCount } } } }`);
    // GraphQL serves the opaque generation token, never the text hash (deprecated textSha256 is
    // its alias): a public hash of the unmasked text would confirm a CNP the API masks.
    const head = (await source.read('f106', 0))._unsafeUnwrap().info;
    const token = legalGenerationToken(head);
    expect(token).toMatch(/^gen1:f106:\d+:/u);
    expect(result['legalAct']).toEqual({
      canonical: {
        documentId: 'f106',
        readable: true,
        sourceUrl: portalUrl('5106'),
        render: {
          renderStatus: 'served',
          generationToken: token,
          textSha256: token,
          chunkCount: 4,
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain(sha(PAIR_TEXT));

    // The pair over HTTP: the manifest and every chunk carry the same token in both head slots,
    // and neither the folded text hash nor the composition digest appears in any raw body.
    const internalDigest = (rows[0]?.payload as unknown as { generation: { body_sha256: string } })
      .generation.body_sha256;
    expect(internalDigest).toMatch(/^[0-9a-f]{64}$/u);
    const http = fastifyLib({ logger: false });
    await http.register(makeLegalRoutes({ render: makeLegalRenderRepoV2(db), source }), {
      prefix: '/api/v1/legal',
    });
    try {
      for (const i of [0, 1, 2, 3]) {
        const res = await http.inject({
          url:
            i === 0
              ? '/api/v1/legal/documents/f106/render'
              : `/api/v1/legal/documents/f106/render/chunks/${String(i)}`,
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).not.toContain(sha(PAIR_TEXT));
        expect(res.body).not.toContain(internalDigest);
        const served = res.json<{
          data: { tldf: { text_sha256: string; generation: { body_sha256: string } } };
          meta: { generationToken: string };
        }>();
        expect(served.meta.generationToken).toBe(token);
        expect(served.data.tldf.text_sha256).toBe(token);
        expect(served.data.tldf.generation.body_sha256).toBe(token);
      }
    } finally {
      await http.close();
    }
  });

  it('translates outline, presentation nodes and verified search ranges into the same UTF-16 text', async () => {
    const outline = makeLegalOutlineRepoV2(db);
    const headings = (
      await outline.outline({ documentId: 'f106', maxDepth: 7, page: { first: 9 } })
    )._unsafeUnwrap().items;
    expect(
      headings.map((e) => [e.path, e.numberKey, PAIR_TEXT.slice(e.charStart!, e.charEnd!)])
    ).toEqual([
      ['0.1', '1', HEADER],
      ['1.1', '1', 'articol'],
    ]);
    for (const [path, end] of [
      ['0.1.1', HEADER.length],
      ['1.1.1', PAIR_TEXT.length],
    ] as const) {
      expect((await outline.entryByPath('5108', path))._unsafeUnwrap()).toMatchObject({
        documentId: 'f106',
        nodeKind: 'imagine',
        depth: null,
        charStart: end,
        charEnd: end,
      });
    }
    const result =
      await gql(`{ legalSearch(q: "pereche", channel: sections, includeHistorical: true) {
      sections { sectionKey nodePath nodeLabel charStart charEnd servedForm { documentId sourceUrl } } } }`);
    expect(result['legalSearch']).toEqual({
      sections: [
        // Each section names the outline's namespaced path; both carry the FORM's source,
        // the header capture, never the body page.
        {
          sectionKey: 'unit:6:seq:0',
          nodePath: '0.1',
          nodeLabel: 'Antet',
          charStart: 0,
          charEnd: 5,
          servedForm: { documentId: 'f106', sourceUrl: portalUrl('5106') },
        },
        {
          sectionKey: 'unit:7:seq:1',
          nodePath: '1.1',
          nodeLabel: 'Articolul 1',
          charStart: HEADER.length + 6,
          charEnd: HEADER.length + 9,
          servedForm: { documentId: 'f106', sourceUrl: portalUrl('5106') },
        },
      ],
    });
    // From the returned ranges, not the fixture's constants: the header's heading ends where
    // the one boundary character sits, and the body section's range reads its own word.
    const headerEnd = headings[0]?.charEnd ?? -1;
    expect(headerEnd).toBe(HEADER.length);
    expect(PAIR_TEXT.slice(headerEnd, headerEnd + 1)).toBe('\n');
    const bodySection = (
      result['legalSearch'] as { sections: { charStart: number; charEnd: number }[] }
    ).sections[1];
    expect(PAIR_TEXT.slice(bodySection?.charStart ?? 0, bodySection?.charEnd ?? 0)).toBe('art');
    expect(PAIR_TEXT.slice(headerEnd + 1, bodySection?.charStart ?? 0)).toBe('Corp ');
    const invalid = (
      await makeLegalV2HitVerifier(db).verifyUses([
        {
          key: 0,
          actId: '7',
          uses: [
            { ...pairHits[0]!.uses[0]!, charStart: HEADER.length - 1, charEnd: HEADER.length + 2 },
            { ...pairHits[1]!.uses[0]!, unitId: '6' },
          ],
        },
      ])
    )._unsafeUnwrap();
    expect(invalid.size).toBe(0);
    // A highlight across the boundary is two ranges, one per component, each verified in its
    // own unit and placed in form coordinates on either side of the newline.
    const across = (
      await makeLegalV2HitVerifier(db).verifyUses([
        {
          key: 0,
          actId: '7',
          uses: [{ ...pairHits[0]!.uses[0]!, charStart: 3, charEnd: 5 }],
        },
        { key: 1, actId: '7', uses: [pairHits[1]!.uses[0]!] },
      ])
    )._unsafeUnwrap();
    const ranges = [0, 1].map((k) => [across.get(k)?.charStart, across.get(k)?.charEnd]);
    expect(ranges).toEqual([
      [3, 5],
      [HEADER.length + 6, HEADER.length + 9],
    ]);
    expect(PAIR_TEXT.slice(3, 5)).toBe(HEADER.slice(3, 5));
    expect(PAIR_TEXT.slice(5, HEADER.length + 6)).toContain('\n');
  });

  it('drops a reference mark whose link occurrence is withheld, and renumbers the rest', async () => {
    const trx = await db.startTransaction().execute();
    try {
      await sql`update legal_v2.unit_links set privacy_class = 'restricted'
                 where unit_id = 7 and ordinal = 0`.execute(trx);
      const manifest = (await makeLegalRenderSourceV2(trx).read('f106', 0))._unsafeUnwrap();
      const marks = (manifest.tldf as { marks: { ordinal: number; span: number[] }[] }).marks;
      expect(marks.map((m) => [m.ordinal, m.span])).toEqual([[0, [0, 5]]]);
    } finally {
      await trx.rollback().execute();
    }
  });

  it('reads forms afresh for each call, never through a read still in flight for another', async () => {
    const trx = await db.startTransaction().execute();
    try {
      const acts = makeLegalActsRepoV2({
        db: trx,
        legacy: makeLegalActsRepo(trx, makeV2BridgeGate(trx)),
        today: () => '2026-11-20',
      });
      // One connection runs statements in the order they are issued: A's read, the
      // restriction, then B's read. Before, B shared A's read while it was in flight and got
      // A's verdict, taken before the restriction.
      const a = acts.listDocuments('7');
      const restrict = sql`update legal_v2.form_components set privacy_class = 'restricted'
                            where unit_id = 7`.execute(trx);
      const b = acts.listDocuments('7');
      await restrict;
      const pairOf = (docs: readonly { documentId: string }[]) =>
        docs.find((d) => d.documentId === 'f106');
      expect(pairOf((await a)._unsafeUnwrap())).toMatchObject({ readable: true });
      expect(pairOf((await b)._unsafeUnwrap())).toMatchObject({ readable: false, sourceUrl: null });
    } finally {
      await trx.rollback().execute();
    }
  });

  it('returns a section only when the outline confirms its act, composition and unit', async () => {
    const reader = makeV2OutlineReader(db);
    const hits = pairHits.map((h, key) => ({ ...h, key }));
    const verifier = (paths: Parameters<typeof makeLegalV2HitVerifier>[1]) =>
      makeLegalV2HitVerifier(db, paths);
    const uses = [
      ...(await verifier(reader.provisionPaths).verifyUses(hits))._unsafeUnwrap().values(),
    ];
    expect(uses.length).toBe(2);
    const confirm = async (
      paths: Parameters<typeof makeLegalV2HitVerifier>[1],
      actId = '7'
    ): Promise<(string | null)[]> =>
      Promise.all(
        uses.map(async (u) => (await verifier(paths).confirmPath!(actId, u))._unsafeUnwrap())
      );
    // Control: the outline of the composition the verification read names both sections.
    expect(await confirm(reader.provisionPaths)).toEqual(['0.1', '1.1']);
    const altered = (change: (p: V2ProvisionPaths) => V2ProvisionPaths) => async (id: string) =>
      (await reader.provisionPaths(id)).map((p) => (p === null ? null : change(p)));
    // Another composition (a body replaced between the two reads).
    expect(
      await confirm(altered((p) => ({ ...p, compositionDigest: 'another composition' })))
    ).toEqual([null, null]);
    // The form moved to another act by an identity publication, same composition.
    expect(await confirm(altered((p) => ({ ...p, actId: '8' })))).toEqual([null, null]);
    expect(await confirm(reader.provisionPaths, '8')).toEqual([null, null]);
    // A serving unit withdrawn and restored under another id, same composition.
    expect(
      await confirm(
        altered((p) => ({
          ...p,
          unitIds: new Map([
            [0, '6'],
            [1, '70'],
          ]),
        }))
      )
    ).toEqual(['0.1', null]);
    // A form the outline no longer reads (restricted between the two reads).
    expect(await confirm(() => Promise.resolve(ok(null)))).toEqual([null, null]);
  });

  it('reads no outline to verify, and one per section it returns', async () => {
    const reader = makeV2OutlineReader(db);
    const asked: string[] = [];
    const counting: Parameters<typeof makeLegalV2HitVerifier>[1] = (id) => {
      asked.push(id);
      return reader.provisionPaths(id);
    };
    const verifier = makeLegalV2HitVerifier(db, counting);
    // A section whose wording the index records in two verifiable forms (a passage repeated
    // across versions), and the pair's two sections.
    const candidate = {
      ...sectionHit,
      key: 0,
      uses: [
        {
          formId: '101',
          unitId: '2',
          provisionSeq: 0,
          charStart: 0,
          charEnd: 3,
          contentKey: 'k1:abc',
        },
        {
          formId: '106',
          unitId: '7',
          provisionSeq: 1,
          charStart: 5,
          charEnd: 8,
          contentKey: 'k1:article',
        },
      ],
    };
    const out = (
      await verifier.verifyUses([candidate, ...pairHits.map((h, i) => ({ ...h, key: i + 1 }))])
    )._unsafeUnwrap();
    expect(out.size).toBe(3);
    expect(asked).toEqual([]);
    const first = out.get(0);
    // of the two the newer version answers
    expect(first?.servedForm.documentId).toBe('f106');
    expect((await verifier.confirmPath!('7', first!))._unsafeUnwrap()).not.toBeNull();
    expect(asked).toEqual(['f106']);
  });

  it("reads the first component's masthead subtitle behind the render gate (decision 2026-12-04)", async () => {
    const masthead = (subtitle: string): string =>
      JSON.stringify({
        format: 'tldf-unit',
        format_version: '1',
        offset_unit: 'utf16_code_unit',
        contains_non_bmp: false,
        shape: 'paragraph_stream',
        blocks: [
          {
            id: 'r0',
            kind: 'titlu_act',
            type: 'DEN',
            span: [0, 4],
            content: [{ text: 'LEGE', span: [0, 4] }],
          },
          {
            id: 'r1',
            kind: 'subtitlu_act',
            type: 'HDR',
            span: [4, 5 + subtitle.length],
            content: [{ text: subtitle, span: [5, 5 + subtitle.length], sep: '\n' }],
          },
          {
            id: 'r2',
            kind: 'paragraf',
            type: 'PAR',
            span: [5 + subtitle.length, 9 + subtitle.length],
            content: [{ text: 'Text', span: [5 + subtitle.length, 9 + subtitle.length] }],
          },
        ],
        marks: [],
      });
    const read = async (trx: Kysely<ProdDatabase>, actIds: string[]) =>
      (await makeLegalRenderRepoV2(trx).mastheadsForActs?.(actIds))?._unsafeUnwrap();
    const trx = await db.startTransaction().execute();
    try {
      const before = await read(trx, ['7', '9', '999', 'x']);
      // served forms of public acts only: act 9 is restricted; neither fixture body has a line under its title
      expect([...(before?.keys() ?? [])]).toEqual(['7']);
      const forms7 = before?.get('7');
      const nothing = { title: null, subtitle: null, lines: [], correction: false, cut: false };
      for (const id of ['f101', 'f106']) {
        expect({ ...forms7?.get(id), title: null }).toEqual(nothing);
      }
      expect(forms7?.has('f103')).toBe(false);
      expect(forms7?.has('f105')).toBe(false);
      expect([...(forms7?.values() ?? [])].every((m) => m.subtitle === null)).toBe(true);
      await sql`set local session_replication_role = replica`.execute(trx);
      await sql`update legal_v2.unit_render set body = ${masthead('privind registrul public')}
                 where unit_id = 2 and chunk_seq = 0`.execute(trx);
      // the pair: the header (ordinal 0) gives the subject, never the body's own masthead
      await sql`update legal_v2.unit_render set body = ${masthead('privind Codul de test')}
                 where unit_id = 6 and chunk_seq = 0`.execute(trx);
      await sql`update legal_v2.unit_render set body = ${masthead('(Legea nr. 1/2000)')}
                 where unit_id = 7 and chunk_seq = 0`.execute(trx);
      const after = (await read(trx, ['7']))?.get('7');
      expect(servedSubject('OPEN', after?.get('f101') ?? nothing)).toBe('privind registrul public');
      expect(servedSubject('OPEN', after?.get('f106') ?? nothing)).toBe('privind Codul de test');
      expect([...(after?.keys() ?? [])].sort()).toEqual([...(forms7?.keys() ?? [])].sort());
      // a form of address on ANY served form closes the act (owner, 2026-12-04)
      const firm = { group: 'rule-making', kind: 'new_rules', weak: false };
      expect(actIndexing(firm, [...(after?.values() ?? [])])).toBe('OPEN');
      await sql`update legal_v2.unit_render set body = ${masthead('privind numirea domnului X')}
                 where unit_id = 6 and chunk_seq = 0`.execute(trx);
      const marked = (await read(trx, ['7']))?.get('7');
      expect(actIndexing(firm, [...(marked?.values() ?? [])])).toBe('CLOSED');
      // only the leading masthead blocks are read (LEG-1FP4): a block after them that the stored-block
      // contract refuses no longer hides the subtitle, and a marked subtitle there still closes the act
      const afterMasthead = (subtitle: string): string => {
        const body = masthead(subtitle);
        expect(body).toContain('"kind":"paragraf"');
        return body.replace('"kind":"paragraf"', '"kind":"not_a_tldf_kind"');
      };
      await sql`update legal_v2.unit_render set body = ${afterMasthead('privind registrul public')}
                 where unit_id = 2 and chunk_seq = 0`.execute(trx);
      await sql`update legal_v2.unit_render set body = ${afterMasthead('privind numirea domnului X')}
                 where unit_id = 6 and chunk_seq = 0`.execute(trx);
      const lenient = (await read(trx, ['7']))?.get('7');
      expect(servedSubject('OPEN', lenient?.get('f101') ?? nothing)).toBe(
        'privind registrul public'
      );
      expect(lenient?.get('f106')?.subtitle).toBeTruthy();
      expect(actIndexing(firm, [...(lenient?.values() ?? [])])).toBe('CLOSED');
      // a masthead block that breaks the contract still gives no subtitle, as before
      const badSubtitle = masthead('privind registrul public').replace(
        '"type":"HDR"',
        `"type":"${'X'.repeat(17)}"`
      );
      expect(badSubtitle).toContain('X'.repeat(17));
      await sql`update legal_v2.unit_render set body = ${badSubtitle} where unit_id = 2 and chunk_seq = 0`.execute(
        trx
      );
      const kept = (await read(trx, ['7']))?.get('7')?.get('f101');
      expect({ ...kept, title: null }).toEqual({ ...nothing, cut: true });
      // the title before the bad block is kept
      expect(kept?.title?.kind).toBe('titlu_act');
      // the plain lines between the title and the issuer are read beside the subtitle (owner, 2026-12-23)
      const plain = (...blocks: readonly (readonly [string, string])[]): string => {
        let at = 0;
        return JSON.stringify({
          format: 'tldf-unit',
          format_version: '1',
          offset_unit: 'utf16_code_unit',
          contains_non_bmp: false,
          shape: 'paragraph_stream',
          blocks: blocks.map(([kind, text], n) => {
            const span = [at, at + text.length];
            at += text.length;
            return { id: `r${String(n)}`, kind, type: 'PAR', span, content: [{ text, span }] };
          }),
          marks: [],
        });
      };
      const readLines = async (...blocks: readonly (readonly [string, string])[]) => {
        await sql`update legal_v2.unit_render set body = ${masthead('privind registrul public')}
                   where unit_id = 6 and chunk_seq = 0`.execute(trx);
        await sql`update legal_v2.unit_render set body = ${plain(...blocks)}
                   where unit_id = 2 and chunk_seq = 0`.execute(trx);
        const forms = (await read(trx, ['7']))?.get('7');
        return {
          lines: forms?.get('f101')?.lines.map((b) => b.content?.[0]?.text),
          subtitle: forms?.get('f101')?.subtitle?.content?.[0]?.text,
          subject: servedSubject('OPEN', forms?.get('f101') ?? nothing),
          indexing: actIndexing(firm, [...(forms?.values() ?? [])]),
        };
      };
      const title = ['titlu_act', 'LEGE'] as const;
      const issuer = ['emitent', 'EMITENT'] as const;
      const line = ['paragraf', 'privind ceva'] as const;
      const person = ['paragraf', 'privind numirea domnului X'] as const;
      expect(await readLines(title, line, issuer, person)).toEqual({
        lines: ['privind ceva'],
        subtitle: undefined,
        subject: 'privind ceva',
        indexing: 'OPEN',
      });
      expect(await readLines(title, line, person, issuer)).toEqual({
        lines: ['privind ceva', 'privind numirea domnului X'],
        subtitle: undefined,
        subject: null,
        indexing: 'CLOSED',
      });
      expect(await readLines(title, ['subtitlu_act', 'privind ceva'], person, issuer)).toEqual({
        lines: ['privind numirea domnului X'],
        subtitle: 'privind ceva',
        subject: null,
        indexing: 'CLOSED',
      });
      const correction = ['titlu_act', 'RECTIFICARE nr. 1'] as const;
      expect(await readLines(correction, line, issuer)).toMatchObject({ subject: null });
      // a line that breaks the stored-block contract hides nothing that stands before it
      for (const [kind, subtitle] of [
        ['subtitlu_act', 'privind numirea domnului X'],
        ['paragraf', undefined],
      ] as const) {
        const body = plain(title, [kind, 'privind numirea domnului X'], ['paragraf', 'Y'], issuer);
        const cut = body.replace(
          '"id":"r2","kind":"paragraf"',
          '"id":"r2","kind":"paragraf","x":1'
        );
        const bad = cut.replace('"x":1,"type":"PAR"', `"type":"${'X'.repeat(17)}"`);
        expect(bad).toContain('X'.repeat(17));
        await sql`update legal_v2.unit_render set body = ${bad} where unit_id = 2 and chunk_seq = 0`.execute(
          trx
        );
        const kept = (await read(trx, ['7']))?.get('7')?.get('f101');
        expect(kept?.subtitle?.content?.[0]?.text).toBe(subtitle);
        expect(actIndexing(firm, [kept ?? nothing])).toBe('CLOSED');
      }
      // the act's own text is no masthead line: after the issuer, behind another kind, without an
      // issuer among the leading blocks, or without a title first
      const own = { lines: [], subtitle: undefined, subject: null, indexing: 'OPEN' };
      expect(await readLines(title, issuer, person)).toEqual(own);
      expect(await readLines(title, person, ['articol', 'Articolul 1'], issuer)).toEqual(own);
      expect(await readLines(title, person, person)).toEqual(own);
      const seven = Array.from({ length: 7 }, () => person);
      expect(await readLines(title, ...seven, issuer)).toEqual(own);
      expect(await readLines(person, issuer)).toEqual(own);
      await sql`update legal_v2.unit_render set body = ${afterMasthead('privind numirea domnului X')}
                 where unit_id = 6 and chunk_seq = 0`.execute(trx);
      // a body off the tldf-unit shape keeps the old lax read of the first 8 blocks, so it never loses a
      // subtitle the old read found: a top-level array, and `blocks` as a single object
      const wrapped = `[${masthead('privind registrul public')}]`;
      await sql`update legal_v2.unit_render set body = ${wrapped} where unit_id = 2 and chunk_seq = 0`.execute(
        trx
      );
      const asArray = (await read(trx, ['7']))?.get('7');
      expect(servedSubject('OPEN', asArray?.get('f101') ?? nothing)).toBe(
        'privind registrul public'
      );
      const marker = 'privind numirea domnului X';
      const single = JSON.stringify({
        format: 'tldf-unit',
        format_version: '1',
        offset_unit: 'utf16_code_unit',
        contains_non_bmp: false,
        shape: 'paragraph_stream',
        blocks: {
          id: 'r1',
          kind: 'subtitlu_act',
          type: 'HDR',
          span: [0, marker.length],
          content: [{ text: marker, span: [0, marker.length] }],
        },
        marks: [],
      });
      await sql`update legal_v2.unit_render set body = ${single} where unit_id = 2 and chunk_seq = 0`.execute(
        trx
      );
      const asObject = (await read(trx, ['7']))?.get('7');
      expect(asObject?.get('f101')?.subtitle).toBeTruthy();
      expect(actIndexing(firm, [asObject?.get('f101') ?? nothing])).toBe('CLOSED');
      // a structured body that is not JSON gives no subtitle, never a failed batch
      await sql`update legal_v2.unit_render set body = 'not json' where unit_id = 2 and chunk_seq = 0`.execute(
        trx
      );
      const broken = (await read(trx, ['7']))?.get('7');
      expect(broken?.get('f101')).toEqual(nothing);
      expect(servedSubject('OPEN', broken?.get('f106') ?? nothing)).toBeNull();
      // the batch is reread whole (LEG-1FP4): the other form's marked masthead still closes the act
      expect(broken?.get('f106')?.subtitle).toBeTruthy();
      expect([...(broken?.keys() ?? [])].sort()).toEqual([...(forms7?.keys() ?? [])].sort());
      expect(actIndexing(firm, [...(broken?.values() ?? [])])).toBe('CLOSED');
      // valid JSON that jsonb refuses (a \u0000 escape, SQLSTATE 22P05) is read the same way, and the
      // transaction stays usable after the savepoint
      await sql`update legal_v2.unit_render set body = ${masthead('privind registrul\u0000 public')}
                 where unit_id = 2 and chunk_seq = 0`.execute(trx);
      const nul = (await read(trx, ['7']))?.get('7');
      expect(nul?.get('f101')).toEqual(nothing);
      expect(nul?.get('f106')?.subtitle).toBeTruthy();
      expect(actIndexing(firm, [...(nul?.values() ?? [])])).toBe('CLOSED');
      // and so is a number beyond numeric's range (SQLSTATE 22003)
      const huge = masthead('privind registrul public').replace(
        '"span":[0,4]',
        '"span":[0,1e200000]'
      );
      expect(huge).toContain('1e200000');
      await sql`update legal_v2.unit_render set body = ${huge} where unit_id = 2 and chunk_seq = 0`.execute(
        trx
      );
      const overflow = (await read(trx, ['7']))?.get('7');
      expect(overflow?.get('f101')).toEqual(nothing);
      expect(overflow?.get('f106')?.subtitle).toBeTruthy();
      expect(actIndexing(firm, [...(overflow?.values() ?? [])])).toBe('CLOSED');
      // a text-only first component serves no subtitle
      await sql`update legal_v2.text_units set render_state = 'text_only' where unit_id = 2`.execute(
        trx
      );
      expect((await read(trx, ['7']))?.get('7')?.get('f101')).toEqual(nothing);
    } finally {
      await trx.rollback().execute();
    }
  });

  it('keeps a whole consolidation with the literal label and no date readable', async () => {
    const trx = await db.startTransaction().execute();
    try {
      await sql`update legal_v2.forms set portal_label_date = null,
                 portal_label_raw = 'Consolidarea din 01.03.2024' where form_id = 101`.execute(trx);
      expect(
        (await makeLegalRenderRepoV2(trx).renderInfo('f101'))._unsafeUnwrap()?.renderStatus
      ).toBe('served');
    } finally {
      await trx.rollback().execute();
    }
  });

  it('pins a cached hash to the composition when a new body is published', async () => {
    const trx = await db.startTransaction().execute();
    try {
      await sql`set local session_replication_role = replica`.execute(trx);
      const render = makeLegalRenderSourceV2(trx);
      expect((await render.read('f106', 3))._unsafeUnwrap().info.textSha256).toBe(sha(PAIR_TEXT));
      await sql`delete from legal_v2.form_components where unit_id = 8`.execute(trx);
      await sql`update legal_v2.form_components set unit_id = 8 where unit_id = 7`.execute(trx);
      await sql`update legal_v2.form_sources set form_id = 106, component_slot = 'body' where capture_ref_id = 8`.execute(
        trx
      );
      await sql`update legal_v2.form_current set composition_digest = legal_v2.composition_digest(106) where form_id = 106`.execute(
        trx
      );
      const replaced = (await render.read('f106', 2))._unsafeUnwrap();
      expect(replaced.info).toMatchObject({ textSha256: sha(HEADER + '\nArt'), chunkCount: 3 });
      await sql`update legal_v2.form_components set privacy_class = 'restricted' where unit_id = 8`.execute(
        trx
      );
      expect((await render.read('f106', 1))._unsafeUnwrapErr()).toMatchObject({
        reason: 'render_restricted',
      });
    } finally {
      await trx.rollback().execute();
    }
  });

  it('links a page without an owner to the act whose version it is', async () => {
    const trx = await db.startTransaction().execute();
    try {
      await sql`set local session_replication_role = replica`.execute(trx);
      await sql`update legal_v2.unit_links set target_page_id = '5999',
        href = '~/../../../Public/DetaliiDocumentAfis/5999#A3', target_fragment = 'A3' where unit_id = 2`.execute(
        trx
      );
      await sql`insert into legal_v2.page_acts values ('5999', null, 'no_current_owner', 'public')`.execute(
        trx
      );
      await sql`insert into legal_v2.form_sources (binding_id, subject_kind, act_id, form_id, page_id,
        route, capture_ref_id, requested_url, body_sha256, is_latest, status, method, component_slot)
        values (5999, 'capture', 12, 120, '5999', 'afis', 5999, 'u', 'b', true, 'bound', 'rule', 'whole')`.execute(
        trx
      );
      const link = async () => {
        const read = await makeLegalRenderSourceV2(trx).read('f101', 0);
        const { marks } = read._unsafeUnwrap().tldf as { marks: { link?: unknown }[] };
        return marks[0]?.link;
      };
      expect(await link()).toEqual({
        kind: 'act',
        target_act_id: 12,
        target_document_id: 'f120',
        target_fragment: 'A3',
        href: 'https://legislatie.just.ro/Public/DetaliiDocumentAfis/5999#A3',
      });
      // no guess where raw names several acts, and nothing of what is not public or has ended
      for (const change of [
        sql`update legal_v2.page_acts set basis = 'several_acts' where page_id = '5999'`,
        sql`update legal_v2.page_acts set privacy_class = 'restricted' where page_id = '5999'`,
        sql`update legal_v2.form_sources set privacy_class = 'restricted' where page_id = '5999'`,
        sql`update legal_v2.form_sources set status = 'conflicting' where page_id = '5999'`,
        sql`update legal_v2.forms set privacy_class = 'restricted' where form_id = 120`,
        sql`update legal_v2.acts set privacy_class = 'restricted' where act_id = 12`,
        sql`update legal_v2.forms set ended = true where form_id = 120`,
      ]) {
        await sql`savepoint before_change`.execute(trx);
        await change.execute(trx);
        expect(await link()).toEqual({ kind: 'act' });
        await sql`rollback to savepoint before_change`.execute(trx);
      }
    } finally {
      await trx.rollback().execute();
    }
  });

  it('requires the whole unit to be the sole component', async () => {
    const trx = await db.startTransaction().execute();
    try {
      await sql`set local session_replication_role = replica`.execute(trx);
      await sql`insert into legal_v2.form_components (form_id, ordinal, slot, linked_page_id)
        values (101, 1, 'linked_annex', '5109')`.execute(trx);
      expect((await makeLegalRenderSourceV2(trx).read('f101', 0))._unsafeUnwrapErr()).toMatchObject(
        { renderStatus: 'composition_not_served' }
      );
    } finally {
      await trx.rollback().execute();
    }
  });

  it('rechecks withheld provisions in each component under the same composition digest', async () => {
    const trx = await db.startTransaction().execute();
    try {
      const outline = makeLegalOutlineRepoV2(trx);
      const paths = async () =>
        (await outline.outline({ documentId: 'f106', maxDepth: 7, page: { first: 8 } }))
          ._unsafeUnwrap()
          .items.map((e) => e.path);
      expect(await paths()).toEqual(['0.1', '1.1']);
      await sql`update legal_v2.unit_provisions set privacy_class = 'restricted' where unit_id = 7`.execute(
        trx
      );
      expect(await paths()).toEqual(['0.1']);
      expect((await outline.entryByPath('f106', '1.1'))._unsafeUnwrap()).toBeNull();
      await sql`update legal_v2.unit_provisions set privacy_class =
        case when unit_id = 6 then 'restricted' else 'public' end where unit_id in (6,7)`.execute(
        trx
      );
      expect(await paths()).toEqual(['1.1']);
    } finally {
      await trx.rollback().execute();
    }
  });

  it.each([
    [
      'restricted body',
      'restricted',
      sql`update legal_v2.form_components set privacy_class = 'restricted' where unit_id = 7`,
    ],
    [
      'restricted header unit',
      'restricted',
      sql`update legal_v2.text_units set privacy_class = 'restricted' where unit_id = 6`,
    ],
    [
      'restricted body chunk',
      'restricted',
      sql`update legal_v2.unit_render set privacy_class = 'restricted' where unit_id = 7 and chunk_seq = 1`,
    ],
    [
      'restricted composition',
      'restricted',
      sql`update legal_v2.form_current set privacy_class = 'restricted' where form_id = 106`,
    ],
    ['empty body', 'not_loaded', sql`delete from legal_v2.unit_render where unit_id = 7`],
    ['ended form', 'not_loaded', sql`update legal_v2.forms set ended = true where form_id = 106`],
    // Combined faults: privacy is decided before availability and shape.
    [
      'unsupported shape with a restricted component',
      'restricted',
      sql`with shape as (update legal_v2.form_components set slot = 'whole' where unit_id = 7 returning 1)
          update legal_v2.form_components set privacy_class = 'restricted' where unit_id = 6`,
    ],
    [
      'missing body with a restricted header chunk',
      'restricted',
      sql`with gone as (update legal_v2.form_components
                          set slot = 'missing_body', unit_id = null, linked_page_id = '5107'
                        where unit_id = 7 returning 1)
          update legal_v2.unit_render set privacy_class = 'restricted' where unit_id = 6`,
    ],
    [
      'unpublished composition',
      'not_loaded',
      sql`delete from legal_v2.form_current where form_id = 106`,
    ],
    [
      'whole plus a second text component',
      'composition_not_served',
      sql`update legal_v2.form_components set slot = 'whole' where unit_id = 6`,
    ],
    [
      'blank label wording',
      'label_missing',
      sql`update legal_v2.forms set portal_label_raw = '  ' where form_id = 106`,
    ],
    [
      'label of tabs and line breaks',
      'label_missing',
      sql`update legal_v2.forms set portal_label_raw = E'\t\n' where form_id = 106`,
    ],
    [
      'label wording alone',
      'label_missing',
      sql`update legal_v2.forms set portal_label_date = null where form_id = 106`,
    ],
    [
      'label date alone',
      'label_missing',
      sql`update legal_v2.forms set portal_label_raw = null where form_id = 106`,
    ],
    [
      'wrong form kind',
      'composition_not_served',
      sql`update legal_v2.forms set form_kind = 'republication' where form_id = 106`,
    ],
    [
      'body at ordinal two',
      'composition_not_served',
      sql`update legal_v2.form_components set ordinal = 2 where unit_id = 7`,
    ],
    [
      'extra annex',
      'composition_not_served',
      sql`insert into legal_v2.form_components (form_id, ordinal, slot, linked_page_id) values (106, 2, 'linked_annex', '5109')`,
    ],
    [
      'private source',
      'source_not_bound',
      sql`update legal_v2.form_sources set privacy_class = 'restricted' where capture_ref_id = 7`,
    ],
    [
      'wrong binding slot',
      'source_not_bound',
      sql`update legal_v2.form_sources set component_slot = 'header' where capture_ref_id = 7`,
    ],
    [
      'swapped body',
      'source_not_bound',
      sql`update legal_v2.form_components set unit_id = 8 where unit_id = 7`,
    ],
  ] as const)('rejects the %s fixture on every surface', async (fixture, status, change) => {
    const trx = await db.startTransaction().execute();
    try {
      await sql`set local session_replication_role = replica`.execute(trx);
      const outline = makeLegalOutlineRepoV2(trx);
      expect((await outline.entryByPath('f106', '0.1'))._unsafeUnwrap()).not.toBeNull();
      if (fixture === 'swapped body') {
        // Substitute the public text of f107, whose capture never supplied f106.
        await sql`delete from legal_v2.form_components where unit_id = 8`.execute(trx);
      }
      await change.execute(trx);
      const source = makeLegalRenderSourceV2(trx);
      const body = (await source.read('f106', 1))._unsafeUnwrapErr();
      expect(body).toMatchObject(
        status === 'restricted'
          ? { reason: 'render_restricted' }
          : { reason: 'render_unavailable', renderStatus: status }
      );
      expect((await makeLegalRenderRepoV2(trx).renderInfo('f106'))._unsafeUnwrap()).toMatchObject({
        renderStatus: status === 'restricted' ? 'content_unavailable' : status,
        textSha256: '',
        compilerVersion: '',
        compiledAt: '',
        chunkCount: null,
      });
      const acts = makeLegalActsRepoV2({
        db: trx,
        legacy: makeLegalActsRepo(trx, makeV2BridgeGate(trx)),
        today: () => '2026-11-20',
      });
      const documents = (await acts.listDocuments('7'))._unsafeUnwrap();
      const pair = documents.find((d) => d.documentId === 'f106');
      if (fixture === 'ended form') expect(pair).toBeUndefined();
      else expect(pair).toMatchObject({ readable: false, isCanonical: false });
      // A restricted verdict names no source at all; otherwise the header's, never the body's
      // page (the inconsistent "wrong binding slot" labels the body capture a header).
      if (status === 'restricted') expect(pair?.sourceUrl).toBeNull();
      else if (fixture !== 'ended form' && fixture !== 'wrong binding slot') {
        expect(pair?.sourceUrl).toBe(portalUrl('5106'));
      }
      // latest_any_kind: an unavailable f106 is still act 7's latest form, so no form is
      // canonical and f101 is the latest available; an ended f106 takes no part.
      expect(documents.find((d) => d.isCanonical)?.documentId).toBe(
        fixture === 'ended form' ? 'f101' : undefined
      );
      const def = (await acts.defaultFormsForActs?.(['7']))?._unsafeUnwrap().get('7');
      expect(def).toMatchObject(
        fixture === 'ended form'
          ? { posture: 'current', defaultFormId: '101' }
          : { posture: 'latest_not_available', chosenFormId: '106', latestAvailableFormId: '101' }
      );
      expect((await outline.entryByPath('f106', '0.1'))._unsafeUnwrap()).toBeNull();
      expect(
        (
          await makeLegalV2HitVerifier(trx).verifyUses(pairHits.map((h, key) => ({ ...h, key })))
        )._unsafeUnwrap().size
      ).toBe(0);
    } finally {
      await trx.rollback().execute();
    }
  });

  it('keeps the evidence, the citing acts and the outline fallback to what is public', async () => {
    const data = await gql(`{ legalAct(actId: "7") { statusEvidence
      links(direction: IN) { edges { sourceDocumentId sourceAct { actId } } } } }`);
    const act = data['legalAct'] as {
      statusEvidence: { abrogated_by: number[] };
      links: { edges: { sourceDocumentId: string; sourceAct: { actId: string } | null }[] };
    };
    expect(act.statusEvidence.abrogated_by).toEqual([7]);
    // Public NON-canonical citing documents stay, each with its act.
    expect(act.links.edges).toEqual([
      { sourceDocumentId: 'D10b', sourceAct: { actId: '10' } },
      { sourceDocumentId: 'D7b', sourceAct: { actId: '7' } },
    ]);
    const outline = makeLegalOutlineRepoV2(db);
    // Form 107 is served, but every provision at b1's span is withheld: the
    // legal block must not answer through the presentation fallback.
    expect((await outline.entryByPath('f107', 'b1'))._unsafeUnwrap()).toBeNull();
    expect((await outline.entryByPath('f101', 'b1'))._unsafeUnwrap()).toMatchObject({
      nodeKind: 'articol',
    });
    expect((await outline.entryByPath('f107', 'i1'))._unsafeUnwrap()).toMatchObject({
      nodeKind: 'imagine',
      depth: null,
    });
  });

  it('reports unknown references for an unbridged act over MCP', async () => {
    const links = tools.find((t) => t.name === 'get_legal_act_links');
    const out = (await links?.handler({ actId: '8' })) as unknown as {
      items: unknown[];
      meta: { known: boolean };
      summary: string;
    };
    expect(out).toMatchObject({ items: [], meta: { known: false } });
    expect(out.summary).toContain('references unknown');
  });

  it('runs every mounted client document against the fixture with no errors', async () => {
    const run = async (query: string, variables: Record<string, unknown>): Promise<void> => {
      const res = await graphql({ schema, source: query, variableValues: variables });
      expect(res.errors ?? []).toEqual([]);
    };
    // Monitorul-only documents are validated by the contract suite; Monitorul
    // is unchanged by the v2 source and stubbed here.
    for (const c of LEGAL_CLIENT_CASES) {
      if (c.monitorulOnly !== true) await run(c.query, c.variables);
    }
    const resolved = await graphql({
      schema,
      source: RESOLVE_DOCUMENT_QUERY,
      variableValues: { actId: '7', documentId: '5101' },
    });
    expect(resolved.data).toEqual({ legalAct: { actId: '7', resolveDocument: 'f101' } });
    // On the fixture's own ids: a bridged act, an unbridged act, a served form.
    for (const actId of ['7', '8']) {
      await run(ACT_DETAIL_QUERY, { actId, outFirst: 60, inFirst: 12, anchorsFirst: 12 });
    }
    await run(OUTLINE_QUERY, { documentId: 'f101', maxDepth: 7, first: 200, after: null });
  });

  it('finds a law by its everyday name, only under the citation the list was read with', async () => {
    const trx = await db.startTransaction().execute();
    try {
      await sql`insert into legal_v2.acts (act_id, act_natural_key, act_type, act_number, act_year,
                  issuer_slug, display_citation, identity_generation_seq, privacy_class) values
                (32323, 'lege:53:2003:', 'lege', '53', 2003, null, 'lege:53:2003:', 4, 'public'),
                (66150, 'lege:1:2001:', 'lege', '1', 2001, null, 'lege:1:2001:', 4, 'public'),
                (6753, 'lege:286:2009:', 'lege', '286', 2009, null, 'lege:286:2009:', 4, 'restricted')`.execute(
        trx
      );
      const acts = makeLegalActsRepoV2({
        db: trx,
        legacy: makeLegalActsRepo(trx, makeV2BridgeGate(trx)),
        today: () => '2026-11-20',
      });
      const named = async (name: string) =>
        (await resolveCitedAct(acts, { citation: name }))._unsafeUnwrap();
      expect(await named('CODUL MUNCII')).toMatchObject({
        displayCitation: 'Legea nr. 53/2003',
        everydayName: 'Codul muncii',
      });
      expect(await named('codul fiscal')).toBeNull();
      expect(await named('codul penal')).toBeNull();
    } finally {
      await trx.rollback().execute();
    }
  });

  it('names the citing act of a non-canonical document in the timeline', async () => {
    const data = await gql(`{ legalAct(actId: "7") { timeline { kind label relatedActId } } }`);
    const amendments = (
      data['legalAct'] as {
        timeline: { kind: string; label: string; relatedActId: string | null }[];
      }
    ).timeline.filter((e) => e.kind === 'amendment');
    // D10b is a NON-canonical document of act 10: act 10 is the amender, never
    // the target itself, and never a null act.
    expect(amendments).toContainEqual({
      kind: 'amendment',
      label: 'modificare prin Legea nr. 10/2023',
      relatedActId: '10',
    });
    expect(amendments.every((e) => e.relatedActId !== null)).toBe(true);
  });

  it("fills the citing acts' default document over MCP, from one batched read", async () => {
    const links = tools.find((t) => t.name === 'get_legal_act_links');
    const out = (await links?.handler({ actId: '7', direction: 'in' })) as unknown as {
      items: { edge: { sourceDocumentId: string }; sourceAct: Record<string, unknown> | null }[];
    };
    const byDoc = new Map(out.items.map((i) => [i.edge.sourceDocumentId, i.sourceAct]));
    // Act 10's latest form (a listed republication) has no text: no default, but the readable
    // older form travels with the citing act, from the same batch.
    expect(byDoc.get('D10b')).toMatchObject({
      actId: '10',
      canonicalDocumentId: null,
      defaultBasis: 'latest_not_available',
      latestDocumentId: 'f111',
      latestAvailableDocumentId: 'f110',
    });
    // Act 7's latest form is the readable header+body consolidation f106.
    expect(byDoc.get('D7b')).toMatchObject({
      actId: '7',
      canonicalDocumentId: 'f106',
      defaultBasis: 'current',
      latestDocumentId: 'f106',
      latestAvailableDocumentId: 'f106',
    });
  });

  it('serves the human citation, never the stored natural key', async () => {
    const data = await gql(`{
      bridged: legalAct(actId: "7") { displayCitation }
      unbridged: legalAct(actId: "8") { displayCitation }
      noNumber: legalAct(actId: "11") { displayCitation }
      directory: legalActs(first: 10) { edges { node { actId displayCitation } } }
      search: legalSearch(q: "art", includeHistorical: true) { acts { act { displayCitation } } }
      resolve: legalResolve(dim: "act", q: "legea 1/2020") { value label }
    }`);
    expect(data['bridged']).toEqual({ displayCitation: 'Legea nr. 1/2020' });
    expect(data['unbridged']).toEqual({ displayCitation: 'Legea nr. 2/2021' });
    expect(data['noNumber']).toEqual({ displayCitation: 'Decretul din 2001' });
    expect(JSON.stringify(data)).not.toMatch(/[a-z]+:[0-9]*:[0-9]*:/u);
    const mcp = tools.find((t) => t.name === 'get_legal_act');
    const out = (await mcp?.handler({ actId: '7' })) as unknown as {
      item: { displayCitation: string };
    };
    expect(out.item.displayCitation).toBe('Legea nr. 1/2020');
    const loaded = await makeLegalActLoader({ acts: v2Acts }).loadAct?.('11');
    expect(loaded).toMatchObject({ displayCitation: 'Decretul din 2001' });
  });

  it('agrees with the raw p2a_default_form (latest_any_kind) on the fixture, for several days', async () => {
    const root = process.env['SCRAPPER_REPO_ROOT'] ?? '';
    const sqlText = fs.readFileSync(path.join(root, FORM_STATES_SQL), 'utf8');
    const start = sqlText.indexOf('create or replace function portal_acts.p2a_default_form(');
    const fn = sqlText.slice(start, sqlText.indexOf('\n$$;', start) + 4);
    expect(createHash('sha256').update(fn).digest('hex')).toBe(DEFAULT_FORM_FN_SHA256);
    // The function verbatim, reading its per-form facts from a table the test
    // fills with the API's own facts (so the comparison is of the RULE).
    await q(`create schema test_oracle;
      create table test_oracle.states (lineage_id bigint, form_id bigint, form_kind text,
        form_key text, portal_order_date date, order_rank smallint, portal_list_position integer,
        max_page_id bigint, accepted boolean, body_resolved boolean, readable boolean);
      create function test_oracle.p2a_form_states(p_selection_seq bigint, p_lineage_id bigint)
        returns setof test_oracle.states language sql stable as
        $f$ select * from test_oracle.states where lineage_id = p_lineage_id $f$;`);
    await q(fn.replaceAll('portal_acts.', 'test_oracle.'));
    const actIds = ['7', '8', '10', '11', '12', '13', '14', '16'];
    const rows = (await readFormsForActs(db, actIds))._unsafeUnwrap();
    // The raw function never sees an ended form (p2a_form_states leaves it out); inserting one as
    // unreadable would let it win the date. Act 12's newest form is ended.
    expect(rows.some((r) => r.ended)).toBe(true);
    for (const r of rows.filter((x) => !x.ended)) {
      await q(
        `insert into test_oracle.states values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          r.act_id,
          r.form_id,
          r.form_kind,
          r.form_key,
          r.portal_order_date,
          r.order_rank,
          r.portal_list_position,
          r.max_page_id,
          r.accepted,
          r.body_resolved,
          r.readable,
        ]
      );
    }
    let compared = 0;
    for (const day of [null, '2019-06-01', '2021-01-01', '2023-06-01', '2026-11-20']) {
      for (const actId of actIds) {
        await q('begin');
        const res = await q(
          `select posture, form_id::text, chosen_form_id::text, latest_available_form_id::text,
                  position_date::text, forms_at_position, order_reviewed, tie_basis,
                  unavailable_at_or_after, later_other_kind, forms_without_position
             from test_oracle.p2a_default_form($1::bigint, $2::date, 0)`,
          [actId, day]
        );
        await q('commit');
        const sqlRow = res.rows[0] as Record<string, unknown>;
        const mine = computeDefaultForm(
          actId,
          rows.filter((r) => r.act_id === actId).map(toFormState),
          day
        );
        expect(
          {
            posture: mine.posture,
            form_id: mine.defaultFormId,
            chosen_form_id: mine.chosenFormId,
            latest_available_form_id: mine.latestAvailableFormId,
            position_date: mine.positionDate,
            forms_at_position: mine.formsAtPosition,
            order_reviewed: mine.orderReviewed,
            tie_basis: mine.tieBasis,
            unavailable_at_or_after: mine.newerNotAvailable,
            later_other_kind: mine.laterOtherKind,
            forms_without_position: mine.formsWithoutPosition,
          },
          `act ${actId} on ${String(day)}`
        ).toEqual(sqlRow);
        compared += 1;
      }
    }
    expect(compared).toBe(40);
    // The fixture exercises the policy: act 7's latest form is the readable
    // header+body consolidation f106; act 10's latest date holds a listed republication without
    // text over the unlisted original, so no form is current.
    // latestDocumentId: the form the rule picks as latest, with text or not.
    const latest = await gql(`{
      a7: legalAct(actId: "7") { latestDocumentId latestAvailableDocumentId canonicalDocumentId }
      a8: legalAct(actId: "8") { latestDocumentId defaultBasis }
      a10: legalAct(actId: "10") {
        latestDocumentId latestAvailableDocumentId canonicalDocumentId defaultOrderReviewed } }`);
    expect(latest).toEqual({
      a7: {
        latestDocumentId: 'f106',
        latestAvailableDocumentId: 'f106',
        canonicalDocumentId: 'f106',
      },
      a8: { latestDocumentId: null, defaultBasis: 'no_known_form' },
      a10: {
        latestDocumentId: 'f111',
        latestAvailableDocumentId: 'f110',
        canonicalDocumentId: null,
        defaultOrderReviewed: false,
      },
    });
    const def = (await v2Acts.defaultFormsForActs?.(['7', '10']))?._unsafeUnwrap();
    expect(def?.get('7')).toMatchObject({ posture: 'current', defaultFormId: '106' });
    expect(def?.get('10')).toMatchObject({
      posture: 'latest_not_available',
      chosenFormId: '111',
      latestAvailableFormId: '110',
      orderReviewed: false,
      tieBasis: 'listed_over_unlisted',
      newerNotAvailable: 1,
    });
  });

  it('keeps the bridged summary of an act without a readable default form under a domain filter', async () => {
    // Act 10: latest form without text, an older readable one (and a verified section in it).
    // Act 14: no v2 text at all. Both have a fiscal summary in the old corpus; act 7 has none.
    actHits = ['10', '14', '7'].map((actId) => ({
      actId,
      score: 1,
      citationPath: null,
      headingPath: null,
      snippet: null,
      uses: [],
    }));
    unitHits = [
      {
        ...sectionHit,
        actId: '10',
        uses: [
          {
            formId: '110',
            unitId: '10',
            provisionSeq: 0,
            charStart: 0,
            charEnd: 3,
            contentKey: 'k1:abc',
          },
        ],
      },
    ];
    try {
      const data = await gql(`{ legalSearch(q: "x", includeHistorical: true,
          filter: { domain: { in: ["fiscal-si-bugetar"] } }) {
        acts { act { actId defaultBasis canonicalDocumentId } summary { domains } }
        sections { act { actId } documentId } } }`);
      expect(data['legalSearch']).toEqual({
        acts: [
          {
            act: { actId: '10', defaultBasis: 'latest_not_available', canonicalDocumentId: null },
            summary: { domains: ['fiscal-si-bugetar'] },
          },
          {
            act: { actId: '14', defaultBasis: 'latest_not_available', canonicalDocumentId: null },
            summary: { domains: ['fiscal-si-bugetar'] },
          },
        ],
        sections: [{ act: { actId: '10' }, documentId: 'f110' }],
      });
    } finally {
      actHits = [];
      unitHits = [sectionHit];
    }
  });

  it("states a repeal without the Portal's own mark as not known, on every surface", async () => {
    const old = async (act: number, status: string, signals: unknown) =>
      q(
        `update legal.acts set status = $2, status_evidence = case when $3::jsonb = 'null'::jsonb then null
           else jsonb_build_object('signals', $3::jsonb, 'abrogated_by', '[7]'::jsonb) end
          where act_id = $1`,
        [act, status, JSON.stringify(signals)]
      );
    const hits = ['8', '10', '14'].map((actId) => ({
      actId,
      score: 1,
      citationPath: null,
      headingPath: null,
      snippet: null,
      uses: [],
    }));
    interface Edges {
      edges: { node: { actId: string; status: string | null } }[];
    }
    /** One act as the exact-citation search states it, and the caveats beside it. */
    const cited = async (q: string, actId: string) => {
      const { legalSearch } = (await gql(
        `{ legalSearch(q: "${q}") { acts { act { actId status } } caveats } }`
      )) as {
        legalSearch: {
          acts: { act: { actId: string; status: string | null } }[];
          caveats: string[];
        };
      };
      const act = legalSearch.acts.find((x) => x.act.actId === actId)?.act;
      if (act === undefined) throw new Error(`${q}: act ${actId} not found`);
      const caveats = legalSearch.caveats.join(' ');
      // the exact route, not the word search
      expect(caveats).not.toContain('Căutarea după citare nu a identificat');
      return { status: act.status, caveats };
    };
    /** The status of acts 8, 10 and 14 by page, list, filter, count and search. */
    const read = async () => {
      actHits = hits;
      unitHits = [];
      const data = await gql(`{
        a8: legalAct(actId: "8") { status statusEvidence }
        a10: legalAct(actId: "10") { status statusEvidence }
        a14: legalAct(actId: "14") { status statusEvidence }
        list: legalActs(first: 50) { edges { node { actId status } } }
        repealed: legalActs(first: 50, filter: { status: { in: ["abrogat"] } }) { edges { node { actId status } } }
        unknown: legalActs(first: 50, filter: { status: { in: ["necunoscut"] } }) { edges { node { actId status } } }
        counts: legalActCounts(groupBy: STATUS) { buckets { key count } }
        search: legalSearch(q: "x") { acts { act { actId status } } }
        all: legalSearch(q: "x", includeHistorical: true) { acts { act { actId status } } }
        feed: legalRecentChanges(first: 50) { edges { node { actId status } } }
        hints: legalResolve(dim: "status", q: "a") { value hint }
      }`);
      const ids = (e: Edges) => e.edges.map((x) => x.node.actId).sort();
      const list = data['list'] as Edges;
      const found = (name: string) =>
        (data[name] as { acts: { act: { actId: string } }[] }).acts.map((x) => x.act.actId);
      const buckets = (data['counts'] as { buckets: { key: string; count: number }[] }).buckets;
      const count = (key: string) => buckets.find((b) => b.key === key)?.count ?? 0;
      const page = (id: string) =>
        data[`a${id}`] as { status: string | null; statusEvidence: Record<string, unknown> | null };
      for (const id of ['8', '10', '14']) {
        expect(list.edges.find((e) => e.node.actId === id)?.node.status).toBe(page(id).status);
      }
      // the changes feed states the same status, and the filter's hint the same count
      const feed = (data['feed'] as Edges).edges.filter((e) => e.node.actId === '10');
      expect(feed.length).toBeGreaterThan(0);
      // (its status field cannot be null)
      for (const e of feed) expect(e.node.status).toBe(page('10').status ?? 'NECUNOSCUT');
      const hints = data['hints'] as { value: string; hint: string }[];
      expect(hints.find((h) => h.value === 'abrogat')?.hint).toBe(
        count('abrogat') === 0 ? undefined : `${String(count('abrogat'))} acte`
      );
      expect(count('abrogat')).toBe(ids(data['repealed'] as Edges).length);
      expect(count('necunoscut')).toBe(ids(data['unknown'] as Edges).length);
      return {
        page,
        repealed: ids(data['repealed'] as Edges),
        unknown: ids(data['unknown'] as Edges),
        search: found('search'),
        all: found('all'),
      };
    };
    try {
      await old(14, 'abrogat', ['edge', 'marker']);
      await q(
        `insert into legal.act_status_events (event_id, act_id, event_kind, effective_date, source_act_id,
           evidence, event_source, privacy_class)
         values (910, 10, 'abrogare-totala', '2024-01-01', 7, '{"signal": "edge"}', 'portal', 'public'),
                (911, 10, 'modificare', '2023-01-01', 7, '{"signal": "edge"}', 'portal', 'public')`
      );
      await q(`insert into legal.act_references (source_document_id, ref_index, relation, target_raw,
                 target_class, target_act_id, resolution) values
               ('D7', 90, 'abroga', 'Legea 10/2023', 'domestic', 10, 'unique')`);
      /** The kinds of act 10's events: its own history, and the changes feed with its count. */
      const events = async () => {
        const data = (await gql(`{ legalAct(actId: "10") { timeline { kind change } }
          legalRecentChanges(first: 50) { totalCount edges { node { actId eventKind } } } }`)) as {
          legalAct: { timeline: { kind: string; change: string }[] };
          legalRecentChanges: {
            totalCount: number;
            edges: { node: { actId: string; eventKind: string } }[];
          };
        };
        const feed = data.legalRecentChanges;
        expect(feed.totalCount).toBe(feed.edges.length);
        return {
          history: data.legalAct.timeline
            .filter((t) => t.kind === 'status_event')
            .map((t) => t.change),
          feed: feed.edges.filter((e) => e.node.actId === '10').map((e) => e.node.eventKind),
        };
      };
      // a list without the mark, or evidence that names no signal at all
      for (const signals of [['edge'], ['edge', 'version'], [], 'marker', null]) {
        await old(10, 'abrogat', signals);
        const now = await read();
        expect(now.page('10').status).toBe('NECUNOSCUT');
        expect(now.page('10').statusEvidence).toMatchObject({ reason: 'link_only' });
        expect(now.repealed).toEqual(['14']);
        expect(now.unknown).toContain('10');
        expect((await cited('legea 10/2023', '10')).status).toBe('NECUNOSCUT');
        // the withdrawn repeal leaves the history and the feed, the amendment stays
        expect(await events()).toEqual({ history: ['modificare'], feed: ['modificare'] });
        // the default search leaves repealed acts out, and finds this one again
        expect(now.search).toEqual(['8', '10']);
        expect(now.all).toEqual(['8', '10', '14']);
        // an act the old corpus lacks was never evaluated: null, not NECUNOSCUT
        expect(now.page('8')).toEqual({ status: null, statusEvidence: null });
        expect(now.unknown).toContain('8');
      }
      // with the mark it is repealed, and says no reason
      await old(10, 'abrogat', ['marker']);
      const marked = await read();
      expect(marked.page('10').status).toBe('ABROGAT');
      expect(marked.page('10').statusEvidence).not.toHaveProperty('reason');
      expect(marked.repealed).toEqual(['10', '14']);
      expect(await events()).toEqual({
        history: ['modificare', 'abrogare-totala'],
        feed: ['abrogare-totala', 'modificare'],
      });
      // the mark does not say who repealed it: of several linked acts none is stated, and a
      // reference to an article or from a court decision is none of them
      const second = async (act: number, fragment: string | null) => {
        await q(`delete from legal.act_references where source_document_id = 'X90'`);
        await q(
          `insert into legal.act_references (source_document_id, ref_index, relation, target_raw,
                   target_class, target_act_id, resolution, target_fragment) values
                 ('X90', 90, 'abroga', 'Legea 10/2023', 'domestic', 10, 'unique', $1)`,
          [fragment]
        );
        await q(`update legal.act_documents set act_id = $1 where document_id = 'X90'`, [act]);
        return (await events()).feed.includes('abrogare-totala');
      };
      await q(`insert into legal.acts (act_id, act_natural_key, act_type, act_year, issuer_slug, status)
               values (980, 'decizie:5:2023:ccr', 'decizie', 2023, 'curtea-constitutionala', 'in-vigoare'),
                      (981, 'lege:9:2023:', 'lege', 2023, 'parlamentul', 'in-vigoare')`);
      await q(
        `insert into legal.act_documents (document_id, act_id, is_canonical) values ('X90', 981, true)`
      );
      expect(await second(981, null)).toBe(false);
      expect(await second(981, 'art. 5')).toBe(true);
      expect(await second(980, null)).toBe(true);
      await q(`delete from legal.act_references where ref_index = 90`);
      expect((await events()).feed).not.toContain('abrogare-totala');
      await q(`delete from legal.act_documents where document_id = 'X90'`);
      await q('delete from legal.acts where act_id in (980, 981)');
      // the old corpus had not evaluated it (not in force yet): null, still filtered as unknown
      await old(10, 'necunoscut', []);
      const unevaluated = await read();
      expect(unevaluated.page('10').status).toBeNull();
      expect(unevaluated.page('10').statusEvidence).not.toHaveProperty('reason');
      expect(unevaluated.unknown).toContain('10');
      expect(unevaluated.search).toEqual(['8', '10']);
      // the exact-citation route builds its acts from cards, not from the word search
      for (const [q, actId] of [
        ['legea 10/2023', '10'],
        ['legea 2/2021', '8'],
      ] as const) {
        const found = await cited(q, actId);
        expect(found.status).toBeNull();
        expect(found.caveats).not.toMatch(/status (?:necunoscut|unknown)/u);
        if (actId === '10') expect(found.caveats).toContain('status neevaluat');
      }
      const mcp = tools.find((t) => t.name === 'get_legal_act');
      const out = (await mcp?.handler({ actId: '10' })) as unknown as {
        item: { status: string | null };
        summary: string;
      };
      expect(out.item.status).toBeNull();
      expect(out.summary).toContain('status unknown (not evaluated)');
      // a link leaves every other status alone
      await old(10, 'abrogat-partial', ['edge']);
      expect((await read()).page('10').status).toBe('ABROGAT_PARTIAL');
    } finally {
      actHits = [];
      unitHits = [sectionHit];
      await q(
        `update legal.acts set status = 'in-vigoare', status_evidence = '{}' where act_id in (10, 14)`
      );
      await q(`delete from legal.act_status_events where event_id in (910, 911)`);
    }
  });

  it('reads a law cited by its own number as that law, where the old corpus links the ordinance', async () => {
    const LAW = 'Legea nr. 10/2023 pentru aprobarea OUG nr. 5/2022';
    const LOST = 'Legea nr. 8/2019 de aprobare a OG nr. 3/2019';
    const key = (act: number, value: string, type: string) =>
      q('update legal.acts set act_natural_key = $2, act_type = $3 where act_id = $1', [
        act,
        value,
        type,
      ]);
    /** The key of an act in legal_v2, where the law is looked up. */
    const held = (act: number, value: string) =>
      q('update legal_v2.acts set act_natural_key = $2 where act_id = $1', [act, value]);
    const { rows: kept } = await q(
      'select act_id, act_natural_key, act_type, in_degree from legal.acts order by act_id'
    );
    interface Edge {
      relation: string;
      resolution: string;
      targetRaw: string;
      targetAct: unknown;
    }
    const read = async () => {
      mount();
      const act = (links: string) =>
        `{ inDegree amendedAfterPublication versionProvenance { amendedAfterPublication }
           timeline { label effectiveDate } ${links} }`;
      const edges =
        'edges { relation resolution confidence targetClass targetRaw targetAct { actId displayCitation } }';
      const data = (await gql(`{
        ordinance: legalAct(actId: "14") ${act(`links(direction: IN) { ${edges} }`)}
        law: legalAct(actId: "10") ${act(`links(direction: IN) { ${edges} }
          changes: links(direction: IN, relation: [MODIFICA, ABROGA]) { ${edges} }
          mentions: links(direction: IN, relation: [FACE_REFERIRE]) { ${edges} }`)}
        citing: legalAct(actId: "7") { links(direction: OUT, first: 50) { ${edges} } }
        lost: legalAct(actId: "14") { links(direction: OUT) { ${edges} } }
        other: legalAct(actId: "7") ${act(`links(direction: IN, first: 50) { ${edges} }`)}
      }`)) as Record<string, Record<string, { edges: Edge[] }>>;
      return {
        data,
        edges: (from: string, field = 'links') => (data[from]?.[field] as { edges: Edge[] }).edges,
        said: (from: string) => data[from] as unknown as Record<string, unknown>,
      };
    };
    try {
      await key(14, 'oug:10:2023:', 'oug');
      await key(10, 'lege:10:2023:', 'lege');
      await key(7, 'og:8:2019:', 'og');
      const before = await read();
      await q(`update legal.acts set in_degree = in_degree + case act_id when 14 then 3 else 1 end
                where act_id in (7, 14)`);
      await q(
        `insert into legal.act_references (source_document_id, ref_index, relation, target_raw,
           target_class, target_act_id, resolution, confidence)
         values ('D7', 91, 'aproba', $1, 'oug', 14, 'unique', 0.95),
                ('D7', 92, 'modifica', $1, 'oug', 14, 'cluster', 0.9),
                ('D7', 93, 'modifica', 'OUG nr. 10/2023', 'oug', 14, 'unique', 0.95),
                ('D10b', 91, 'face-referire', 'Legea nr. 10/2023', 'lege', 10, 'unique', 0.9),
                ('D7b', 91, 'face-referire', 'Legea nr. 10/2023', 'lege', 10, 'unique', 0.9),
                ('D14', 91, 'abroga', $2, 'og', 7, 'unique', 0.95)`,
        [LAW, LOST]
      );
      await q(
        `insert into legal.act_status_events (event_id, act_id, event_kind, effective_date,
           source_act_id, evidence, event_source, privacy_class)
         values (940, 14, 'modificare', '2024-05-05', 7,
                 '{"signal": "edge", "source_document_id": "D7", "ref_index": 92}', 'portal', 'public'),
                (941, 14, 'modificare', '2024-06-06', 7,
                 '{"signal": "edge", "source_document_id": "D7", "ref_index": 93}', 'portal', 'public')`
      );
      const now = await read();
      const mention = {
        relation: 'FACE_REFERIRE',
        resolution: 'unique',
        confidence: null,
        targetClass: 'lege',
        targetRaw: LAW,
        targetAct: { actId: '10', displayCitation: 'Legea nr. 10/2023' },
      };
      const own = {
        relation: 'MODIFICA',
        resolution: 'unique',
        confidence: 0.95,
        targetClass: 'oug',
        targetRaw: 'OUG nr. 10/2023',
        targetAct: { actId: '14', displayCitation: 'Legea nr. 14/2024' },
      };
      const plain = {
        relation: 'FACE_REFERIRE',
        resolution: 'unique',
        confidence: 0.9,
        targetClass: 'lege',
        targetRaw: 'Legea nr. 10/2023',
        targetAct: { actId: '10', displayCitation: 'Legea nr. 10/2023' },
      };
      // the citing act opens the law, twice; what cites the ordinance itself stays
      expect(now.edges('citing')).toEqual([...before.edges('citing'), mention, mention, own]);
      // the law has them, as mentions only, between those linked to it before
      expect(before.edges('law')).toEqual([]);
      expect(now.edges('law')).toEqual([plain, mention, mention, plain]);
      expect(now.edges('law', 'mentions')).toEqual(now.edges('law'));
      expect(now.edges('law', 'changes')).toEqual(before.edges('law', 'changes'));
      expect(now.edges('ordinance')).toEqual([...before.edges('ordinance'), own]);
      // the numbers, the history and the feed follow
      const count = (from: string, of: typeof now) => {
        const act = of.said(from);
        const amended = act['amendedAfterPublication'] as number;
        expect(act['versionProvenance']).toEqual({ amendedAfterPublication: amended });
        return [act['inDegree'] as number, amended];
      };
      const [cited = 0, amended = 0] = count('ordinance', before);
      expect(count('ordinance', now)).toEqual([cited + 1, amended + 1]);
      const [lawCited = 0, lawAmended = 0] = count('law', before);
      expect(count('law', now)).toEqual([lawCited + 2, lawAmended]);
      expect(count('other', now)).toEqual(count('other', before));
      expect(now.said('law')['timeline']).toEqual(before.said('law')['timeline']);
      const days = JSON.stringify(now.said('ordinance')['timeline']);
      expect(days).toContain('2024-06-06');
      expect(days).not.toContain('2024-05-05');
      // a law that is not held: the words, no link, and nothing on the ordinance
      expect(now.edges('lost')).toEqual([
        ...before.edges('lost'),
        {
          relation: 'FACE_REFERIRE',
          resolution: 'unresolved',
          confidence: null,
          targetClass: 'lege',
          targetRaw: LOST,
          targetAct: null,
        },
      ]);
      expect(now.edges('other')).toEqual(before.edges('other'));
      // a law that only legal_v2 holds (act 8)
      await held(8, 'lege:8:2019:');
      expect((await read()).edges('lost').at(-1)).toMatchObject({
        resolution: 'unique',
        targetRaw: LOST,
        targetAct: { actId: '8' },
      });
      await held(8, 'lege:2:2021:');
      // a law that may not be shown (act 9): the reference is not served at all
      await held(9, 'lege:8:2019:');
      expect((await read()).edges('lost')).toEqual(before.edges('lost'));
      await held(9, 'lege:3:2022:');
      // page by page: every reference once
      const graph = makeLegalGraphRepo(db, makeV2BridgeGate(db));
      const seen: string[] = [];
      let after: string | null = null;
      do {
        const page: CursorPageRequest = { first: 1, ...(after !== null && { after }) };
        const got = (await graph.incomingRefs('10', undefined, page))._unsafeUnwrap();
        seen.push(...got.items.map((i) => `${i.edge.sourceDocumentId}/${String(i.edge.refIndex)}`));
        after = got.next;
      } while (after !== null && seen.length < 20);
      expect(seen).toEqual(['D10b/91', 'D7/91', 'D7/92', 'D7b/91']);
      // the list goes by the stored number and shows the right one: act by act, each once
      const list = async (dir: string, first: number, from?: string) =>
        (
          (await gql(`{ legalActs(first: ${String(first)}, sort: IN_DEGREE, dir: ${dir}
             ${from === undefined ? '' : `, after: "${from}"`}) {
             edges { cursor node { actId } } pageInfo { hasNextPage endCursor } } }`)) as {
            legalActs: {
              edges: { cursor: string; node: { actId: string } }[];
              pageInfo: { hasNextPage: boolean; endCursor: string };
            };
          }
        ).legalActs;
      for (const dir of ['DESC', 'ASC']) {
        const all = (await list(dir, 50)).edges.map((e) => e.node.actId);
        const walked: string[] = [];
        let from: string | undefined;
        for (let more = true; more && walked.length < 60;) {
          const got = await list(dir, 1, from);
          walked.push(...got.edges.map((e) => e.node.actId));
          expect(got.edges.at(-1)?.cursor).toBe(got.pageInfo.endCursor);
          from = got.pageInfo.endCursor;
          more = got.pageInfo.hasNextPage;
        }
        expect(walked).toEqual(all);
      }
    } finally {
      await q(`delete from legal.act_status_events where event_id in (940, 941)`);
      await q(`delete from legal.act_references where ref_index in (91, 92, 93)`);
      await held(8, 'lege:2:2021:');
      await held(9, 'lege:3:2022:');
      for (const row of kept as {
        act_id: string;
        act_natural_key: string;
        act_type: string;
        in_degree: number;
      }[]) {
        await q(
          `update legal.acts set act_natural_key = $2, act_type = $3, in_degree = $4 where act_id = $1`,
          [row.act_id, row.act_natural_key, row.act_type, row.in_degree]
        );
      }
    }
  });

  it('leaves a citation with the ordinance that the law approves, where both have one number', async () => {
    // [the words, what the citing act does, the law, the ordinance it is stored with]
    const [L, O] = ['lege:10:2023:', 'oug:10:2023:'];
    const [L1010, O1010] = ['lege:1010:2023:', 'oug:1010:2023:'];
    type Citation = readonly [words: string, relation: string, law: string, ordinance: string];
    const stays: readonly Citation[] = [
      // the ordinance of the law's own number, in any spelling: its changes stay its own
      ['Legea nr. 10/2023 pentru aprobarea OUG nr. 10/2023', 'abroga', L, O],
      ['Legea nr. 10/2023 pentru aprobarea OUG nr. 010/2023', 'modifica', L, O],
      ['Legea nr. 10/2023 pentru aprobarea OUG nr. 10 / 2023', 'modifica', L, O],
      ['Legea nr. 1010/2023 pentru aprobarea OUG nr. 1.010/2023', 'abroga', L1010, O1010],
      ['Legea nr. 1010/2023 pentru aprobarea OUG nr. 1. 010/2023', 'modifica', L1010, O1010],
      ['Legea nr. 10/2023 de aprobare a OG nr. 10 din 14/03/2023', 'completeaza', L, 'og:10:2023:'],
      ['Legea nr. 10/2023 pentru aprobarea OUG nr. 10 din 14.03.2023', 'suspenda', L, O],
      ['Legea nr. 10/2023 pentru aprobarea OUG nr. 10/23', 'modifica', L, O],
      // it may be among several, or is named without its number
      ['Legea nr. 10/2023 pentru aprobarea OUG nr. 9–11/2023', 'modifica', L, O],
      ['Legea nr. 10/2023 pentru aprobarea OUG nr. 9/2023 – nr. 11/2023', 'modifica', L, O],
      ['Legea nr. 10/2023 pentru aprobarea OUG nr. 10/2022–2023', 'modifica', L, O],
      ['Legea nr. 10/2023 pentru aprobarea OUG nr. 9/2023 și 10/2023', 'modifica', L, O],
      ['Legea nr. 10/2023 pentru aprobarea OUG din 14 martie 2023', 'modifica', L, O],
      ['Legea nr. 10/2023 pentru aprobarea OUG 14.03.2023', 'modifica', L, O],
      [
        'Legea nr. 10/2023 pentru aprobarea O. U. G. și modificarea OUG nr. 5/2022',
        'modifica',
        L,
        O,
      ],
      ['Legea nr. 10/2023 pentru aprobarea OUG/OUG nr. 5/2022', 'modifica', L, O],
      [
        'Legea nr. 10/2023 pentru aprobarea OUG privind modificarea OUG nr. 5/2022',
        'modifica',
        L,
        O,
      ],
      [
        'Legea nr. 10/2023 pentru aprobarea OUG nr. 5/2022 și respingerea unei alte ordonanțe de urgență',
        'modifica',
        L,
        O,
      ],
      [
        'Legea nr. 110/2023 privind Ordonanța de urgență1\u00a010/2023',
        'modifica',
        'lege:110:2023:',
        'oug:110:2023:',
      ],
      ['Legea nr. 10/2023 privind aprobarea unei ordonanțe de urgență', 'modifica', L, O],
      ['Legea nr. 10/2023 privind OUG de modificare a art. 5 din Legea nr. 7/2020', 'abroga', L, O],
      ['Legea nr. 10/2023 și OUG nr. 5/2022', 'face-referire', L, O],
      ['Legea nr. 10/2023, aprobată prin OUG nr. 5/2022', 'face-referire', L, O],
      // the law is not certain
      ['Legea nr. 10/2023 A pentru aprobarea OUG nr. 5/2022', 'face-referire', L, O],
      ['Legea nr. 10/2023  BIS pentru aprobarea OUG nr. 5/2022', 'face-referire', L, O],
      // the ordinance has another number or year than the law cited
      ['Legea nr. 10/2023 pentru aprobarea OUG nr. 5/2022', 'face-referire', L, 'oug:5:2022:'],
      ['Legea nr. 10/2023 pentru aprobarea OUG nr. 5/2022', 'face-referire', L, 'oug:10:2022:'],
      ['Legea nr. 10/2023 privind bugetul', 'face-referire', L, O],
      ['Legea nr. 10/2023 pentru modificarea Legii nr. 5/2022', 'face-referire', L, O],
    ];
    // the title names one ordinance, another one: the link was read from the number of the law
    const opens: readonly Citation[] = [
      ['Legea nr. 10/2023 pentru aprobarea OUG nr. 5/2022', 'modifica', L, O],
      ['Legea nr. 10/2023 de aprobare a OG nr. 5/2022', 'aproba', L, 'og:10:2023:'],
      ['Legea nr. 10/2023 pentru aprobarea OUG nr. 10/2022', 'abroga', L, O],
      ['Legea nr. 10/2023, privind aprobarea O.U.G. 5/2022', 'face-referire', L, O],
      ['Legea nr. 10/2023 (de aprobare și modificare a O.G. nr. 5/2022)', 'face-referire', L, O],
      [
        'Legea nr. 010/2023 prin care a fost aprobată OUG nr. 5/2022, cu modificări',
        'face-referire',
        L,
        O,
      ],
      [
        'Legea nr. 10/2023 privind aprobarea Ordonanței de urgență a Guvernului nr. 5/2022',
        'face-referire',
        L,
        O,
      ],
      [
        'Legea nr. 10/2023 pentru modificarea Ordonanţei Guvernului României nr. 5/2022',
        'face-referire',
        L,
        O,
      ],
    ];
    const { rows: kept } = await q(
      'select act_id, act_natural_key, act_type, in_degree from legal.acts where act_id in (10, 14)'
    );
    const key = (schemaName: 'legal' | 'legal_v2', act: number, value: string) =>
      q(`update ${schemaName}.acts set act_natural_key = $2, act_type = $3 where act_id = $1`, [
        act,
        value,
        value.replace(/:.*/u, ''),
      ]);
    interface Act {
      links: {
        edges: { relation: string; targetRaw: string; targetAct: { actId: string } | null }[];
      };
      timeline: { effectiveDate: string }[];
      inDegree: number;
    }
    const serve = async (words: string) => {
      mount();
      const links = 'edges { relation targetRaw targetAct { actId } }';
      const data = (await gql(`{
        citing: legalAct(actId: "7") { links(direction: OUT, first: 50) { ${links} } }
        law: legalAct(actId: "10") { inDegree links(direction: IN, first: 50) { ${links} } }
        ordinance: legalAct(actId: "14") { inDegree timeline { effectiveDate }
          links(direction: IN, relation: [MODIFICA, ABROGA, COMPLETEAZA, SUSPENDA, APROBA, FACE_REFERIRE]) { ${links} } }
      }`)) as unknown as Record<'citing' | 'law' | 'ordinance', Act>;
      const own = (act: Act) =>
        act.links.edges
          .filter((e) => e.targetRaw === words)
          .map((e) => `${e.relation} ${e.targetAct?.actId ?? 'none'}`);
      return {
        citing: own(data.citing),
        law: own(data.law),
        ordinance: own(data.ordinance),
        history: data.ordinance.timeline.some((e) => e.effectiveDate === '2024-07-07'),
        counted: [data.law.inDegree, data.ordinance.inDegree],
      };
    };
    try {
      await key('legal', 14, O);
      const [law = 0, ordinance = 0] = (await serve('')).counted;
      await q('update legal.acts set in_degree = in_degree + 1 where act_id = 14');
      await q(`insert into legal.act_status_events (event_id, act_id, event_kind, effective_date,
           source_act_id, evidence, event_source, privacy_class) values (942, 14, 'modificare', '2024-07-07', 7,
           '{"signal": "edge", "source_document_id": "D7", "ref_index": 94}', 'portal', 'public')`);
      const check = async (
        words: string,
        relation: string,
        ordinanceKey: string,
        moves: boolean,
        why = words
      ) => {
        await q('delete from legal.act_references where ref_index = 94');
        await q(
          `insert into legal.act_references (source_document_id, ref_index, relation, target_raw,
             target_class, target_act_id, resolution, confidence)
           values ('D7', 94, $1, $2, $3, 14, 'unique', 0.95)`,
          [relation, words, ordinanceKey.replace(/:.*/u, '')]
        );
        const stored = `${relation.replace('-', '_').toUpperCase()} 14`;
        const there = [moves ? 'FACE_REFERIRE 10' : stored];
        expect(await serve(words), why).toEqual({
          citing: there,
          law: moves ? there : [],
          ordinance: moves ? [] : there,
          history: !moves,
          counted: moves ? [law + 1, ordinance] : [law, ordinance + 1],
        });
      };
      for (const [cases, moves] of [
        [stays, false],
        [opens, true],
      ] as const) {
        for (const [words, relation, lawKey, ordinanceKey] of cases) {
          await key('legal', 10, lawKey);
          await key('legal_v2', 10, lawKey);
          await key('legal', 14, ordinanceKey);
          await check(words, relation, ordinanceKey, moves);
        }
      }
      // two current laws of one number: the citation does not say which
      await key('legal', 10, L);
      await key('legal_v2', 10, L);
      await key('legal', 14, O);
      const words = 'Legea nr. 10/2023 pentru aprobarea OUG nr. 5/2022';
      await check(words, 'face-referire', O, true);
      await q(`insert into legal_v2.act_citation_keys (act_type, act_number, act_year, act_id)
               values ('lege', '10', 2023, 8)`);
      await check(words, 'face-referire', O, false, 'two laws');
    } finally {
      await q(`delete from legal_v2.act_citation_keys where act_number = '10' and act_id = 8`);
      await q('delete from legal.act_status_events where event_id = 942');
      await q('delete from legal.act_references where ref_index = 94');
      await key('legal_v2', 10, L);
      for (const row of kept as Record<
        'act_id' | 'act_natural_key' | 'act_type' | 'in_degree',
        string
      >[]) {
        await q(
          'update legal.acts set act_natural_key = $2, act_type = $3, in_degree = $4 where act_id = $1',
          [row.act_id, row.act_natural_key, row.act_type, row.in_degree]
        );
      }
    }
  });

  it('reads nothing from an old record that mixes several acts, on every surface', async () => {
    const surfaces = async () => {
      mount();
      actHits = ['7', '10'].map((actId) => ({
        actId,
        score: 1,
        citationPath: null,
        headingPath: null,
        snippet: null,
        uses: [],
      }));
      unitHits = [];
      const facts = `actId displayCitation withheldReason status statusEvidence entryIntoForce
        inDegree amendedAfterPublication bridgedFields aliases
        repeal { from } summary { description } canonical { den }
        documents { documentId den title sourceUrl } timeline { label relatedActId }
        incomingAnchors(first: 5) { totalCount }`;
      const links = (direction: string) =>
        `links(direction: ${direction}, first: 20) { totalCount edges { relation } }`;
      const data = await gql(`{
        mixed: legalAct(actId: "7") { ${facts} in: ${links('IN')} out: ${links('OUT')} }
        twice: legalAct(actId: "10") { ${facts} out: ${links('OUT')} }
        list: legalActs(first: 50) { edges { node { actId status withheldReason summary { description } } } }
        counts: legalActCounts(groupBy: STATUS) { buckets { key count } }
        domains: legalActCounts(groupBy: DOMAIN) { buckets { key count } }
        health: legalActs(first: 50, filter: { domain: { in: ["sanatate"] } }) { totalCount }
        hint: legalResolve(dim: "domain", q: "sanatate") { hint }
        card: legalResolve(dim: "act", q: "legea 1/2020") { value label hint }
        feed: legalRecentChanges(first: 50) { edges { node { actId sourceActId } } totalCount }
        words: legalSearch(q: "x", includeHistorical: true) { acts { act { actId withheldReason status } summary { description } } }
        kind: legalResolve(dim: "act_type", q: "lege") { hint }
        cited: legalSearch(q: "legea 1/2020") { caveats acts {
          act { actId status withheldReason versionProvenance { amendedAfterPublication } }
          summary { description }
        } }
      }`);
      const mcp = (name: string) =>
        tools.find((t) => t.name === name)?.handler({ actId: '7' }) as Promise<{
          summary: string;
          item?: Record<string, unknown>;
        }>;
      const said = [];
      for (const name of ['get_legal_act', 'get_legal_act_links', 'get_legal_act_timeline']) {
        said.push(await mcp(name));
      }
      return { data, said };
    };
    const bucket = (data: Record<string, unknown>, name: string, key: string): number =>
      (data[name] as { buckets: { key: string; count: number }[] }).buckets.find(
        (b) => b.key === key
      )?.count ?? 0;
    const NOTE =
      'Sub acest număr sunt mai multe acte diferite. Le separăm; până atunci nu afișăm un rezumat.';
    try {
      await q('set session_replication_role = replica');
      await q(`insert into legal_v2.act_citation_keys (act_type, act_number, act_year, act_id)
               values ('lege', '1', 2020, 7)`);
      // act 7: one number, two ordinances. Act 10: one law, printed twice.
      await q(`update legal.act_documents set version_kind = 'original', version_date = d.day::date, den = d.den
                 from (values ('D7', '2020-03-18', 'ORDONANȚĂ MILITARĂ nr. 1 din 17 martie 2020'),
                              ('D7b', '2020-01-30', 'ORDONANȚĂ nr. 1 DIN 17 MARTIE 2020'),
                              ('D10', '2023-02-01', 'LEGE nr. 10 din 1 februarie 2023'),
                              ('D10b', '2023-03-01', 'LEGE nr. 10 din 1 februarie 2023')) d (id, day, den)
                where document_id = d.id`);
      await q(`insert into legal.document_summaries (document_id, description, domains)
               values ('D7', 'Ordonanță militară', '{sanatate}')`);
      await q(`insert into legal.act_status_events (event_id, act_id, event_kind, effective_date,
                 source_act_id, evidence, event_source, privacy_class)
               values (930, 10, 'modificare', '2024-05-05', 7, '{}', 'portal', 'public'),
                      (931, 7, 'aprobare-oug', '2020-05-05', null, '{}', 'monitorul-oficial', 'public'),
                      (932, 10, 'aprobare-oug', '2024-05-06', 7, '{}', 'monitorul-oficial', 'public'),
                      (933, 10, 'aprobare-oug', '2024-05-07', 9, '{}', 'monitorul-oficial', 'public')`);
      await q(`insert into legal.act_references (source_document_id, ref_index, relation, target_raw,
                 target_class, target_act_id, resolution)
               values ('D10', 1, 'modifica', 'Legea 1/2020', 'domestic', 7, 'unique'),
                      ('D7', 2, 'modifica', 'Legea 10/2023', 'domestic', 10, 'unique')`);
      await q(
        `update legal.acts set status_evidence = '{"abrogated_by": [7, 14]}' where act_id = 10`
      );
      // a later version of act 10 is not a second act, whatever day it names
      await q(`insert into legal.act_documents (document_id, act_id, version_kind, is_canonical, den)
               values ('D10c', 10, 'consolidare', false, 'LEGE nr. 10 din 5 mai 2024')`);
      const gazetteEvents = async () => {
        const mo = makeMonitorulRepo(db, makeV2BridgeGate(db));
        const each = [];
        for (const id of ['7', '10'])
          each.push(...(await mo.getStatusEventsForAct(id))._unsafeUnwrap());
        const batch = [...(await mo.getStatusEventsForActs(['7', '10']))._unsafeUnwrap().values()];
        expect(batch.flat()).toEqual(each);
        return each.map((e) => e.eventId);
      };
      const before = await surfaces();
      // act 9 is restricted: an event that names it is not given (933)
      expect(await gazetteEvents()).toEqual(['931', '932']);
      expect(before.data['mixed']).toMatchObject({ withheldReason: null, status: 'MODIFICAT' });
      expect(before.data['hint']).toEqual([{ hint: '1 documente' }]);
      expect(before.data['twice']).toMatchObject({
        out: { edges: [{ relation: 'MODIFICA' }] },
        statusEvidence: { abrogated_by: [7, 14] },
        amendedAfterPublication: 1,
      });

      // the titles carry two days: the record holds two acts
      await q(`update legal.act_documents set den = 'ORDONANȚĂ nr. 1 DIN 28 IANUARIE 2020'
                where document_id = 'D7b'`);
      const { data, said } = await surfaces();
      const mixed = data['mixed'] as Record<string, unknown>;
      const documents = mixed['documents'] as Record<string, unknown>[];
      expect(mixed).toEqual({
        actId: '7',
        displayCitation: 'Legea nr. 1/2020',
        withheldReason: 'several_acts',
        status: null,
        statusEvidence: null,
        entryIntoForce: null,
        inDegree: null,
        amendedAfterPublication: null,
        bridgedFields: [],
        aliases: (before.data['mixed'] as Record<string, unknown>)['aliases'],
        repeal: null,
        summary: null,
        canonical: { den: null },
        documents: documents.map((d) => ({ ...d, den: null, title: null })),
        // not known, as for an act the old corpus lacks; never an empty history
        timeline: null,
        incomingAnchors: null,
        in: null,
        out: null,
      });
      // closed to search engines before any placement is read (this fixture has none to read)
      const closed = { indexing: 'CLOSED', indexingReason: 'SEVERAL_ACTS' };
      expect(
        await gql(`{ page: legalAct(actId: "7") { indexing indexingReason }
          found: legalSearch(q: "legea 1/2020") { acts { act { indexing indexingReason } } } }`)
      ).toEqual({ page: closed, found: { acts: [{ act: closed }] } });
      // the documents stay: they belong to all of the acts
      expect(documents.map((d) => d['documentId'])).toEqual(
        ((before.data['mixed'] as Record<string, unknown>)['documents'] as typeof documents).map(
          (d) => d['documentId']
        )
      );

      // the law printed twice keeps everything but what the mixed act did to it
      const twice = (d: Record<string, unknown>) => d['twice'] as Record<string, unknown>;
      expect(twice(data)).toEqual({
        // the count of its amendments stays: who cites it is known, only not by which name
        ...twice(before.data),
        statusEvidence: { abrogated_by: [14] },
        out: { totalCount: null, edges: [] },
        timeline: (twice(before.data)['timeline'] as { relatedActId: string | null }[]).filter(
          (e) => e.relatedActId !== '7'
        ),
      });
      expect(twice(before.data)['timeline']).not.toEqual(twice(data)['timeline']);

      // lists, counts, filters, hints and the feed follow
      const row = (data['list'] as { edges: { node: Record<string, unknown> }[] }).edges.find(
        (e) => e.node['actId'] === '7'
      );
      expect(row?.node).toMatchObject({
        status: null,
        withheldReason: 'several_acts',
        summary: null,
      });
      for (const [name, key, change] of [
        ['counts', 'modificat', -1],
        ['counts', 'necunoscut', 1],
        ['counts', 'in-vigoare', 0],
        ['domains', 'sanatate', -1],
      ] as const) {
        expect(bucket(data, name, key) - bucket(before.data, name, key)).toBe(change);
      }
      expect(data['health']).toEqual({ totalCount: 0 });
      expect(data['hint']).toEqual([]);
      expect(data['card']).toEqual([{ value: '7', label: 'Legea nr. 1/2020', hint: 'necunoscut' }]);
      const feed = data['feed'] as {
        edges: { node: { actId: string; sourceActId: string | null } }[];
        totalCount: number;
      };
      expect(feed.totalCount).toBe(feed.edges.length);
      for (const { node } of feed.edges) expect([node.actId, node.sourceActId]).not.toContain('7');

      expect(await gazetteEvents()).toEqual([]);

      // search and the assistants' tool say why
      const hits = (name: string) => (data[name] as { acts: unknown[] }).acts;
      expect(hits('words')).toContainEqual({
        act: { actId: '7', withheldReason: 'several_acts', status: null },
        summary: null,
      });
      expect(hits('cited')).toEqual([
        {
          act: {
            actId: '7',
            status: null,
            withheldReason: 'several_acts',
            versionProvenance: { amendedAfterPublication: null },
          },
          summary: null,
        },
      ]);
      const acts = (d: Record<string, unknown>) =>
        parseInt((d['kind'] as { hint: string }[])[0]?.hint ?? '', 10);
      // a kind is counted in legal_v2, which holds the act as before; the old record adds nothing
      expect(acts(data)).toBe(acts(before.data));
      expect((data['cited'] as { caveats: string[] }).caveats[0]).toBe(`Legea nr. 1/2020: ${NOTE}`);
      for (const { summary } of said) expect(summary).toContain(`unknown (${NOTE.slice(0, -1)})`);
      expect(said[0]?.item).toMatchObject({
        withheldReason: 'several_acts',
        status: null,
        summary: null,
      });
      expect(JSON.stringify({ data, said })).not.toMatch(/militar/iu);
    } finally {
      actHits = [];
      unitHits = [sectionHit];
      await q('delete from legal.act_status_events where event_id between 930 and 933');
      await q(`delete from legal.act_references where source_document_id = 'D10'
                  or (source_document_id = 'D7' and ref_index = 2)`);
      await q(`delete from legal.act_documents where document_id = 'D10c'`);
      await q(`update legal.acts set status_evidence = '{}' where act_id = 10`);
      await q('delete from legal_v2.act_citation_keys where act_id = 7');
      await q(`delete from legal.document_summaries where document_id = 'D7'`);
      await q(`update legal.act_documents set version_kind = null, version_date = null, den = null
                where document_id in ('D7', 'D7b', 'D10', 'D10b')`);
      await q('set session_replication_role = default');
      mount();
    }
  });

  it("gives no start day that is only the day of the act's republication (LEG-HBCZ)", async () => {
    const day = '2023-02-01';
    interface Page<T> {
      edges: { node: T }[];
      pageInfo: { endCursor: string | null };
    }
    /** Every row of a connection, read one at a time through its cursors. */
    const walk = async <T>(field: string, args: string, node: string): Promise<T[]> => {
      const rows: T[] = [];
      for (let after = ''; rows.length < 60;) {
        const page = (
          await gql(`{ ${field}(first: 1${args}${after}) { edges { node { ${node} } }
            pageInfo { endCursor } } }`)
        )[field] as Page<T>;
        rows.push(...page.edges.map((edge) => edge.node));
        if (page.edges.length === 0 || page.pageInfo.endCursor === null) break;
        after = `, after: "${page.pageInfo.endCursor}"`;
      }
      return rows;
    };
    /**
     * Act 10 changes act 7: its start day on its own page, in the history of act 7 (as a change, and
     * as the Portal's and the Gazette's event), its place among the dated acts, and the feed.
     */
    const served = async () => {
      mount();
      const data = (await gql(`{
        page: legalAct(actId: "10") { entryIntoForce }
        amended: legalAct(actId: "7") { timeline { kind eventSource relatedActId effectiveDate } }
        dated: legalRecentChanges(since: "${day}", until: "${day}") { totalCount edges { node { eventId } } }
        undated: legalRecentChanges(undatedOnly: true, first: 50) { edges { node { eventId } } }
      }`)) as {
        page: { entryIntoForce: string | null };
        amended: { timeline: Record<string, string | null>[] };
        dated: { totalCount: number; edges: { node: { eventId: string } }[] };
        undated: { edges: { node: { eventId: string } }[] };
      };
      const days = (kind: string, source?: string) =>
        data.amended.timeline
          .filter((e) => e['kind'] === kind && e['relatedActId'] === '10')
          .filter((e) => source === undefined || e['eventSource'] === source)
          .map((e) => e['effectiveDate']);
      const acts = await walk<{ actId: string }>('legalActs', ', sort: ENTRY_INTO_FORCE', 'actId');
      const feed = await walk<{ eventId: string }>('legalRecentChanges', '', 'eventId');
      const own = (events: readonly { eventId: string }[]) =>
        events.map((e) => e.eventId).filter((id) => id === '934' || id === '935');
      expect(new Set(acts.map((a) => a.actId)).size).toBe(acts.length);
      expect(new Set(feed.map((e) => e.eventId)).size).toBe(feed.length);
      expect(data.dated.totalCount).toBe(data.dated.edges.length);
      return {
        page: data.page.entryIntoForce,
        change: [...new Set(days('amendment'))],
        // the Portal's event and act 10's own reference are one line
        portal: days('amendment', 'portal'),
        portalApart: days('status_event', 'portal'),
        gazette: days('status_event', 'monitorul-oficial'),
        dated: own(data.dated.edges.map((e) => e.node)).sort(),
        undated: own(data.undated.edges.map((e) => e.node)),
        paged: own(feed),
        acts: acts.length,
        order: acts.map((a) => a.actId).filter((id) => id === '10' || id === '14'),
      };
    };
    await q('set session_replication_role = replica');
    try {
      await q(`update legal.acts set entry_into_force = '2022-01-01' where act_id = 14`);
      await q(`insert into legal.act_status_events (event_id, act_id, event_kind, effective_date,
                 source_act_id, evidence, event_source, privacy_class) values
               (935, 7, 'modificare', '${day}', 10, '{"signal": "edge"}', 'portal', 'public'),
               (934, 7, 'aprobare-oug', '${day}', 10, '{}', 'monitorul-oficial', 'public')`);
      const before = await served();
      expect(before).toMatchObject({
        page: day,
        change: [day],
        portal: [day],
        portalApart: [],
        gazette: [day],
        dated: ['934', '935'],
        undated: [],
        paged: ['935', '934'],
        order: ['10', '14'],
      });
      // republished on another day: the start day is its own
      await q(`insert into legal_v2.forms (form_id, act_id, form_kind, form_key, accepted, body_resolved,
                 gazette_date_reported, portal_order_date, privacy_class) values
               (190, 10, 'republication', 'rep:190', true, true, '2024-05-05', '2024-05-05', 'public')`);
      expect(await served()).toEqual(before);
      await q(`update legal_v2.forms set gazette_date_reported = '${day}' where form_id = 190`);
      expect(await served()).toEqual({
        ...before,
        page: null,
        change: [null],
        portal: [null],
        dated: ['934'],
        undated: ['935'],
        paged: ['934', '935'],
        order: ['14', '10'],
      });
      // an original of that day says nothing against it
      await q(`update legal_v2.forms set form_kind = 'original' where form_id = 190`);
      expect(await served()).toEqual(before);
    } finally {
      await q('delete from legal.act_status_events where event_id in (934, 935)');
      await q('update legal.acts set entry_into_force = null where act_id = 14');
      await q('delete from legal_v2.forms where form_id = 190');
      await q('set session_replication_role = default');
      mount();
    }
  });

  it('serves the shared-pointer headers as two gaps, and no pair', async () => {
    const data = await gql(`{ legalAct(actId: "16") { defaultBasis canonicalDocumentId
      latestDocumentId latestAvailableDocumentId newerNotAvailable
      documents { documentId readable sourceUrl render { renderStatus chunkCount } }
      resolveDocument(documentId: "209845") } }`);
    expect(data['legalAct']).toEqual({
      defaultBasis: 'latest_not_available',
      canonicalDocumentId: null,
      latestDocumentId: 'f162',
      latestAvailableDocumentId: 'f160',
      newerNotAvailable: 2,
      documents: [
        {
          documentId: 'f162',
          readable: false,
          sourceUrl: portalUrl('5162'),
          render: { renderStatus: 'composition_not_served', chunkCount: null },
        },
        {
          documentId: 'f161',
          readable: false,
          sourceUrl: portalUrl('5161'),
          render: { renderStatus: 'composition_not_served', chunkCount: null },
        },
        {
          documentId: 'f160',
          readable: true,
          sourceUrl: portalUrl('5160'),
          render: { renderStatus: 'served', chunkCount: 1 },
        },
      ],
      resolveDocument: null,
    });
    const source = makeLegalRenderSourceV2(db);
    for (const id of ['f161', 'f162']) {
      expect((await source.read(id, 0))._unsafeUnwrapErr()).toMatchObject({
        reason: 'render_unavailable',
        renderStatus: 'composition_not_served',
      });
      expect(
        (await makeLegalOutlineRepoV2(db).entryByPath(id, '0.unmarked:0'))._unsafeUnwrap()
      ).toBeNull();
    }
    // The shared page itself serves nothing: its capture is bound to no form.
    expect((await source.read('209845', 0)).isErr()).toBe(true);
  });

  it('answers every default-form field of a list row and of the card from one selection', async () => {
    const fields = `actId defaultBasis canonicalDocumentId canonical { documentId }
      latestDocumentId latestAvailableDocumentId newerNotAvailable defaultOrderReviewed`;
    const data = await gql(`{
      list: legalActs(first: 20) { edges { node { ${fields} } } }
      a7: legalAct(actId: "7") { ${fields} } a10: legalAct(actId: "10") { ${fields} }
      a12: legalAct(actId: "12") { ${fields} } a13: legalAct(actId: "13") { ${fields} }
      a14: legalAct(actId: "14") { ${fields} } }`);
    const list = (data['list'] as { edges: { node: Record<string, unknown> }[] }).edges.map(
      (e) => e.node
    );
    const byId = new Map(list.map((n) => [n['actId'], n]));
    for (const id of ['7', '10', '12', '13', '14']) {
      expect(byId.get(id), `act ${id}`).toEqual(data[`a${id}`]);
    }
    // An explicit null canonical on the card is served as null, never re-read.
    expect(data['a10']).toMatchObject({
      defaultBasis: 'latest_not_available',
      canonical: null,
      canonicalDocumentId: null,
      latestAvailableDocumentId: 'f110',
    });
  });

  it('ignores an ended newest form', async () => {
    const data = await gql(`{ legalAct(actId: "12") { defaultBasis canonicalDocumentId
      latestDocumentId latestAvailableDocumentId newerNotAvailable
      documents { documentId readable } } }`);
    // Form 121 (consolidation 2025, with text) is ended: the 2020 original is current.
    expect(data['legalAct']).toEqual({
      defaultBasis: 'current',
      canonicalDocumentId: 'f120',
      latestDocumentId: 'f120',
      latestAvailableDocumentId: 'f120',
      newerNotAvailable: 0,
      documents: [{ documentId: 'f120', readable: true }],
    });
  });

  it('serves an act whose only readable form is an undated original as having no default', async () => {
    // Production holds 1,924 such acts. The policy places only dated forms, so this act has no
    // latest position: no canonical and no ids, while its documents list offers the form.
    const data = await gql(`{ legalAct(actId: "13") { defaultBasis defaultOrderReviewed
      canonical { documentId } canonicalDocumentId latestDocumentId latestAvailableDocumentId
      newerNotAvailable documents { documentId versionKind versionDate isCanonical readable } } }`);
    expect(data['legalAct']).toEqual({
      defaultBasis: 'no_known_form',
      defaultOrderReviewed: null,
      canonical: null,
      canonicalDocumentId: null,
      latestDocumentId: null,
      latestAvailableDocumentId: null,
      newerNotAvailable: 0,
      documents: [
        {
          documentId: 'f130',
          versionKind: 'original',
          versionDate: null,
          isCanonical: false,
          readable: true,
        },
      ],
    });
    const def = (await v2Acts.defaultFormsForActs?.(['13']))?._unsafeUnwrap().get('13');
    expect(def).toMatchObject({ positionDate: null, formsWithoutPosition: 1 });
  });

  // The act notices (scrapper migration 20261201T100000; owner, 2026-11-29). Until a scrapper
  // checkout carries that migration the case is skipped: every card above was served with the
  // tables absent, which is the path a server deployed before the migration takes.
  it.skipIf(!NOTICES_MIGRATION_PRESENT)(
    "serves the published set's notices, dropping a newer version the card already counts",
    async () => {
      const root = process.env['SCRAPPER_REPO_ROOT'] ?? '';
      const full = path.join(root, 'src', 'db', 'prod-migrations', NOTICES_MIGRATION);
      const actual = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      if (actual !== NOTICES_MIGRATION_SHA256) {
        throw new Error(`migration drift: ${NOTICES_MIGRATION} ${actual}`);
      }
      const mod = (await import(pathToFileURL(full).href)) as {
        up: (d: Kysely<unknown>) => Promise<void>;
      };
      await mod.up(db as unknown as Kysely<unknown>);
      // a page each act serves publicly (a notice names only such a page)
      const servedPage = async (act: number): Promise<string> =>
        (
          (
            await q(
              `select u.page_id from legal_v2.form_current_components c
                 join legal_v2.forms f on f.form_id = c.form_id
                 join legal_v2.text_units u on u.unit_id = c.unit_id
                where f.act_id = $1 and not f.ended and f.privacy_class = 'public'
                  and u.privacy_class = 'public'
                order by u.page_id limit 1`,
              [act]
            )
          ).rows[0] as { page_id: string }
        ).page_id;
      const p7 = await servedPage(7);
      const p10 = await servedPage(10);
      // seeded with triggers off, as the fixture is, so the set is inserted as published
      await q('set session_replication_role = replica');
      const set = await q(
        `insert into legal_v2.act_notice_set (gate_label, sources, counts, code_dirty, published_at)
         values ('gate-test', '{}', '{}', true, now()) returning set_id`
      );
      const setId = (set.rows[0] as { set_id: string }).set_id;
      await q(
        `insert into legal_v2.act_notice (set_id, act_id, kind, page_id, portal_url, form_id,
           newest_listed_date, newest_listed_label, newer_versions, evidence, note) values
         ($1, 7, 'newer_version_not_served', $2, $4, 101, '2026-08-08', 'Consolidarea din 08.08.2026', 2,
          '{known-newer}', 'newer'),
         ($1, 7, 'text_may_differ', $2, $4, 999999, null, null, null, '{0123456789abcdef}', 'differs'),
         ($1, 7, 'annex_not_served', 424242, $4, null, null, null, null, '{0123456789abcdef}', 'a page act 7 does not serve'),
         ($1, 10, 'newer_version_not_served', $3, $4, null, '2026-08-08', null, null, '{known-newer}', 'newer'),
         ($1, 9, 'annex_not_served', 1, $4, null, null, null, null, '{0123456789abcdef}', 'restricted act')`,
        [setId, p7, p10, portalUrl('1')]
      );
      await q(`insert into legal_v2.current_act_notice_set (set_id) values ($1)`, [setId]);
      // a fresh repository: the one above has seen the tables absent within the minute
      const repo = makeLegalActsRepoV2({
        db,
        legacy: makeLegalActsRepo(db, makeV2BridgeGate(db)),
        today: () => '2026-11-20',
      });
      const card7 = (await repo.getActCard({ actId: '7' }))._unsafeUnwrap();
      const card10 = (await repo.getActCard({ actId: '10' }))._unsafeUnwrap();
      const newer7 = {
        kind: 'newer_version_not_served',
        portalUrl: portalUrl('1'),
        pageId: p7,
        documentId: 'f101',
        newestListedDate: '2026-08-08',
        newestListedLabel: 'Consolidarea din 08.08.2026',
        newerVersions: 2,
      };
      const differs7 = {
        kind: 'text_may_differ',
        portalUrl: portalUrl('1'),
        pageId: p7,
        documentId: null,
        newestListedDate: null,
        newestListedLabel: null,
        newerVersions: null,
      };
      // the card holds every notice whose page the act still serves publicly (not page 424242)
      expect(card7?.notices).toEqual([newer7, differs7]);
      expect(card10?.notices?.map((n) => n.kind)).toEqual(['newer_version_not_served']);
      expect(card10?.newerNotAvailable).toBeGreaterThan(0);
      // a response shows newer_version_not_served only beside its own newerNotAvailable of 0, on a schema
      // over the fresh repository (the suite's has seen the tables absent within the minute)
      const freshSchema = makeExecutableSchema({
        typeDefs: `${scalarTypeDefs}
          type PageInfo { hasNextPage: Boolean!, endCursor: String }
          type Entity { _stub: String }
          type Query { _root: String }
          ${legalTypeDefs}
          ${monitorulTypeDefs}`,
        resolvers: [
          scalarResolvers,
          makeLegalResolvers({
            acts: repo,
            graph: {} as never,
            outline: {} as never,
            render: {} as never,
            searchDeps: {} as never,
            resolveDeps: { base: repo, acts: repo, vocab: {} as never },
          }) as never,
          {
            LegalAct: { gazettePublications: () => [] },
            Query: {
              moIssues: () => ({
                edges: [],
                pageInfo: { hasNextPage: false, endCursor: null },
                total: 0,
              }),
            },
          },
        ],
      });
      for (const actId of ['7', '10']) {
        const res = await graphql({
          schema: freshSchema,
          source: `{ legalAct(actId: "${actId}") { newerNotAvailable notices { kind pageId } } }`,
        });
        expect(res.errors ?? []).toEqual([]);
        const data = res.data as Record<string, unknown>;

        const act = data['legalAct'] as {
          newerNotAvailable: number;
          notices: { kind: string }[];
        };
        expect(
          act.notices.some((n) => n.kind === 'newer_version_not_served'),
          actId
        ).toBe(act.newerNotAvailable === 0);
      }
      // Sol round 2 of ba76d604, SHOULD: a notice names its form only while that exact form serves the
      // notice's page. A public form of act 7 on the card that does not serve p7 (as after a reload moved
      // the page to another form), while another form still serves p7, so the notice itself stays.
      const elsewhere = (
        await q(
          `select f.form_id::text as form_id from legal_v2.forms f
            where f.act_id = 7 and f.privacy_class = 'public' and not f.ended
              and not exists (select 1 from legal_v2.form_components c
                                join legal_v2.text_units u on u.unit_id = c.unit_id
                               where c.form_id = f.form_id and u.page_id = $1)
            order by f.form_id limit 1`,
          [p7]
        )
      ).rows[0] as { form_id: string } | undefined;
      expect(elsewhere).toBeDefined();
      const cardFormIds = new Set(
        (await readFormsForActs(db, ['7']))._unsafeUnwrap().map((f) => f.form_id)
      );
      expect(cardFormIds.has(elsewhere?.form_id ?? '')).toBe(true);
      await q(
        `insert into legal_v2.act_notice (set_id, act_id, kind, page_id, portal_url, form_id,
           newest_listed_date, newest_listed_label, newer_versions, evidence, note) values
         ($1, 7, 'annex_not_served', $2, $3, $4, null, null, null, '{0123456789abcdef}', 'moved form')`,
        [setId, p7, portalUrl('1'), elsewhere?.form_id]
      );
      const moved = (await repo.getActCard({ actId: '7' }))
        ._unsafeUnwrap()
        ?.notices?.find((n) => n.kind === 'annex_not_served' && n.pageId === p7);
      expect(moved).toBeDefined();
      expect(moved?.documentId).toBeNull();
      // Sol round 2 of ba76d604, blocker 1: a page served only through a restricted composition
      // (form_current restricted, the form and its unit public) is not served, so its notice is not
      // either. The control is above: act 10's newer-version notice on p10 is on the card.
      await q(
        `update legal_v2.form_current set privacy_class = 'restricted'
          where form_id in (select c.form_id from legal_v2.form_components c
                              join legal_v2.forms f on f.form_id = c.form_id
                              join legal_v2.text_units u on u.unit_id = c.unit_id
                             where f.act_id = 10 and u.page_id = $1)`,
        [p10]
      );
      const restricted10 = (await repo.getActCard({ actId: '10' }))._unsafeUnwrap();
      expect((restricted10?.notices ?? []).filter((n) => n.pageId === p10)).toEqual([]);
      // a rolled-back migration: the same repository serves cards with no notices, not an error
      await q(
        'drop table legal_v2.act_notice, legal_v2.current_act_notice_set, legal_v2.act_notice_set cascade'
      );
      expect((await repo.getActCard({ actId: '7' }))._unsafeUnwrap()?.notices).toEqual([]);
      // the restricted act 9 has no card, so its notice is never served
      expect((await repo.getActCard({ actId: '9' }))._unsafeUnwrap()).toBeNull();
    }
  );

  // What the held texts say (scrapper migrations 20261223T100000 and T100001; owner,
  // 2026-12-22). Every case above ran without the tables, as a server deployed before the
  // migrations does. Every read that states a status must change in one moment.
  it.skipIf(!HELD_MIGRATIONS_PRESENT)(
    'serves what the held texts say the same on every surface',
    async () => {
      const root = process.env['SCRAPPER_REPO_ROOT'] ?? '';
      const migrate = async (name: keyof typeof HELD_MIGRATIONS): Promise<void> => {
        const full = path.join(root, 'src', 'db', 'prod-migrations', name);
        const actual = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        if (actual !== HELD_MIGRATIONS[name]) throw new Error(`migration drift: ${name} ${actual}`);
        const mod = (await import(pathToFileURL(full).href)) as {
          up: (d: Kysely<unknown>) => Promise<void>;
        };
        await mod.up(db as unknown as Kysely<unknown>);
      };
      const fresh = () => {
        const gate = makeV2BridgeGate(db);
        const legacy = makeLegalActsRepo(db, gate);
        return {
          repo: makeLegalActsRepoV2({ db, legacy }),
          legacy,
          vocab: makeLegalVocabRepo(db, gate),
        };
      };
      type Repos = ReturnType<typeof fresh>;
      const feedOf = async ({ legacy }: Repos) => {
        const items = (await legacy.listRecentChanges({ page: { first: 50 } }))._unsafeUnwrap()
          .items;
        expect((await legacy.countRecentChanges({}))._unsafeUnwrap()).toBe(items.length);
        // the same rows two at a time, with and without a window that drops undated events
        for (const window of [{}, { since: '1900-01-01' }]) {
          const paged: string[] = [];
          let after: string | undefined;
          do {
            const page = (
              await legacy.listRecentChanges({
                ...window,
                page: { first: 2, ...(after !== undefined && { after }) },
              })
            )._unsafeUnwrap();
            paged.push(...page.items.map((c) => c.eventId));
            after = page.next ?? undefined;
          } while (after !== undefined);
          const expected = items.filter((c) => !('since' in window) || c.effectiveDate !== null);
          expect(paged).toEqual(expected.map((c) => c.eventId));
        }
        return items;
      };
      /** The status of every public act, by each read that states one. */
      const statuses = async (repos: Repos) => {
        const { repo, vocab } = repos;
        const list = async (filter: FilterInput) =>
          (
            await repo.listActs({ filter, sort: 'act_year', dir: 'desc', page: { first: 50 } })
          )._unsafeUnwrap().items;
        const byPage: Record<string, string | null> = {};
        const byList: Record<string, string | null> = {};
        for (const act of await list({})) {
          byList[act.actId] = act.statusStated === false ? null : act.status;
          const card = (await repo.getActCard({ actId: act.actId }))._unsafeUnwrap();
          byPage[act.actId] = card?.statusStated === false ? null : (card?.status ?? null);
        }
        const repealed: FilterInput = { status: { in: ['abrogat'] } };
        const filtered = new Set((await list(repealed)).map((act) => act.actId));
        expect(byPage).toEqual(byList);
        expect([...filtered].sort()).toEqual(
          Object.keys(byList)
            .filter((id) => byList[id] === 'abrogat')
            .sort()
        );
        expect((await repo.countActs(repealed))._unsafeUnwrap()).toBe(filtered.size);
        for (const change of await feedOf(repos)) {
          expect(change.status).toBe(byPage[change.actId] ?? 'necunoscut');
        }
        // so do the suggested kinds and issuers, for laws the old corpus lacks too
        for (const [dim, find] of [
          ['act_type', (key: string) => vocab.resolveEnum('act_type', key, 50)],
          ['issuer', (key: string) => vocab.resolveIssuers(key.replace(/-/gu, ' '), 50)],
        ] as const)
          for (const { key, count } of (await repo.countActsBy(dim, {}))._unsafeUnwrap()) {
            const hit = (await find(key))._unsafeUnwrap().find((h) => h.value === key);
            expect([dim, key, hit?.hint]).toEqual([dim, key, `${String(count)} acte`]);
          }
        // the filter's hint counts the acts the filter finds
        for (const { key, count } of (await repo.countActsBy('status', {}))._unsafeUnwrap()) {
          const hint = (await vocab.resolveEnum('status', key, 9))
            ._unsafeUnwrap()
            .find((h) => h.value === key)?.hint;
          expect(hint).toBe(`${String(count)} acte`);
        }
        return byPage;
      };
      const evidence = async ({ repo }: Repos, actId: string) =>
        (await repo.getActCard({ actId }))._unsafeUnwrap()?.statusEvidence;
      const before = await statuses(fresh());
      expect(before).toMatchObject({ '7': 'modificat', '8': null, '10': 'in-vigoare' });

      try {
        // a login that may read what exists so far, and nothing the migrations add
        await q(`create role reader; grant usage on schema legal, legal_v2 to reader;
          grant select on all tables in schema legal, legal_v2 to reader`);
        await migrate('20261223T100000__legal_v2_act_repeals.ts');
        await q('set session_replication_role = replica');
        const set = await q(
          `insert into legal_v2.act_repeal_set (rule_version, generation_seq, read_from, sources,
             counts, code_dirty)
           values ('whole-repeal/1', 4, '2026-05-15', '{}', '{}', true) returning set_id`
        );
        const setId = (set.rows[0] as { set_id: string }).set_id;
        await q(
          `insert into legal_v2.act_repeal (set_id, act_id, repealing_act_id, effective_date,
             effective_basis, target_basis, unit_id, char_start, char_end, clause) values
           ($1, 7, 10, (now() at time zone 'Europe/Bucharest')::date, 'act_date', 'link', 1, 0, 9, 'Se abrogă'),
           ($1, 8, 9, '2026-06-01', 'act_date', 'link', 1, 0, 9, 'Se abrogă'),
           ($1, 10, 7, (now() at time zone 'Europe/Bucharest')::date + 1, 'act_date', 'link', 1, 0, 9, 'Se abrogă')`,
          [setId]
        );
        const day = async (offset: number): Promise<string> =>
          (
            (
              await q(
                `select ((now() at time zone 'Europe/Bucharest')::date + $1::int)::text as day`,
                [offset]
              )
            ).rows[0] as { day: string }
          ).day;
        // a set that is not current says nothing
        const repos = fresh();
        expect(await statuses(repos)).toEqual(before);

        const mark = (current: boolean) =>
          q(
            `update legal_v2.act_repeal_set set is_current = $2,
               made_current_at = coalesce(made_current_at, now()) where set_id = $1`,
            [setId, current]
          );
        await mark(true);
        // 7 from today on; 8 although the old corpus lacks it; 10 only from tomorrow on;
        // an act nothing evaluated keeps no status
        expect(await statuses(repos)).toEqual({ ...before, '7': 'abrogat', '8': 'abrogat' });
        expect(await evidence(repos, '7')).toMatchObject({
          signal: 'held_text',
          abrogated_by: [10],
        });
        // act 9 is restricted: the repeal is stated, the repealing act is not named
        expect(await evidence(repos, '8')).toEqual({
          signal: 'held_text',
          effective_date: '2026-06-01',
          abrogated_by: [],
        });

        // GraphQL, search and MCP state the repeal of 8, which the old corpus lacks
        mount();
        actHits = [
          { actId: '8', score: 1, citationPath: null, headingPath: null, snippet: null, uses: [] },
        ];
        unitHits = [];
        const act = `act { actId status }`;
        const served = await gql(`{
          legalAct(actId: "8") { status statusEvidence bridgedFields inDegree repeal { from by { actId } } }
          named: legalAct(actId: "7") { repeal { from by { actId displayCitation } } }
          fromOldLinks: legalAct(actId: "14") { repeal { from } }
          found: legalSearch(q: "x") { acts { ${act} } }
          all: legalSearch(q: "x", includeHistorical: true) { acts { ${act} } }
          cited: legalSearch(q: "legea 2/2021") { acts { ${act} } caveats }
        }`);
        const eight = [{ act: { actId: '8', status: 'ABROGAT' } }];
        expect(served['legalAct']).toEqual({
          status: 'ABROGAT',
          statusEvidence: { signal: 'held_text', effective_date: '2026-06-01', abrogated_by: [] },
          bridgedFields: [],
          inDegree: null,
          repeal: { from: '2026-06-01', by: null },
        });
        expect(served['named']).toEqual({
          repeal: {
            from: await day(0),
            by: { actId: '10', displayCitation: expect.any(String) as string },
          },
        });
        expect(served['fromOldLinks']).toEqual({ repeal: null });
        expect(served['found']).toEqual({ acts: [] });
        expect(served['all']).toEqual({ acts: eight });
        const cited = served['cited'] as { acts: unknown; caveats: string[] };
        expect(cited.acts).toEqual(eight);
        expect(cited.caveats.join(' ')).toContain(
          'status abrogat din 1 iunie 2026; număr necunoscut de referințe de modificare/completare'
        );
        const card = (await tools
          .find((t) => t.name === 'get_legal_act')
          ?.handler({ actId: '8' })) as unknown as { item: { status: string }; summary: string };
        expect(card.item.status).toBe('abrogat');
        expect(card.summary).toContain('status: abrogat');
        // a login without the right to the new tables is answered from the old corpus
        await db.transaction().execute(async (trx) => {
          await sql`set local role reader`.execute(trx);
          const own = makeLegalActsRepoV2({
            db: trx,
            legacy: makeLegalActsRepo(trx, makeV2BridgeGate(trx)),
          });
          expect((await own.getActCard({ actId: '7' }))._unsafeUnwrap()?.status).toBe('modificat');
          expect((await own.countActs({ status: { in: ['abrogat'] } }))._unsafeUnwrap()).toBe(0);
        });

        // reviewed statuses, beside the set: the set's repeal of 7 stays, the newest row counts
        await migrate('20261223T100001__legal_v2_act_status_reviews.ts');
        await q(
          `insert into legal.act_status_events (event_id, act_id, event_kind, effective_date,
             source_act_id, evidence, event_source, privacy_class) values
           (920, 10, 'abrogare-totala', '2024-01-01', 7, '{"signal": "edge"}', 'portal', 'public'),
           (921, 14, 'abrogare-totala', '2024-02-02', 7, '{"signal": "edge"}', 'portal', 'public'),
           (922, 14, 'abrogare-totala', '2024-03-03', 7, '{"signal": "edge"}', 'portal', 'public'),
           (923, 14, 'abrogare-totala', '2024-02-02', 10, '{"signal": "edge"}', 'portal', 'public'),
           (924, 14, 'abrogare-totala', null, null, '{"signal": "marker"}', 'portal', 'public')`
        );
        const review = (
          act: number,
          status: string | null,
          day: string | null,
          by: number | null,
          verdict: string
        ) =>
          q(
            `insert into legal_v2.act_status_review
               (act_id, status, repealed_from, by_act_id, verdict, source_sha256)
             values ($1, $2, $3, $4, $5, repeat('0', 64))`,
            [act, status, day, by, verdict]
          );
        await review(7, 'in-vigoare', null, null, 'NOT');
        await review(10, 'abrogat', '2024-01-01', 7, 'WHOLE');
        await review(10, 'abrogat-partial', null, 7, 'PART');
        await review(14, 'abrogat', '2024-02-02', 7, 'WHOLE');
        const reviewed = fresh();
        expect(await statuses(reviewed)).toEqual({
          ...before,
          '7': 'abrogat',
          '8': 'abrogat',
          '10': 'abrogat-partial',
          '14': 'abrogat',
        });
        expect(await evidence(reviewed, '10')).toEqual({ signal: 'reviewed_text' });
        // a linked total repeal is stated only where the reviewed one names its act and day;
        // the Portal's own mark (924) stands as long as the act is repealed
        const repeals = async (repos: Repos) =>
          (await feedOf(repos))
            .filter((c) => c.eventKind === 'abrogare-totala')
            .map((c) => c.eventId);
        expect(await repeals(reviewed)).toEqual(['921', '924']);
        const history = async (actId: string) =>
          (await reviewed.legacy.getStatusEvents(actId))._unsafeUnwrap().map((e) => e.eventId);
        expect(await history('10')).not.toContain('920');
        expect(await history('14')).toContain('921');
        expect(await history('14')).not.toContain('922');

        // a day ahead changes nothing until it comes, then the act is repealed; until then
        // neither a link nor the Portal's mark states the repeal
        await review(14, 'modificat', '2999-12-31', 7, 'WHOLE');
        expect((await statuses(reviewed))['14']).toBe('modificat');
        expect(await evidence(reviewed, '14')).toEqual({
          signal: 'reviewed_text',
          repealed_from: '2999-12-31',
          repealed_by: [7],
        });
        mount();
        expect(
          await gql(`{
            ahead: legalAct(actId: "14") { status repeal { from by { actId } } }
            inPart: legalAct(actId: "10") { status repeal { from } }
          }`)
        ).toEqual({
          ahead: { status: 'MODIFICAT', repeal: { from: '2999-12-31', by: { actId: '7' } } },
          inPart: { status: 'ABROGAT_PARTIAL', repeal: null },
        });
        expect(await repeals(reviewed)).toEqual([]);
        await review(14, 'modificat', await day(1), 7, 'WHOLE');
        expect((await statuses(reviewed))['14']).toBe('modificat');
        await review(14, 'modificat', await day(0), 7, 'WHOLE');
        expect((await statuses(reviewed))['14']).toBe('abrogat');
        // the publisher never writes this: "repealed" with its day ahead says nothing
        await review(14, 'abrogat', await day(1), 7, 'WHOLE');
        expect((await statuses(reviewed))['14']).toBe(before['14']);

        // what a text says of an act is withheld too while its number stands for several acts
        await review(14, 'abrogat', await day(0), 7, 'WHOLE');
        await q(`insert into legal.act_documents (document_id, act_id, version_kind, is_canonical, den) values
                 ('D14x', 14, 'original', false, 'LEGE nr. 14 din 1 mai 2024'),
                 ('D14y', 14, 'original', false, 'LEGE nr. 14 din 2 mai 2024')`);
        expect((await statuses(fresh()))['14']).toBeNull();
        await q(`delete from legal.act_documents where document_id in ('D14x', 'D14y')`);
        expect((await statuses(fresh()))['14']).toBe('abrogat');

        // an ordinance that a law rejected is out of force and not repealed, also where the set
        // of repeals or a link says so; until its day it says nothing
        for (const until of ['abrogat', 'in-vigoare']) {
          await review(14, until, await day(1), 7, 'REJECTED');
          expect((await statuses(reviewed))['14']).toBe(before['14']);
        }
        await review(14, 'abrogat', '2024-02-02', 7, 'REJECTED');
        await review(7, 'abrogat', '2024-02-02', 10, 'REJECTED');
        expect(await statuses(reviewed)).toMatchObject({
          '7': 'iesit-din-vigoare',
          '14': 'iesit-din-vigoare',
        });
        expect(await evidence(reviewed, '14')).toEqual({
          signal: 'reviewed_text',
          rejected_by: [7],
        });
        expect(await history('14')).not.toContain('921');
        mount();
        expect(
          await gql(`{ legalAct(actId: "14") { status repeal { from } rejectedBy { actId } } }`)
        ).toEqual({
          legalAct: { status: 'IESIT_DIN_VIGOARE', repeal: null, rejectedBy: { actId: '7' } },
        });
        // the links say the same on both ends, and that a decree, which promulgated the law, is
        // only a reference; a filter by relation follows what is said, not what is stored
        await q(`insert into legal.act_references (source_document_id, ref_index, relation, target_raw,
                   target_class, target_act_id, resolution) values
                 ('D7', 95, 'abroga', 'OUG 14/2024', 'domestic', 14, 'unique'),
                 ('D10', 95, 'abroga', 'OUG 14/2024', 'domestic', 14, 'unique')`);
        await q(`update legal.acts set act_type = 'oug' where act_id = 14`);
        await q(`update legal.acts set act_type = 'decret' where act_id = 10`);
        mount();
        const linked = (await gql(`{
          of: legalAct(actId: "14") { timeline { label }
            all: links(direction: IN) { edges { relation sourceAct { actId } } }
            repeals: links(direction: IN, relation: [ABROGA]) { edges { relation } }
            rejections: links(direction: IN, relation: [RESPINGE]) { edges { relation } } }
          by: legalAct(actId: "7") { links(direction: OUT, relation: [RESPINGE]) { edges { relation targetAct { actId } } } }
        }`)) as {
          of: Record<'all' | 'repeals' | 'rejections', { edges: unknown[] }> & {
            timeline: { label: string }[];
          };
          by: { links: { edges: unknown[] } };
        };
        expect(linked.of.all.edges).toEqual(
          expect.arrayContaining([
            { relation: 'RESPINGE', sourceAct: { actId: '7' } },
            { relation: 'FACE_REFERIRE', sourceAct: { actId: '10' } },
          ])
        );
        expect(linked.of.repeals.edges).toEqual([]);
        expect(linked.of.rejections.edges).toEqual([{ relation: 'RESPINGE' }]);
        expect(linked.by.links.edges).toEqual([
          { relation: 'RESPINGE', targetAct: { actId: '14' } },
        ]);
        const labels = linked.of.timeline.map((entry) => entry.label);
        expect(labels).toContain('respingere prin Legea nr. 1/2020');
        expect(labels.join(' ')).not.toContain('abrogare');
        await q(`delete from legal.act_references where ref_index = 95`);
        await q(`update legal.acts set act_type = 'lege' where act_id in (10, 14)`);

        // withdrawn reviews and a set taken back restore the old answers, and so do
        // rolled-back migrations
        for (const act of [7, 10, 14]) await review(act, null, null, null, 'WITHDRAWN');
        await mark(false);
        expect(await statuses(reviewed)).toEqual(before);
        // one source without the other
        await q('drop table legal_v2.act_repeal, legal_v2.act_repeal_set cascade');
        await review(10, 'abrogat', '2024-01-01', 7, 'WHOLE');
        expect(await statuses(fresh())).toEqual({ ...before, '10': 'abrogat' });
        await q('drop table legal_v2.act_status_review cascade');
        expect(await statuses(fresh())).toEqual(before);
      } finally {
        actHits = [];
        unitHits = [sectionHit];
        await q('delete from legal.act_status_events where event_id between 920 and 924');
        await q('set session_replication_role = default');
      }
    }
  );
  it('only reads a whole article while the form, nested provisions and category are public', async () => {
    // Like the surrounding fixture, this runs in an empty throwaway database.
    // The classification reader needs just this four-table shape.
    const heading = 'Articolul 4';
    const paragraph = '(1) Harta se publică în 8 zile.';
    const article = `${heading}\n${paragraph}`;
    const masthead = 'Lege de probă';
    const start = masthead.length + 1;
    const childStart = start + heading.length + 1;
    const text = masthead + '\n' + article;
    const hash = createHash('sha256').update(text).digest('hex');
    const render = (parts: readonly string[]) => ({
      format: 'tldf-unit',
      format_version: '1',
      offset_unit: 'utf16_code_unit',
      contains_non_bmp: false,
      shape: 'standard_articles',
      marks: [],
      blocks: [
        {
          id: 'title',
          kind: 'titlu_act',
          type: 'TAC',
          span: [0, masthead.length],
          content: [{ text: masthead, span: [0, masthead.length] }],
        },
        {
          id: 'a4',
          kind: 'articol',
          type: 'ART',
          span: [start, text.length],
          label: heading,
          number: { key: '4', system: 'arabic' },
          content: [
            { text: heading, span: [start, start + heading.length], role: 'ttl', sep: '\n' },
          ],
          children: parts.map((part, i) => {
            const key = String(i + 1);
            const at = childStart + parts.slice(0, i).join('\n').length + (i === 0 ? 0 : 1);
            const span = [at, at + part.length];
            return {
              id: 'a4_al' + key,
              kind: 'alineat',
              type: 'ALN',
              span,
              number: { key, system: 'arabic' },
              content: [{ text: part, span, role: 'bdy', sep: '\n' }],
            };
          }),
        },
      ],
    });
    const body = JSON.stringify(render([paragraph]));
    const node = async (args: Record<string, unknown>) =>
      tools.find((t) => t.name === 'get_legal_node')!.handler({ documentId: 'f9711', ...args });
    const read = () => node({ path: 'a4', includeText: true });
    const byNumber = () => node({ articleNumber: 4, paragraphNumber: '1', includeText: true });
    const readParagraph = (paragraphNumber = '1') =>
      node({ path: 'a4', paragraphNumber, includeText: true });
    await q(`create schema legal_v2_analytics;
        create table legal_v2_analytics.current_insights_layer as select 1 as layer_id,true as singleton;
        create table legal_v2_analytics.insights_layer as select 1 as layer_id,now() as published_at,
          '{"rules":{"felul":"fixture"},"values":{"weak_bases":[]}}'::jsonb as method;
        create table legal_v2_analytics.insight_act as select 1 as layer_id,7::bigint as act_id,
          'rule-making'::text as felul_group,'lege'::text as felul_kind,'text'::text as felul_basis;
        create table legal_v2_analytics.act_class_added as select 'fixture'::text as rules_version,
           act_id,felul_group,felul_kind,felul_basis from legal_v2_analytics.insight_act where false;`);
    try {
      await q('set session_replication_role = replica');
      await q(`insert into legal_v2.forms(form_id,act_id,form_kind,form_key,accepted,body_resolved,
       portal_order_date,caveat,portal_label_date,privacy_class)
       values(9711,7,'consolidation','cons:test',true,true,'2026-01-01','unofficial_consolidation','2026-01-01','public')`);
      await q(
        `insert into legal_v2.text_units(unit_id,capture_ref_id,custody_lane,page_id,route,
        requested_url,body_sha256,captured_at,parse_lane,parse_source_id,parse_build_id,parse_result_digest,
        parse_run_id,certificate_id,content_parser_version,compiler_version,load_run_id,text_sha256,
        content_digest,render_state,sealed)
       overriding system value values(9711,9711,'l','9711','afis','https://fixture.invalid/law','b',now(),
        'afis','9711','build','r',1,1,'v9','v1',1,$1,'cd','structured',true)`,
        [hash]
      );
      await q(`insert into legal_v2.unit_render values(9711,0,$1,0,$2,'public')`, [
        body,
        text.length,
      ]);
      await q(
        `insert into legal_v2.unit_provisions (unit_id,provision_seq,parent_seq,kind,citation_path,
         address_state,label_raw,char_start,char_end,address,content_key,privacy_class)
        values (9711,0,null,'articol',null,'unnumbered','Articolul 4',$1,$2,'art:4','k1:fixture','public'),
               (9711,1,0,'alineat',null,'unnumbered',null,$3,$2,'art:4/alin:1','k1:fixture-p1','restricted')`,
        [start, text.length, childStart]
      );
      await q(`insert into legal_v2.form_components(form_id,ordinal,slot,unit_id) values(9711,0,'whole',9711);
        insert into legal_v2.form_current values(9711,'cd',1,'public');
        insert into legal_v2.form_sources(binding_id,subject_kind,act_id,form_id,page_id,route,capture_ref_id,
          requested_url,body_sha256,is_latest,status,method,component_slot)
          values(9711,'capture',7,9711,'9711','afis',9711,'https://fixture.invalid/law','b',true,'bound','rule','whole')`);
      const withheld = await read();
      expect(withheld).toMatchObject({ ok: true, items: [], meta: { textStatus: 'unavailable' } });
      const denied = await readParagraph();
      expect(denied).toMatchObject({ ok: true, items: [], meta: { textStatus: 'unavailable' } });
      expect(JSON.stringify(denied)).not.toContain(paragraph);
      const position = () => node({ articleNumber: '4', paragraphNumber: 1 });
      const noLocation = async () => {
        const unavailable = await position();
        expect(unavailable).toMatchObject({ ok: true, items: [] });
        expect(unavailable.link).toBeUndefined();
      };
      await noLocation();
      expect(await byNumber()).toMatchObject({
        ok: true,
        items: [],
        meta: { textStatus: 'unavailable' },
      });
      await q(`update legal_v2.unit_provisions set privacy_class='public' where unit_id=9711`);
      const shown = await read();
      expect(shown).toMatchObject({
        ok: true,
        items: [{ path: 'a4', text: article }],
        meta: {
          actId: '7',
          generationToken: 'gen1:f9711:1:v1',
          edition: { versionKind: 'consolidare', caveat: 'unofficial_consolidation' },
        },
      });
      expect(JSON.stringify(shown)).not.toContain(hash);
      expect(await node({ articleNumber: '4' })).toMatchObject({
        ok: true,
        items: [{ path: 'a4', link: 'https://t/legislation/acts/7?doc=%22f9711%22&nod=%22a4%22' }],
        meta: { locatorStatus: 'one_candidate' },
      });
      const shownParagraph = await readParagraph();
      expect(shownParagraph).toMatchObject({
        ok: true,
        items: [{ path: 'a4_al1', text: paragraph, charStart: childStart, charEnd: text.length }],
        link: 'https://t/legislation/acts/7?doc=%22f9711%22&nod=%22a4_al1%22',
        meta: { textStatus: 'public_paragraph', article: { path: 'a4', numberKey: '4' } },
      });
      expect(shownParagraph.items).toHaveLength(1);
      const justAnchor = await position();
      expect(justAnchor).toMatchObject({
        items: [{ nodeKind: 'alineat', numberKey: '1', path: 'a4_al1' }],
        meta: { textStatus: 'not_requested', locatorStatus: 'paragraph' },
        link: shownParagraph.link,
      });
      expect(JSON.stringify(justAnchor)).not.toContain(paragraph);
      expect(justAnchor.items?.[0]).not.toHaveProperty('text');
      expect(JSON.stringify(shownParagraph)).not.toContain(hash);
      expect(await byNumber()).toEqual({
        ...shownParagraph,
        query: { documentId: 'f9711', articleNumber: 4, paragraphNumber: '1', includeText: true },
      });
      expect(await node({ articleNumber: '4', includeText: true })).toEqual({
        ...shown,
        query: { documentId: 'f9711', articleNumber: '4', includeText: true },
      });
      // Simulate a stale or misbound locator. A correct path is insufficient.
      const guarded = makeV2ArticleReader(db, makeV2BridgeGate(db));
      for (const stale of [
        { actId: '8', articleNumber: '4' },
        { actId: '7', articleNumber: '5' },
      ]) {
        expect(await guarded('f9711', 'a4', '1', stale)).toEqual(ok(null));
      }
      // A repeated number introduced after lookup must be detected in the
      // text transaction, independent of any previous cached outline.
      await q(`insert into legal_v2.unit_provisions (unit_id,provision_seq,parent_seq,kind,citation_path,
         address_state,label_raw,char_start,char_end,address,content_key,privacy_class)
        values (9711,2,null,'articol',null,'unnumbered','Articolul 4',0,1,'anexa:1/art:4','k1:fixture-second','public')`);
      expect(await guarded('f9711', 'a4', '1', { actId: '7', articleNumber: '4' })).toEqual(
        ok(null)
      );
      await q('delete from legal_v2.unit_provisions where unit_id=9711 and provision_seq=2');
      expect(await byNumber()).toMatchObject({ items: [{ text: paragraph }] });
      expect(await readParagraph('2')).toMatchObject({
        ok: true,
        items: [],
        meta: { textStatus: 'unavailable' },
      });

      // A broken binding withholds the paragraph, never the whole article.
      for (const broken of ['parent_seq=null', "address='art:5/alin:1'"]) {
        await q(`update legal_v2.unit_provisions set ${broken}
          where unit_id=9711 and provision_seq=1`);
        expect(await readParagraph()).toEqual(denied);
        await noLocation();
        expect(await read()).toEqual(shown);
        await q(`update legal_v2.unit_provisions set parent_seq=0,address='art:4/alin:1'
          where unit_id=9711 and provision_seq=1`);
      }
      expect(await readParagraph()).toEqual(shownParagraph);
      await q(`update legal_v2_analytics.insight_act set felul_group='individual'`);
      expect(await read()).toEqual(withheld);
      expect(await readParagraph()).toEqual(denied);
      await noLocation();
      await q(`update legal_v2_analytics.insight_act set felul_group='rule-making';
        update legal_v2.unit_render set body=repeat(' ',270000)||body where unit_id=9711`);
      expect(await read()).toEqual(withheld);
      // A large public form may support the address even when the excerpt
      // budget bars reading text. The legacy whole-article read stays withheld.
      const large = await readParagraph();
      expect(large).toMatchObject({
        items: justAnchor.items,
        link: justAnchor.link,
        meta: { textStatus: 'unavailable', locatorStatus: 'paragraph' },
      });
      expect(JSON.stringify(large)).not.toContain(paragraph);
      expect(await position()).toEqual(justAnchor);
      // The public page, form and act have distinct identifiers. A capture
      // can still serve the reader after its Portal page has changed.
      expect(large.meta).not.toHaveProperty('edition');
      const sourceUrl = 'https://legislatie.just.ro/Public/DetaliiDocumentAfis/900000071';
      const bind = async () => {
        await q(`update legal_v2.forms set caveat=null, portal_label_date='2025-12-30'
          where form_id=9711`);
        for (const [table, key] of [
          ['form_sources', 'binding_id'],
          ['text_units', 'unit_id'],
        ] as const) {
          await q(
            `update legal_v2.${table} set route='afis', page_id='900000071', requested_url=$1,
              final_url=null, body_sha256=repeat('b',64) where ${key}=9711`,
            [sourceUrl]
          );
        }
        await q(`update legal_v2.form_sources set act_id=7, is_latest=true, privacy_class='public'
          where binding_id=9711`);
      };
      await bind();
      const edition = {
        documentId: 'f9711',
        versionKind: 'consolidare',
        versionDate: '2026-01-01',
        portalLabelDate: '2025-12-30',
        caveat: 'unofficial_consolidation',
        sourceUrl,
      };
      const located = await readParagraph();
      expect(located).toMatchObject({
        items: justAnchor.items,
        link: justAnchor.link,
        meta: { edition, textStatus: 'unavailable', locatorStatus: 'paragraph' },
      });
      expect(located.meta).toHaveProperty('edition', edition);
      expect(located.summary).toContain('Unofficial consolidation');
      expect(located.summary).toContain('dates conflict');
      expect(located.items?.[0]).not.toHaveProperty('text');
      expect(JSON.stringify(located)).not.toContain(paragraph);
      expect(await position()).toEqual(justAnchor);
      expect(await read()).toEqual(withheld);
      expect((await byNumber()).meta).toEqual(located.meta);
      expect((await readParagraph('2')).meta).not.toHaveProperty('edition');
      for (const [kind, label] of [
        ['consolidation', '2026-01-01'],
        ['republication', '2025-12-30'],
        ['original', null],
      ] as const) {
        await q('update legal_v2.forms set form_kind=$1,portal_label_date=$2 where form_id=9711', [
          kind,
          label,
        ]);
        const other = await readParagraph();
        expect(other.meta).toHaveProperty('edition.sourceUrl', sourceUrl);
        expect(other.meta).toHaveProperty('edition.portalLabelDate', label);
        expect(other.summary).not.toContain('dates conflict');
      }
      await q(
        "update legal_v2.forms set form_kind='consolidation',portal_label_date='2025-12-30' where form_id=9711"
      );
      await q(`update legal_v2.form_sources set final_url=requested_url where binding_id=9711;
          update legal_v2.text_units set final_url=requested_url where unit_id=9711`);
      expect(await readParagraph()).toEqual(located);
      await bind();
      for (const change of [
        `update legal_v2.form_sources set body_sha256='' where binding_id=9711;
         update legal_v2.text_units set body_sha256='' where unit_id=9711`,
        'update legal_v2.form_sources set act_id=8 where binding_id=9711',
        'update legal_v2.form_sources set is_latest=false where binding_id=9711',
        "update legal_v2.form_sources set final_url=requested_url||'2' where binding_id=9711",
        "update legal_v2.text_units set final_url=requested_url||'2' where unit_id=9711",
        "update legal_v2.text_units set page_id='9711' where unit_id=9711",
        "update legal_v2.form_sources set body_sha256=repeat('c',64) where binding_id=9711",
        "update legal_v2.form_sources set route='detail' where binding_id=9711",
        "update legal_v2.text_units set requested_url=requested_url||'?v=1' where unit_id=9711",
        `update legal_v2.text_units set requested_url=replace(requested_url,'.ro/','.ro.invalid/') where unit_id=9711;
         update legal_v2.form_sources set requested_url=replace(requested_url,'.ro/','.ro.invalid/') where binding_id=9711`,
      ]) {
        await q(change);
        expect(await readParagraph()).toEqual(large);
        await bind();
      }
      for (const page of ['0900000071', '1234567890123456789']) {
        const url = sourceUrl.replace('900000071', page);
        await q(
          'update legal_v2.form_sources set page_id=$1,requested_url=$2 where binding_id=9711',
          [page, url]
        );
        await q('update legal_v2.text_units set page_id=$1,requested_url=$2 where unit_id=9711', [
          page,
          url,
        ]);
        expect(await readParagraph()).toEqual(large);
      }
      await bind();
      await q("update legal_v2.form_sources set privacy_class='restricted' where binding_id=9711");
      await noLocation();
      expect(await readParagraph()).toEqual(denied);
      await bind();
      // A repeated render id would scroll to the wrong block, even if the
      // provision table and a second block agree on this paragraph's span.
      const duplicate = body.replace('"id":"title"', '"id":"a4_al1"');
      expect(duplicate).not.toEqual(body);
      await q('update legal_v2.unit_render set body=$1 where unit_id=9711', [duplicate]);
      await noLocation();
      expect(await readParagraph()).toEqual(denied);
      // The article-only locator must not advertise a duplicate anchor either.
      const duplicateArticle = body.replace('"id":"title"', '"id":"a4"');
      await q('update legal_v2.unit_render set body=$1 where unit_id=9711', [duplicateArticle]);
      const ambiguous = await makeV2OutlineReader(db).articleLocations('f9711', '4');
      expect(ambiguous.isOk() && ambiguous.value).toMatchObject({
        matchCount: 1,
        candidates: [{ addressable: false }],
      });
      await noLocation();
      await q('update legal_v2.unit_render set body=$1 where unit_id=9711', [body]);
      expect((await read()).items).toHaveLength(1);
      // The parser can assign a second paragraph inside an amendment quotation.
      // Keep offsets fixed. With the quotes removed the same node yields verified text.
      const first = '(1) Citat „aici';
      const second = '(2) În 8 zile.”';
      const secondAt = childStart + first.length + 1;
      await q(
        'update legal_v2.unit_provisions set char_end=$1 where unit_id=9711 and provision_seq=1',
        [secondAt - 1]
      );
      await q(
        `insert into legal_v2.unit_provisions (unit_id,provision_seq,parent_seq,kind,citation_path,
         address_state,label_raw,char_start,char_end,address,content_key,privacy_class)
        values (9711,2,0,'alineat',null,'unnumbered',null,$1,$2,'art:4/alin:2','k1:fixture-p2','public')`,
        [secondAt, text.length]
      );
      for (const quoted of [true, false]) {
        const parts = quoted ? [first, second] : ['(1) X alin. (2)', '(2) În 10 zile.'];
        const full = text.replace(paragraph, parts.join('\n'));
        expect(full.length).toBe(text.length);
        await q('update legal_v2.text_units set text_sha256=$1 where unit_id=9711', [
          createHash('sha256').update(full).digest('hex'),
        ]);
        await q('update legal_v2.unit_render set body=$1 where unit_id=9711', [
          JSON.stringify(render(parts)),
        ]);
        const request = { articleNumber: 4, paragraphNumber: 2 };
        const excerpt = await node({ ...request, includeText: true });
        expect(excerpt.meta).toHaveProperty('edition', edition);
        if (!quoted) {
          expect(excerpt).toMatchObject({
            meta: { textStatus: 'public_paragraph' },
            items: [{ text: parts[1] }],
          });
          const whole = await read();
          const articleWords = [heading, ...parts].join('\n');
          expect(whole.items?.[0]).toMatchObject({ text: articleWords });
          expect(excerpt.meta).toMatchObject({
            article: { text: articleWords, link: whole.link },
          });
          expect(excerpt.summary).toContain('complete article');
          expect((await node(request)).meta).not.toHaveProperty('article.text');
          const unreferenced = await readParagraph('1');
          expect(unreferenced.meta?.['article']).toEqual({ path: 'a4', numberKey: '4' });
          expect(unreferenced.summary).toContain('Only the requested paragraph in this edition.');
          continue;
        }
        expect(excerpt.meta).toMatchObject({ textStatus: 'unavailable' });
        expect(excerpt.meta).not.toHaveProperty('article.text');
        for (const result of [excerpt, await node(request)]) {
          expect(result.meta).toMatchObject({ locatorStatus: 'paragraph' });
          expect(result.link).toContain('&nod=%22a4_al2%22');
          expect(result.summary).toContain('parser');
          expect(result.summary).toContain('quoted amendment');
          expect(result.items?.[0]).not.toHaveProperty('text');
        }
      }
      expect((await read()).items).toHaveLength(1);
      await q(`update legal_v2.forms set privacy_class='restricted' where form_id=9711`);
      await noLocation();
      expect(await read()).toEqual(withheld);
      expect(await readParagraph()).toEqual(denied);
      expect(await byNumber()).toMatchObject({
        ok: true,
        items: [],
        meta: { locatorStatus: 'unavailable' },
      });
      expect(await node({ articleNumber: 4 })).toMatchObject({
        ok: true,
        items: [],
        meta: { locatorStatus: 'unavailable' },
      });
    } finally {
      try {
        await q(`delete from legal_v2.form_sources where binding_id=9711;
         delete from legal_v2.form_current where form_id=9711;
         delete from legal_v2.form_components where form_id=9711;
         delete from legal_v2.unit_provisions where unit_id=9711;
         delete from legal_v2.unit_render where unit_id=9711;
         delete from legal_v2.text_units where unit_id=9711;
         delete from legal_v2.forms where form_id=9711;
         drop schema legal_v2_analytics cascade;`);
      } finally {
        await q('set session_replication_role = default');
      }
    }
  });
});

/** The fixture, written with triggers off. */
const seed = async (q: (t: string, p?: unknown[]) => Promise<pg.QueryResult>): Promise<void> => {
  await q('set session_replication_role = replica');
  await q(`insert into legal_v2.load_runs (job_kind, loader_version, code_dirty)
           values ('act_load', 't', false)`);
  await q(`insert into legal_v2.package_receipts (load_run_id, unit_kind, act_id, package_seq,
             generation_seq, release_selection_seq, act_identity_digest, input_digest,
             output_digest, outcome)
           values (1, 'act_package', 7, 1, 4, 1, 'd', 'i', 'o', 'published')`);
  await q(`insert into legal_v2.acts (act_id, act_natural_key, act_type, act_number, act_year,
             issuer_slug, display_citation, identity_generation_seq, privacy_class) values
           (7, 'lege:1:2020:', 'lege', '1', 2020, 'parlamentul', 'lege:1:2020:', 4, 'public'),
           (8, 'lege:2:2021:', 'lege', '2', 2021, 'parlamentul', 'lege:2:2021:', 4, 'public'),
           (9, 'lege:3:2022:', 'lege', '3', 2022, 'secret-issuer', 'lege:3:2022:', 4, 'restricted'),
           (10, 'lege:10:2023:', 'lege', '10', 2023, 'parlamentul', 'lege:10:2023:', 4, 'public'),
           (11, 'decret::2001:', 'decret', null, 2001, null, 'decret::2001:', 4, 'public'),
           (12, 'lege:12:2024:', 'lege', '12', 2024, 'parlamentul', 'lege:12:2024:', 4, 'public'),
           (13, 'lege:13:2024:', 'lege', '13', 2024, 'parlamentul', 'lege:13:2024:', 4, 'public'),
           (14, 'lege:14:2024:', 'lege', '14', 2024, 'parlamentul', 'lege:14:2024:', 4, 'public')`);
  // the exact-citation search finds an act by these
  await q(`insert into legal_v2.act_citation_keys (act_type, act_number, act_year, act_id) values
           ('lege', '2', 2021, 8), ('lege', '10', 2023, 10)`);
  await q(`insert into legal_v2.page_acts values ('5101', 7, 'ledger_member', 'public'),
           ('777', 9, 'ledger_member', 'public')`);
  // forms: 101 consolidation (served), 103 original (restricted chunk),
  // 104 restricted form, 105 consolidation without label or date
  await q(`insert into legal_v2.forms (form_id, act_id, form_kind, form_key, accepted,
             body_resolved, portal_order_date, caveat, portal_label_date, privacy_class) values
           (101, 7, 'consolidation', 'cons:2024', true, true, '2024-03-01',
            'unofficial_consolidation', '2024-03-01', 'public'),
           (103, 7, 'original', 'orig', true, true, '2020-01-10', null, null, 'public'),
           (104, 7, 'consolidation', 'cons:2025', true, true, '2025-01-01',
            'unofficial_consolidation', '2025-01-01', 'restricted'),
           (105, 7, 'consolidation', 'cons:2023', true, true, '2023-01-01',
            'unofficial_consolidation', null, 'public'),
           (901, 9, 'original', 'orig', true, true, '2022-01-01', null, null, 'public'),
           (106, 7, 'consolidation', 'cons:2025-05', true, true, '2025-05-06', 'unofficial_consolidation', '2025-05-06', 'public'),
           (107, 7, 'original', 'orig2', true, true, '2019-01-01', null, null, 'public'),
           (110, 10, 'original', 'orig', true, true, '2023-01-01', null, null, 'public'),
           (111, 10, 'republication', 'rep', true, true, '2023-01-01', null, null, 'public'),
           (120, 12, 'original', 'orig', true, true, '2020-05-01', null, null, 'public'),
           (121, 12, 'consolidation', 'cons:2025', true, true, '2025-05-01',
            'unofficial_consolidation', '2025-05-01', 'public'),
           (130, 13, 'original', 'orig', true, true, null, null, null, 'public'),
           (140, 14, 'original', 'orig', true, false, '2024-02-01', null, null, 'public')`);
  // form 121, the newest of act 12 and with text, is ended
  await q(`update legal_v2.forms set ended = true where form_id = 121`);
  // form 111 is listed by the Portal, form 110 (the original) is not
  await q(`update legal_v2.forms set portal_list_position = 4 where form_id = 111`);
  const body = JSON.stringify({
    format: 'tldf-unit',
    format_version: '1',
    offset_unit: 'utf16_code_unit',
    contains_non_bmp: false,
    shape: 'paragraph_stream',
    blocks: [
      {
        id: 'b1',
        kind: 'paragraf',
        type: 'PAR',
        span: [0, 3],
        content: [{ text: 'Art', span: [0, 3] }],
      },
      {
        id: 'i1',
        kind: 'imagine',
        type: 'IMG',
        span: [3, 3],
        content: [],
        asset: { asset_ordinal: 0, width: 10, height: 10, alt: 'Imagine secreta' },
      },
    ],
    marks: [{ ordinal: 0, kind: 'reference', span: [0, 3], link_ordinal: 0 }],
  });
  for (const [unit, form, page] of [
    [2, 101, '5101'],
    [3, 103, '5103'],
    [4, 104, '5104'],
    [5, 105, '5105'],
    [9, 901, '5901'],
    [8, 107, '5107'],
    [10, 110, '5110'],
    [12, 120, '5120'],
    [13, 121, '5121'],
    [14, 130, '5130'],
  ] as const) {
    await q(
      `insert into legal_v2.text_units (unit_id, capture_ref_id, custody_lane, page_id, route,
         requested_url, body_sha256, captured_at, parse_lane, parse_source_id, parse_build_id,
         parse_result_digest, parse_run_id, certificate_id, content_parser_version,
         compiler_version, load_run_id, text_sha256, content_digest, render_state, sealed)
       overriding system value values ($1, $1, 'l', $2, 'afis', 'unit-url', 'b', now(), 'afis',
         $2, 'build', 'r', 1, 1, 'v9', 'unit-compiler-v1', 1, 't', 'cd', 'structured', true)`,
      [unit, page]
    );
    await q(`insert into legal_v2.unit_render values ($1, 0, $2, 0, 3, $3)`, [
      unit,
      body,
      unit === 3 ? 'restricted' : 'public',
    ]);
    await q(
      `insert into legal_v2.unit_provisions (unit_id, provision_seq, kind, citation_path,
         address_state, label_raw, char_start, char_end, address, content_key, privacy_class)
       values ($1, 0, 'articol', null, 'unnumbered', 'Articolul 1', 0, 3, 'art:1', 'k1:abc', $2),
              ($1, 1, 'alineat', null, 'unnumbered', null, 0, 3, null, null, 'restricted')`,
      // unit 3 (form 103) and unit 8 (form 107): their provisions are withheld
      [unit, unit === 3 || unit === 8 ? 'restricted' : 'public']
    );
    await q(
      `insert into legal_v2.unit_links (unit_id, ordinal, char_start, char_end, href,
         target_page_id, target_route, privacy_class)
       values ($1, 0, 0, 3, '~/../Public/DetaliiDocumentAfis/777', '777', 'afis', 'public')`,
      [unit]
    );
    await q(
      `insert into legal_v2.unit_assets values ($1, 0, null, 'portal-image:x', 'a.jpg', 'restricted')`,
      [unit]
    );
    await q(
      `insert into legal_v2.form_components (form_id, ordinal, slot, unit_id)
             values ($1, 0, 'whole', $2)`,
      [form, unit]
    );
    await q(`insert into legal_v2.form_current values ($1, 'cd', 1, 'public')`, [form]);
    await q(
      `insert into legal_v2.form_sources (binding_id, subject_kind, act_id, form_id, page_id,
         route, capture_ref_id, requested_url, body_sha256, is_latest, status, method, component_slot)
       values ($1, 'capture', (select act_id from legal_v2.forms where form_id = $2), $2, $3,
         'afis', $1, $4, 'b', true, 'bound', 'rule', 'whole')`,
      [unit, form, page, `https://legislatie.just.ro/Public/DetaliiDocumentAfis/${page}`]
    );
  }
  await seedPair(q);
  await seedSharedPointer(q);
  // page 5200: afis capture HELD, detail capture bound to 101 — must not fall through
  await q(`insert into legal_v2.form_sources (binding_id, subject_kind, act_id, form_id, page_id,
             route, capture_ref_id, requested_url, body_sha256, is_latest, status, method) values
           (20, 'capture', 7, 101, '5200', 'afis', 20, 'u', 'b', true, 'held', 'rule'),
           (21, 'capture', 7, 101, '5200', 'detail', 21, 'u', 'b', true, 'bound', 'rule')`);
  await q(`update legal_v2.identity_publication set generation_seq = 4,
             release_selection_seq = 1, act_partition_digest = 'a', identity_set_digest = 'b',
             unassigned_digest = 'c'`);

  // The old corpus: acts 7 and 9 (not 8).
  await q(`insert into legal.acts values
           (7, 'lege/1/2020', 'lege', '1', 2020, 'parlamentul', 'D7', 'Legea nr. 1/2020',
            'modificat', '{"abrogated_by": [9, 7]}', null, 3),
           (9, 'lege/3/2022', 'lege', '3', 2022, 'secret-issuer', 'D9', 'Legea nr. 3/2022',
            'in-vigoare', '{}', null, 1),
           (10, 'lege/10/2023', 'lege', '10', 2023, 'parlamentul', 'D10', 'Legea nr. 10/2023',
            'in-vigoare', '{}', '2023-02-01', 0),
           (14, 'lege/14/2024', 'lege', '14', 2024, 'parlamentul', 'D14', 'Legea nr. 14/2024',
            'in-vigoare', '{}', null, 0)`);
  await q(`insert into legal.act_documents (document_id, act_id, is_canonical, title) values
           ('D7', 7, true, 'Titlu 7'), ('D7b', 7, false, 'Titlu 7 (alt)'),
           ('D10', 10, true, 'Titlu 10'), ('D10b', 10, false, 'Titlu 10 (republicat)'),
           ('D9', 9, true, 'Titlu secret'), ('D14', 14, true, 'Titlu 14')`);
  // Summaries on the canonical documents of acts 10 and 14 (act 7 has none).
  await q(`insert into legal.document_summaries (document_id, document_category, domains,
             penalties_mentioned) values
           ('D10', 'lege', '{fiscal-si-bugetar}', false),
           ('D14', 'lege', '{fiscal-si-bugetar}', false)`);
  // References: 9 modifies 7 (restricted citing act), 7 cites 9 (restricted target).
  await q(`insert into legal.act_references (source_document_id, ref_index, relation, target_raw,
             target_class, target_act_id, resolution) values
           ('D9', 1, 'modifica', 'Legea 1/2020', 'domestic', 7, 'unique'),
           ('D7', 1, 'face-referire', 'Legea 3/2022', 'domestic', 9, 'unique'),
           ('D7b', 1, 'modifica', 'Legea 1/2020', 'domestic', 7, 'unique'),
           ('D10b', 1, 'modifica', 'Legea 1/2020', 'domestic', 7, 'unique')`);
  await q(`insert into legal.act_status_events values
           (1, 7, 'modificare', '2024-01-01', null, '{}', 'portal', 'public'),
           (2, 7, 'modificare', '2024-02-01', 9, '{}', 'portal', 'public'),
           (3, 9, 'promulgare', '2022-01-01', null, '{}', 'portal', 'public')`);
  await q(`insert into legal.document_link_edges values
           (1, 'D9', null, 0, 'x', 'act', 7, null, null, null, 0, 1, 'public'),
           (2, 'D7', null, 1, 'y', 'act', 7, null, null, null, 0, 1, 'public')`);
  await q('set session_replication_role = origin');
};

/**
 * The design's shared pointer (Codul fiscal, page 209845): two dated headers of act 16 whose
 * links name ONE body page that serves two dates. Its capture is conflicting, so neither form
 * gets a body: two gaps (header plus missing body) and no served pair. Form 160, the original,
 * is the act's readable text.
 */
const seedSharedPointer = async (
  q: (t: string, p?: unknown[]) => Promise<pg.QueryResult>
): Promise<void> => {
  await q(`insert into legal_v2.acts (act_id, act_natural_key, act_type, act_number, act_year,
             issuer_slug, display_citation, identity_generation_seq, privacy_class) values
           (16, 'lege:16:2010:', 'lege', '16', 2010, 'parlamentul', 'lege:16:2010:', 4, 'public')`);
  await q(`insert into legal_v2.forms (form_id, act_id, form_kind, form_key, accepted,
             body_resolved, portal_order_date, caveat, portal_label_raw, portal_label_date,
             privacy_class) values
           (160, 16, 'original', 'orig', true, true, '2010-01-01', null, null, null, 'public'),
           (161, 16, 'consolidation', 'cons:2025-01', true, false, '2025-01-01',
            'unofficial_consolidation', 'Consolidarea din 01.01.2025', '2025-01-01', 'public'),
           (162, 16, 'consolidation', 'cons:2025-06', true, false, '2025-06-01',
            'unofficial_consolidation', 'Consolidarea din 01.06.2025', '2025-06-01', 'public')`);
  for (const [unit, form, page, slot] of [
    [16, 160, '5160', 'whole'],
    [17, 161, '5161', 'header'],
    [18, 162, '5162', 'header'],
  ] as const) {
    await q(
      `insert into legal_v2.text_units (unit_id, capture_ref_id, custody_lane, page_id, route,
         requested_url, body_sha256, captured_at, parse_lane, parse_source_id, parse_build_id,
         parse_result_digest, parse_run_id, certificate_id, content_parser_version,
         load_run_id, text_sha256, content_digest, render_state, sealed)
       overriding system value values ($1, $1, 'l', $2, 'afis', 'u', 'b', now(), 'afis',
         $2, 'build', 'r', 1, 1, 'v9', 1, 't', 'cd', 'text_only', true)`,
      [unit, page]
    );
    await q(`insert into legal_v2.unit_render values ($1, 0, 'Text', 0, 4, 'public')`, [unit]);
    await q(
      `insert into legal_v2.form_sources (binding_id, subject_kind, act_id, form_id, page_id,
         route, capture_ref_id, requested_url, body_sha256, is_latest, status, method, component_slot)
       values ($1, 'capture', 16, $2, $3, 'afis', $1, $4, 'b', true, 'bound', 'rule', $5)`,
      [unit, form, page, portalUrl(page), slot]
    );
    await q(
      `insert into legal_v2.form_components (form_id, ordinal, slot, unit_id) values ($1, 0, $2, $3)`,
      [form, slot, unit]
    );
    if (slot === 'header') {
      await q(
        `insert into legal_v2.unit_links (unit_id, ordinal, char_start, char_end, href,
           target_page_id, target_route, privacy_class)
         values ($1, 0, 0, 4, $2, '209845', 'afis', 'public')`,
        [unit, portalUrl('209845')]
      );
      await q(
        `insert into legal_v2.form_components (form_id, ordinal, slot, linked_page_id,
           link_unit_id, link_ordinal) values ($1, 1, 'missing_body', '209845', $2, 0)`,
        [form, unit]
      );
    }
    await q(`insert into legal_v2.form_current values ($1, 'cd', 1, 'public')`, [form]);
  }
  // The shared body page: one capture serving two dates, conflicting, bound to no form.
  await q(
    `insert into legal_v2.form_sources (binding_id, subject_kind, act_id, form_id, page_id,
             route, capture_ref_id, requested_url, body_sha256, is_latest, status, method,
             component_slot, reason_code)
           values (209845, 'capture', 16, null, '209845', 'afis', 209845, $1, 'b', true,
             'conflicting', 'rule', 'body', 'two_dates')`,
    [portalUrl('209845')]
  );
};

/** Two independently compiled pages, each with local mark, link and image ordinal zero. */
const seedPair = async (
  q: (t: string, p?: unknown[]) => Promise<pg.QueryResult>
): Promise<void> => {
  await q(
    `update legal_v2.forms set portal_label_raw = 'Consolidarea din 06.05.2025' where form_id = 106`
  );
  for (const [unit, slot, page] of [
    [6, 'header', '5106'],
    [7, 'body', '5108'],
  ] as const) {
    const header = slot === 'header';
    const text = header ? HEADER : BODY;
    await q(
      `insert into legal_v2.text_units (unit_id, capture_ref_id, custody_lane, page_id, route,
         requested_url, body_sha256, captured_at, parse_lane, parse_source_id, parse_build_id,
         parse_result_digest, parse_run_id, certificate_id, content_parser_version, compiler_version,
         load_run_id, text_sha256, content_digest, render_state, sealed)
       overriding system value values ($1, $1, 'l', $2, 'afis', 'u', 'b', now(), 'afis',
         $2, 'build', 'r', 1, 1, 'v9', 'unit-v1', 1, $3, $3, 'structured', true)`,
      [unit, page, sha(text)]
    );
    // A binding-id sort would pick the body first.
    await q(
      `insert into legal_v2.form_sources (binding_id, subject_kind, act_id, form_id, page_id,
         route, capture_ref_id, requested_url, body_sha256, is_latest, status, method, component_slot)
       values ($1, 'capture', 7, 106, $2, 'afis', $3, $4, 'b', true, 'bound', 'rule', $5)`,
      [header ? 31 : 30, page, unit, portalUrl(page), slot]
    );
    await q(`insert into legal_v2.page_acts values ($1, 7, 'ledger_member', 'public')`, [page]);
    await q(
      `insert into legal_v2.form_components (form_id, ordinal, slot, unit_id)
             values (106, $1, $2, $3)`,
      [header ? 0 : 1, slot, unit]
    );
    const start = header ? 0 : 5;
    const end = text.length;
    const article = {
      id: '1',
      kind: 'articol',
      type: 'ART',
      span: [start, end],
      source_element_id: 'id_art1',
      content: [{ text: text.slice(start), span: [start, end], ...(header ? {} : { sep: ' ' }) }],
      children: [
        {
          id: '1.1',
          kind: 'imagine',
          type: 'IMG',
          span: [end, end],
          content: [],
          asset: { asset_ordinal: 0, alt: header ? 'hidden header image' : 'body image' },
        },
      ],
    };
    const marks = [
      { ordinal: 0, kind: 'reference', span: header ? [0, 5] : [5, 8], link_ordinal: 0 },
    ];
    const head = {
      format: 'tldf-unit',
      format_version: '1',
      offset_unit: 'utf16_code_unit',
      shape: header ? 'paragraph_stream' : 'standard_articles',
      contains_non_bmp: header,
    };
    const first = header
      ? { ...head, blocks: [article], marks }
      : {
          ...head,
          blocks: [
            {
              id: '0',
              kind: 'paragraf',
              type: 'PAR',
              span: [0, 4],
              content: [{ text: 'Corp', span: [0, 4] }],
            },
          ],
          marks: [],
        };
    await q(`insert into legal_v2.unit_render values ($1, 0, $2, 0, $3, 'public')`, [
      unit,
      JSON.stringify(first),
      header ? end : 4,
    ]);
    if (!header)
      await q(`insert into legal_v2.unit_render values ($1, 1, $2, 4, $3, 'public')`, [
        unit,
        JSON.stringify({ blocks: [article], marks }),
        end,
      ]);
    await q(
      `insert into legal_v2.unit_provisions (unit_id, provision_seq, kind, citation_path,
        address_state, label_raw, source_element_id, char_start, char_end, address, content_key)
      values ($1, $2, 'articol', 'art:1', 'unique', $3, 'id_art1', $4, $5, 'art:1', $6)`,
      [
        unit,
        header ? 0 : 1,
        header ? 'Antet' : 'Articolul 1',
        start,
        end,
        header ? 'k1:header' : 'k1:article',
      ]
    );
    await q(
      `insert into legal_v2.unit_links (unit_id, ordinal, href, target_page_id, target_route, target_fragment, char_start, char_end)
      values ($1, 0, $2, $3, $4, $5, $6, $7)`,
      [
        unit,
        header ? portalUrl('5108') : '#id_art1',
        header ? '5108' : null,
        header ? 'afis' : null,
        header ? null : 'id_art1',
        header ? 0 : 5,
        header ? 5 : 8,
      ]
    );
    await q(`insert into legal_v2.unit_assets values ($1, 0, null, $2, 'image', $3)`, [
      unit,
      slot,
      header ? 'restricted' : 'public',
    ]);
  }
  await q(`insert into legal_v2.asset_custody values ('body', true, $1, 'public')`, [sha('image')]);
  await q(
    `insert into legal_v2.form_current values (106, legal_v2.composition_digest(106), 1, 'public')`
  );
};
