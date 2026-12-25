/**
 * Legal module — the CACHEABLE TLDF render routes.
 *
 *   GET /api/v1/legal/documents/:documentId/render
 *   GET /api/v1/legal/documents/:documentId/render/chunks/:chunkIndex
 *
 * WHY REST (parliament-transcript precedent): a rendered act is large,
 * immutable per generation, and fetched by non-GraphQL callers (the SSR
 * loader, a citation link, a crawler). Those want `ETag` / `If-None-Match` /
 * `Cache-Control`, which a POSTed GraphQL query cannot express. GraphQL
 * carries only the AVAILABILITY (`LegalDocument.render`); the body travels
 * here.
 *
 * ONE RESPONSE = ONE HONEST UNIT. The base route returns the complete logical
 * artifact for a single-chunk document, or the physical MANIFEST for a
 * chunked one — never a partial `blocks[]` that could pass for the whole
 * document, and no `?full=1` escape hatch. Chunk groups are fetched one at a
 * time by index; the manifest declares the extent up front.
 *
 * GENERATION-IDENTITY ETag — deliberately NOT a payload hash. The tag is
 * `W/"<generation token>-m<CNP_MASK_VERSION>.<LEGAL_FOLD_MASK_VERSION>.<list version>"` (`core/generation-token.ts`), read from
 * `document_generations`: the generation row and the payload rows are bound
 * structurally (composite FK + jsonb CHECKs) and replaced in one transaction,
 * so the identity IS a validator for the bytes — hashing multi-MB payloads
 * per request would buy nothing. Weak (`W/`) because the same generation may
 * serialize with byte-level differences across encodings/serializer versions
 * while remaining semantically identical. The tag is shared by the base and
 * every chunk of one generation; that is sound because an ETag is scoped to
 * its URL.
 *
 * CNP MASK (owner decision 2026-11-30, docs/project/decisions/20261130-mask-cnps-at-the-api-
 * and-serve-sole-traders-masked.md in the scrapper repo). This handler applies the digit mask of
 * legislation texts to the body (`core/mask-runs.ts`), and the app-wide response hook replaces
 * every valid CNP left AFTER it, both with a same-length placeholder, so spans and char offsets
 * stay valid. The served bytes are therefore the generation's bytes passed through
 * one mask rule: the ETag names the rule's version, so a rule change (or the first masked
 * deploy) never answers 304 to a client holding a body served under another rule.
 * No hash of the source text leaves this route: a public hash of the unmasked text would
 * confirm a guessed CNP. `meta.generationToken`, the tldf head's `text_sha256` and
 * `generation.body_sha256`, and the ETag carry the opaque generation token instead;
 * `meta.textSha256` is its deprecated alias (the client's schema still requires the key).
 * `meta.bodyMask` says which mask the body went through.
 *
 * TYPED ERRORS. Module-local render errors map here (the kernel HTTP_STATUS
 * has no 403/409 variants): RENDER_RESTRICTED → 403, RENDER_UNAVAILABLE /
 * RENDER_INCONSISTENT → 409, render_not_found → 404; kernel `ApiError`s keep
 * their shared mapping. 4xx responses are cacheable trouble too — they carry
 * `Cache-Control: no-store` so a transient inconsistency is never pinned in a
 * shared cache.
 */

import { maskActTextDeep } from '@/common/privacy/act-text.js';
import { CNP_MASK_VERSION } from '@/common/privacy/cnp.js';
import { httpStatusFor, type ApiError } from '@/modules/shared/index.js';

import {
  RenderChunkParamsSchema,
  RenderErrorSchema,
  RenderParamsSchema,
  RenderQuerySchema,
  RenderResponseSchema,
  type RenderChunkParams,
  type RenderParams,
  type RenderQuery,
} from './schemas.js';
import { legalGenerationToken, withPublicGenerationToken } from '../../core/generation-token.js';
import { LEGAL_FOLD_MASK_VERSION, maskCnpAcrossRuns } from '../../core/mask-runs.js';
import { getDocumentRenderChunk } from '../../core/usecases.js';

import type { LegalRenderRepo, LegalRenderSource } from '../../core/ports.js';
import type { LegalRenderError, LegalRenderInfo, LegalRenderPayload } from '../../core/types.js';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

export interface MakeLegalRoutesDeps {
  readonly render: LegalRenderRepo;
  /**
   * legal_v2 (LEGAL_SOURCE=v2): the body is read in one statement by this
   * source instead of the generation/row pair of the legacy tables. Same
   * route, same envelope; the ETag is the source's own validator.
   */
  readonly source?: LegalRenderSource;
  /**
   * Browser TTL for a served artifact. A generation is immutable — recompiles
   * mint a NEW generation identity, which changes the ETag — so the browser
   * TTL is a modest staleness window. The shared-cache TTL (`s-maxage`) is
   * deliberately SHORT: the URL carries no generation component, and a
   * document can flip public → restricted; a shared cache in front (there is
   * one) must not keep serving the text past a few minutes (review M/M04).
   */
  readonly renderCacheTtlSeconds?: number;
}

const DEFAULT_RENDER_TTL_SECONDS = 600;
/** Shared-cache window; bounds how long a restricted flip can still be served. */
export const LEGAL_RENDER_SHARED_CACHE_TTL_SECONDS = 300;
const SHARED_CACHE_STALE_WHILE_REVALIDATE_SECONDS = 60;

/** The mask the served body went through (`meta.bodyMask`); the ETag carries the same version. */
export const LEGAL_RENDER_BODY_MASK = `cnp/${CNP_MASK_VERSION}+tldf-fold/${LEGAL_FOLD_MASK_VERSION}`;

/** Both mask versions, as the ETag names them. */
const MASK_TAG = `m${CNP_MASK_VERSION}.${LEGAL_FOLD_MASK_VERSION}`;

/**
 * `W/"<generation token>-m<CNP_MASK_VERSION>.<LEGAL_FOLD_MASK_VERSION>.<list version>"`: the generation identity
 * (derived from no text) plus the versions of the masks applied to the served body.
 */
export const legalRenderEtag = (info: LegalRenderInfo, version?: string): string =>
  `W/"${legalGenerationToken(info)}-${MASK_TAG}${version === undefined ? '' : '.' + version}"`;

/**
 * RFC 9110 `If-None-Match`: a comma-separated list of entity tags, or `*`.
 * Weak comparison for a GET — the `W/` prefix is stripped on both sides.
 */
export const ifNoneMatchSatisfied = (header: string | undefined, etag: string): boolean => {
  if (header === undefined || header.trim() === '') return false;
  if (header.trim() === '*') return true;
  const normalize = (tag: string): string => tag.trim().replace(/^W\//u, '');
  return header.split(',').some((candidate) => normalize(candidate) === normalize(etag));
};

const isRenderError = (e: LegalRenderError | ApiError): e is LegalRenderError => 'reason' in e;

const RENDER_ERROR_HTTP: Record<LegalRenderError['reason'], { status: number; code: string }> = {
  render_not_found: { status: 404, code: 'NOT_FOUND' },
  render_restricted: { status: 403, code: 'RENDER_RESTRICTED' },
  render_unavailable: { status: 409, code: 'RENDER_UNAVAILABLE' },
  render_inconsistent: { status: 409, code: 'RENDER_INCONSISTENT' },
};

const renderErrorMessage = (error: LegalRenderError): string => {
  switch (error.reason) {
    case 'render_not_found':
      return `no served render for document ${error.documentId}`;
    case 'render_restricted':
      return `document ${error.documentId} text is restricted; its metadata remains public`;
    case 'render_unavailable':
      return `document ${error.documentId} has no servable text (${error.renderStatus})`;
    case 'render_inconsistent':
      return `document ${error.documentId} render rows are inconsistent; refusing a partial reading`;
  }
};

export const makeLegalRoutes = (deps: MakeLegalRoutesDeps): FastifyPluginAsync => {
  const ttl = deps.renderCacheTtlSeconds ?? DEFAULT_RENDER_TTL_SECONDS;
  const cacheControl = `public, max-age=${String(ttl)}, s-maxage=${String(LEGAL_RENDER_SHARED_CACHE_TTL_SECONDS)}, stale-while-revalidate=${String(SHARED_CACHE_STALE_WHILE_REVALIDATE_SECONDS)}`;

  const setCacheHeaders = (reply: FastifyReply, etag: string): void => {
    void reply.header('etag', etag);
    void reply.header('cache-control', cacheControl);
    void reply.header('vary', 'accept-encoding');
  };

  const readChunk = (
    documentId: string,
    chunkIndex: number
  ): ReturnType<typeof getDocumentRenderChunk> =>
    deps.source !== undefined
      ? deps.source.read(documentId, chunkIndex)
      : getDocumentRenderChunk(deps.render, documentId, chunkIndex);

  return async (fastify) => {
    // Boundary rejections (bad chunk index, unknown query param) come from
    // Fastify's validator, whose default body does not match the module
    // envelope — without this handler a clean 400 would 500 on response
    // serialization. Encapsulated to this plugin scope.
    fastify.setErrorHandler((error, request, reply) => {
      const fault = error as { validation?: unknown; statusCode?: number; message?: string };
      const message = fault.message ?? 'request failed';
      if (fault.validation !== undefined) {
        return reply.status(400).send({
          ok: false as const,
          error: 'INVALID_INPUT',
          message,
          meta: { requestId: request.id },
        });
      }
      request.log.error({ err: error }, '[legal] render route failed');
      const status = typeof fault.statusCode === 'number' ? fault.statusCode : 500;
      return reply.status(status).send({
        ok: false as const,
        error: status >= 500 ? 'INTERNAL_SERVER_ERROR' : 'INVALID_INPUT',
        message,
        meta: { requestId: request.id },
      });
    });

    const respond = (
      request: FastifyRequest,
      reply: FastifyReply,
      outcome: Awaited<ReturnType<typeof getDocumentRenderChunk>>
    ): unknown => {
      if (outcome.isErr()) {
        const error = outcome.error;
        // Errors are trouble, not content: never let a shared cache pin one.
        void reply.header('cache-control', 'no-store');
        if (isRenderError(error)) {
          const { status, code } = RENDER_ERROR_HTTP[error.reason];
          return reply.status(status).send({
            ok: false as const,
            error: code,
            message: renderErrorMessage(error),
            ...(error.reason === 'render_unavailable' && { renderStatus: error.renderStatus }),
            ...(error.reason === 'render_inconsistent' && { detail: error.detail }),
            meta: { requestId: request.id },
          });
        }
        const status = httpStatusFor(error);
        if (status >= 500) request.log.error({ err: error }, '[legal] render read failed');
        return reply.status(status).send({
          ok: false as const,
          error: error.type,
          message: error.message,
          meta: { requestId: request.id },
        });
      }

      const payload: LegalRenderPayload = outcome.value;
      const generationToken = legalGenerationToken(payload.info);
      if (payload.cacheable === false) {
        // legal_v2: no validator covers what can change under one composition
        // (link targets, custody); never cached, never revalidated.
        void reply.header('cache-control', 'no-store');
      } else {
        const etag = legalRenderEtag(payload.info, request.hiddenNames?.version);
        setCacheHeaders(reply, etag);
        if (ifNoneMatchSatisfied(request.headers['if-none-match'], etag)) {
          return reply.status(304).send();
        }
      }
      return reply.status(200).send({
        ok: true as const,
        data: {
          documentId: payload.info.documentId,
          kind: payload.kind,
          chunkIndex: payload.chunkIndex,
          chunkCount: payload.info.chunkCount ?? 1,
          // Legislation text goes through its own digit mask here (core/mask-runs.ts); the
          // app-wide hook masks the rest of the body.
          tldf: withPublicGenerationToken(maskCnpAcrossRuns(payload.tldf), generationToken),
        },
        meta: {
          requestId: request.id,
          runId: payload.info.runId,
          generationToken,
          /** Deprecated alias of generationToken; never the text hash (see the docblock). */
          textSha256: generationToken,
          compilerVersion: payload.info.compilerVersion,
          compiledAt: payload.info.compiledAt,
          bodyMask: LEGAL_RENDER_BODY_MASK,
          ...(payload.renderSource !== undefined && { renderSource: payload.renderSource }),
          ...maskActTextDeep(payload.extraMeta),
        },
      });
    };

    const responseSchemas = {
      200: RenderResponseSchema,
      400: RenderErrorSchema,
      403: RenderErrorSchema,
      404: RenderErrorSchema,
      409: RenderErrorSchema,
      500: RenderErrorSchema,
    };

    fastify.get<{ Params: RenderParams; Querystring: RenderQuery }>(
      '/documents/:documentId/render',
      {
        // PUBLIC data route: the usecase serves only `render_status='served'`
        // AND `privacy_class='public'` expressions; restricted text answers
        // 403 in the usecase, never here.
        schema: {
          params: RenderParamsSchema,
          querystring: RenderQuerySchema,
          response: responseSchemas,
        },
      },
      async (request, reply) => {
        const outcome = await readChunk(request.params.documentId, 0);
        return respond(request, reply, outcome);
      }
    );

    fastify.get<{ Params: RenderChunkParams; Querystring: RenderQuery }>(
      '/documents/:documentId/render/chunks/:chunkIndex',
      {
        schema: {
          params: RenderChunkParamsSchema,
          querystring: RenderQuerySchema,
          response: responseSchemas,
        },
      },
      async (request, reply) => {
        const outcome = await readChunk(request.params.documentId, request.params.chunkIndex);
        return respond(request, reply, outcome);
      }
    );
  };
};
