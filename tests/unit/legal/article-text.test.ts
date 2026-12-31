import { createHash } from 'node:crypto';

import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makeHiddenNames } from '@/common/privacy/hidden-names.js';
import { articleText } from '@/modules/legal/core/v2/article.js';
import { makeLegalMcpTools, type LegalMcpDeps } from '@/modules/legal/shell/mcp/tools.js';
import {
  ACT_TEXTS,
  withTextMasked,
  withCnpMaskedOutput,
  createMcpHttpDispatcher,
} from '@/modules/shared/index.js';
import { createKernelMcpServer } from '@/modules/shared/shell/mcp/server.js';

import type { TldfBlock, TldfEnvelope } from '@/modules/legal/core/tldf/types.js';
import type { LegalOutlineEntry } from '@/modules/legal/core/types.js';

const open = { open: true, individual: false, sanctions: false, aid: false };
const sample = 'Articolul 4\nHarta se publică în 8 zile. Izvoarele sezoniere sunt exceptate.';
const documentId = 'f9711',
  path = 'art4';
function fixture(words = sample, title = 'Lege de probă', offset = words.indexOf('\n') + 1) {
  const text = title + '\n' + words;
  const start = title.length + 1;
  const heading: TldfBlock = {
    kind: 'titlu_act',
    id: 't',
    type: 'TAC',
    span: [0, title.length],
    content: [{ text: title, span: [0, title.length] }],
  };
  const node: TldfBlock = {
    kind: 'articol',
    id: path,
    type: 'ART',
    span: [start, text.length],
    content: [
      { text: words.slice(0, offset), span: [start, start + offset], sep: '\n' },
      { text: words.slice(offset), span: [start + offset, text.length] },
    ],
  };
  const body: TldfEnvelope = {
    format: 'tldf',
    format_version: '1.1',
    compiler_version: 'unit-v1',
    document_id: documentId,
    generation: {
      run_id: 3,
      body_sha256: 'a'.repeat(64),
      structure_parser_version: 'v1',
      content_parser_version: 'v1',
    },
    offset_unit: 'utf16_code_unit',
    contains_non_bmp: /[\u{10000}-\u{10ffff}]/u.test(text),
    shape: 'standard_articles',
    privacy_class: 'public',
    text_sha256: createHash('sha256').update(text).digest('hex'),
    source_url: 'https://fixture.invalid/law',
    marks: [],
    accounting: { emitted_chars: text.length - 1, separator_chars: 1, excluded_by_reason: {} },
    blocks: [heading, node],
  };
  const entry: LegalOutlineEntry = {
    documentId,
    path,
    nodeKind: 'articol',
    label: 'Articolul 4',
    numberKey: '4',
    numberStatus: 'parsed',
    numberSystem: null,
    depth: 7,
    orderIndex: 0,
    charStart: start,
    charEnd: text.length,
  };
  return { body, entry, heading, node };
}
describe('one complete public article', () => {
  it('preserves both sentences, Romanian text and non-BMP characters, without adjacent headings', () => {
    for (const text of [sample, sample + ' 🌿', sample + ' ' + 'a'.repeat(1999 - sample.length)]) {
      const { entry, body } = fixture(text, 'Lege de probă 🌿');
      expect(articleText(entry, body, open)).toBe(text);
    }
  });
  it('never repairs stale, ambiguous or defective ranges by guessing a nearby article', () => {
    const { entry, body, node, heading } = fixture();
    for (const bad of [
      { charStart: null },
      { charEnd: null },
      { charStart: -1 },
      { charEnd: entry.charEnd! - 1 },
      { charEnd: entry.charEnd! + 1 },
      { documentId: 'f9712' },
      { orderIndex: -1 },
      { path: 'prov:0:1' },
      { path: 't' },
      { nodeKind: 'tabel' },
    ]) {
      expect(articleText({ ...entry, ...bad }, body, open)).toBeNull();
    }
    for (const bad of [
      { ...body, blocks: [heading, node, node] },
      { ...body, text_sha256: 'd'.repeat(64) },
      { ...body, blocks: [heading, { ...node, label: 'Articolul 5' }] },
    ]) {
      expect(articleText(entry, bad, open)).toBeNull();
    }
  });
  it('rejects enclosing notes and facsimiles even when the child is a perfect textual match', () => {
    const { entry, body, heading, node } = fixture();
    const parent: TldfBlock = {
      id: 'parent',
      kind: 'capitol',
      type: 'CAP',
      span: node.span,
      content: [],
      children: [node],
    };
    const read = (over: Partial<TldfBlock>) =>
      articleText(entry, { ...body, blocks: [heading, { ...parent, ...over }] }, open);
    expect(read({})).toBe(sample);
    for (const kind of ['nota', 'tabel', 'imagine'] as const) expect(read({ kind })).toBeNull();
    expect(read({ origin: 'facsimil' })).toBeNull();
    expect(read({ asset: { width: 3 } })).toBeNull();
    expect(read({ content: [{ text: '', span: [0, 0], struck: 'partial' }] })).toBeNull();
    expect(
      articleText(
        entry,
        { ...body, marks: [{ ordinal: 0, kind: 'italic', span: node.span }] },
        open
      )
    ).toBe(sample);
  });
  it('never relies on a malformed ancestor span to reveal the child', () => {
    const { entry, body, heading, node } = fixture();
    for (const span of [
      [0, 0],
      [0, node.span[0]],
      [node.span[0] + 1, node.span[1]],
    ] as const) {
      const container: TldfBlock = {
        kind: 'nota',
        type: 'NOT',
        id: 'n',
        content: [],
        span,
        children: [node],
      };
      expect(articleText(entry, { ...body, blocks: [heading, container] }, open)).toBeNull();
      expect(
        articleText(entry, { ...body, blocks: [heading, { ...container, kind: 'capitol' }] }, open)
      ).toBeNull();
    }
  });
  it('rejects a point strike at the first included character', () => {
    const { entry, body, node } = fixture();
    const [a, b] = node.span;
    const at = (p: number) =>
      articleText(entry, { ...body, marks: [{ ordinal: 0, kind: 'struck', span: [p, p] }] }, open);
    expect(at(a)).toBeNull();
    expect(at(b)).toBe(sample);
  });
  it('rejects non UTF-16 coordinates even if the numeric values appear plausible', () => {
    const { entry, body } = fixture();
    expect(articleText(entry, { ...body, offset_unit: 'codepoint' as never }, open)).toBeNull();
  });

  it('does not quote a title when the provision itself has no label', () => {
    const { entry, body, heading, node } = fixture('Articolul 4');
    expect(
      articleText(
        { ...entry, label: null },
        { ...body, blocks: [heading, { ...node, label: 'Articolul 4' }] },
        open
      )
    ).toBeNull();
  });
  it('fails closed on an excluded section or unknown markup', () => {
    const { entry, body, node } = fixture();
    expect(
      articleText(
        entry,
        { ...body, accounting: { ...body.accounting, excluded_by_reason: { unread: 1 } } },
        open
      )
    ).toBeNull();
    expect(
      articleText(
        entry,
        { ...body, marks: [{ ordinal: 0, kind: 'other' as never, span: node.span }] },
        open
      )
    ).toBeNull();
  });

  it('does not present a strike, graphic dependency, editorial note or table as plain law', () => {
    const { entry, body, node, heading } = fixture();
    const readings: Partial<TldfBlock>[] = [
      { struck: 'partial' },
      { annotation_role: 'amendment_note' },
      { struck_repealed: true },
      { origin: 'facsimil' },
      { content: node.content.map((r) => ({ ...r, struck: 'full' })) },
      { children: [{ ...node, id: 'graphic', kind: 'imagine', content: [] }] },
      { children: [{ ...node, id: 'cell', kind: 'tabel', content: [] }] },
    ];
    for (const delta of readings)
      expect(
        articleText(entry, { ...body, blocks: [heading, { ...node, ...delta }] }, open)
      ).toBeNull();
    expect(
      articleText(
        entry,
        { ...body, marks: [{ ordinal: 0, kind: 'struck', span: node.span }] },
        open
      )
    ).toBeNull();
  });
  it('closes on private passages, incomplete visibility, an edge or a number across runs', () => {
    const { entry, body } = fixture();
    for (const state of [{ open: false }, { individual: true }, { sanctions: true }, { aid: true }])
      expect(articleText(entry, body, { ...open, ...state })).toBeNull();
    for (const words of [
      'Articolul 4',
      '9'.repeat(13),
      '9'.repeat(6) + ' la început',
      'final ' + '9'.repeat(6),
      'a'.repeat(2001),
    ]) {
      const v = fixture(words, 'Lege de probă', 5);
      expect(articleText(v.entry, v.body, open)).toBeNull();
    }
  });
  it('keeps the existing request-specific redaction and authorization boundary for either adapter', async () => {
    let reads = 0;
    const { entry } = fixture();
    const base = makeLegalMcpTools({
      v2: true,
      clientBaseUrl: 'https://fixture.invalid',
      article: async () => {
        reads++;
        return ok({
          entry,
          actId: '7',
          text: sample,
          generationToken: 'gen1:f9711:3:unit-v1',
          edition: {
            documentId,
            versionKind: 'original',
            versionDate: null,
            portalLabelDate: null,
            caveat: null,
            sourceUrl: null,
            portalLabelRaw: null,
          },
        });
      },
    } as unknown as LegalMcpDeps).find((t) => t.name === 'get_legal_node')!;
    const publicTool = withTextMasked(base, ACT_TEXTS);
    const privateWords = 'Izvoarele sezoniere';
    const protection = {
      hiddenNames: () => makeHiddenNames([{ name: privateWords, context: null, requestNo: '1' }]),
    };
    const args = { documentId, path, includeText: true };
    expect(
      (await withCnpMaskedOutput(publicTool, { gate: () => ({ kind: 'deny' }) }).handler(args)).ok
    ).toBe(false);
    expect((await publicTool.handler({ ...args, asOf: '2025' })).ok).toBe(false);
    expect((await publicTool.handler({ ...args, documentId: '9711' })).meta).toMatchObject({
      textStatus: 'exact_form_required',
    });
    expect(reads).toBe(0);
    const internal = await withCnpMaskedOutput(publicTool, protection).handler(args);
    const rpc = createMcpHttpDispatcher(() =>
      createKernelMcpServer([publicTool], {}, [], protection)
    );
    try {
      const reply = await rpc.dispatch({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: publicTool.name, arguments: args },
      });
      expect(reply?.result).toMatchObject({ structuredContent: internal });
      expect(JSON.stringify(reply?.result)).not.toContain(privateWords);
      expect(JSON.stringify(internal)).toContain('8 zile');
      expect(reads).toBe(2);
    } finally {
      await rpc.close();
    }
  });
});
