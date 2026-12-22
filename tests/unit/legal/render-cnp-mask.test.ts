/**
 * The legal render routes behind the REAL app-wide CNP mask (`registerCnpMask`, owner decision
 * 2026-11-30): the served body carries the same-length placeholder where the stored text holds a
 * valid CNP, every span and offset stays valid, no hash of the source text is served, and the
 * ETag/304 path (legacy source) names the mask's version.
 *
 * The CNP is synthetic and belongs to nobody: its birth date is 31 February 1990 (the mask's
 * date check allows day 31 in any month), with its checksum computed here.
 */
import { createHash } from 'node:crypto';

import fastifyLib, { type FastifyInstance } from 'fastify';
import { ok } from 'neverthrow';
import { afterEach, describe, expect, it } from 'vitest';

import { registerCnpMask } from '@/app/cnp-mask.js';
import { CNP_MASK_VERSION, CNP_PLACEHOLDER, isValidCnp } from '@/common/privacy/cnp.js';
import { legalGenerationToken } from '@/modules/legal/core/generation-token.js';
import { LEGAL_FOLD_MASK_VERSION } from '@/modules/legal/core/mask-runs.js';
import { legalRenderEtag, makeLegalRoutes } from '@/modules/legal/shell/rest/routes.js';

import { OTHER } from '../../fixtures/legal/digits.js';

import type { LegalRenderRepo, LegalRenderSource } from '@/modules/legal/core/ports.js';
import type { LegalRenderInfo, LegalRenderPayload } from '@/modules/legal/core/types.js';

const WEIGHTS = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];
/** A synthetic valid CNP: the 12 given digits plus their checksum. */
const withChecksum = (twelve: string): string => {
  const sum = WEIGHTS.reduce((acc, w, i) => acc + Number(twelve.charAt(i)) * w, 0) % 11;
  return `${twelve}${String(sum === 10 ? 1 : sum)}`;
};
const CNP = withChecksum('190023140012');

const BEFORE = 'Numitul Popescu Ion, CNP ';
const AFTER = ', domiciliat în București.';
const TEXT = `${BEFORE}${CNP}${AFTER}`;
const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const TEXT_SHA = sha(TEXT);
const BODY_SHA = sha(`body:${TEXT}`);

const info: LegalRenderInfo = {
  documentId: '424242',
  renderStatus: 'served',
  privacyClass: 'public',
  runId: '77',
  textSha256: TEXT_SHA,
  compilerVersion: 'tldf-compiler-v4',
  compiledAt: '2026-11-30T00:00:00.000Z',
  chunkCount: 1,
};

const envelope = {
  format: 'tldf',
  format_version: '1.1',
  compiler_version: info.compilerVersion,
  document_id: info.documentId,
  generation: {
    run_id: 77,
    body_sha256: BODY_SHA,
    structure_parser_version: 'portal-tree-v4',
    content_parser_version: 'portal-text-v7',
  },
  text_sha256: TEXT_SHA,
  offset_unit: 'utf16_code_unit',
  contains_non_bmp: false,
  privacy_class: 'public',
  source_url: 'https://legislatie.just.ro/Public/DetaliiDocumentAfis/424242',
  shape: 'paragraph_stream',
  marks: [],
  blocks: [
    {
      id: 'p:0',
      kind: 'paragraf',
      type: 'TEXT',
      span: [0, TEXT.length],
      content: [{ text: TEXT, span: [0, TEXT.length] }],
    },
  ],
};

const source: LegalRenderSource = {
  read: (documentId, chunkIndex) =>
    Promise.resolve(
      ok({
        kind: 'envelope',
        chunkIndex,
        info: { ...info, documentId },
        tldf: envelope,
        cacheable: true,
      } satisfies LegalRenderPayload)
    ),
};
const unusedRepo = {} as LegalRenderRepo;

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const build = async (from: LegalRenderSource = source): Promise<FastifyInstance> => {
  const instance = fastifyLib({ logger: false });
  registerCnpMask(instance);
  await instance.register(makeLegalRoutes({ render: unusedRepo, source: from }), {
    prefix: '/api/v1/legal',
  });
  await instance.ready();
  app = instance;
  return instance;
};

describe('legal render behind the CNP mask', () => {
  it('the fixture CNP is valid, so the mask must act on it', () => {
    expect(isValidCnp(CNP)).toBe(true);
    expect(CNP_PLACEHOLDER).toHaveLength(CNP.length);
  });

  it('serves the placeholder at the same offsets and no source hash', async () => {
    const instance = await build();
    const res = await instance.inject({ url: '/api/v1/legal/documents/424242/render' });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(CNP);
    expect(res.body).not.toContain(TEXT_SHA.slice(0, 16));
    expect(res.body).not.toContain(BODY_SHA.slice(0, 16));

    const body = res.json<{
      data: { tldf: typeof envelope };
      meta: Record<string, unknown>;
    }>();
    const run = body.data.tldf.blocks[0]?.content[0];
    expect(run?.text).toBe(`${BEFORE}${CNP_PLACEHOLDER}${AFTER}`);
    expect(run?.text).toHaveLength(TEXT.length);
    expect(run?.span).toEqual([0, TEXT.length]);
    expect(body.data.tldf.blocks[0]?.span).toEqual([0, TEXT.length]);

    const token = legalGenerationToken(info);
    expect(token).toBe('gen1:424242:77:tldf-compiler-v4');
    expect(body.data.tldf.text_sha256).toBe(token);
    expect(body.data.tldf.generation.body_sha256).toBe(token);
    expect(body.meta).toMatchObject({
      generationToken: token,
      textSha256: token,
      bodyMask: `cnp/${CNP_MASK_VERSION}+tldf-fold/${LEGAL_FOLD_MASK_VERSION}`,
    });
  });

  it('masks the form labels in meta, and digits of any check digit in the body', async () => {
    const text = `nr. ${OTHER} din`;
    const instance = await build({
      read: (documentId, chunkIndex) =>
        Promise.resolve(
          ok({
            kind: 'envelope',
            chunkIndex,
            info: { ...info, documentId },
            tldf: {
              ...envelope,
              blocks: [{ ...envelope.blocks[0], content: [{ text, span: [0, text.length] }] }],
            },
            cacheable: true,
            extraMeta: { servedForm: { portalLabelRaw: text } },
          } satisfies LegalRenderPayload)
        ),
    });
    const res = await instance.inject({ url: '/api/v1/legal/documents/424242/render' });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(OTHER);
    expect(res.json()).toMatchObject({
      data: { tldf: { blocks: [{ content: [{ text: `nr. ${CNP_PLACEHOLDER} din` }] }] } },
      meta: { servedForm: { portalLabelRaw: `nr. ${CNP_PLACEHOLDER} din` } },
    });
  });

  it('names the mask version in the ETag and answers 304 only to that tag', async () => {
    const instance = await build();
    const first = await instance.inject({ url: '/api/v1/legal/documents/424242/render' });
    const tag = legalRenderEtag(info);
    expect(first.headers.etag).toBe(tag);
    expect(tag).toBe(
      `W/"gen1:424242:77:tldf-compiler-v4-m${CNP_MASK_VERSION}.${LEGAL_FOLD_MASK_VERSION}"`
    );

    const same = await instance.inject({
      url: '/api/v1/legal/documents/424242/render',
      headers: { 'if-none-match': tag },
    });
    expect(same.statusCode).toBe(304);
    expect(same.body).toBe('');

    // The pre-mask tag (run, text sha prefix, compiler) is another representation.
    const premask = await instance.inject({
      url: '/api/v1/legal/documents/424242/render',
      headers: { 'if-none-match': `W/"77-${TEXT_SHA.slice(0, 16)}-tldf-compiler-v4"` },
    });
    expect(premask.statusCode).toBe(200);
    expect(premask.body).not.toContain(CNP);
  });

  it('masks the chunk route the same way', async () => {
    const instance = await build();
    const res = await instance.inject({ url: '/api/v1/legal/documents/424242/render/chunks/1' });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(CNP);
    expect(res.body).toContain(CNP_PLACEHOLDER);
  });

  it('masks a CNP split across two runs, which the body hook alone would miss', async () => {
    const left = `${BEFORE}${CNP.slice(0, 6)}`;
    const right = `${CNP.slice(6)}${AFTER}`;
    const split = {
      ...envelope,
      blocks: [
        {
          ...envelope.blocks[0],
          content: [
            { text: left, span: [0, left.length] },
            { text: right, span: [left.length, TEXT.length], role: 'bdy' },
          ],
        },
      ],
    };
    const splitSource: LegalRenderSource = {
      read: (documentId, chunkIndex) =>
        Promise.resolve(
          ok({
            kind: 'envelope',
            chunkIndex,
            info: { ...info, documentId },
            tldf: split,
            cacheable: true,
          } satisfies LegalRenderPayload)
        ),
    };
    const instance = await build(splitSource);
    const res = await instance.inject({ url: '/api/v1/legal/documents/424242/render' });
    expect(res.statusCode).toBe(200);
    const runs = res.json<{ data: { tldf: typeof split } }>().data.tldf.blocks[0]?.content;
    expect(runs?.map((r) => r.text).join('')).toBe(`${BEFORE}${CNP_PLACEHOLDER}${AFTER}`);
    expect(runs?.map((r) => r.text.length)).toEqual([left.length, right.length]);
    expect(res.body).not.toContain(CNP.slice(0, 6));
    expect(res.body).not.toContain(CNP.slice(6));
  });
});
