import { createHash } from 'node:crypto';

import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makeHiddenNames } from '@/common/privacy/hidden-names.js';
import { articleText, readArticle } from '@/modules/legal/core/v2/article.js';
import { locateArticleNumber } from '@/modules/legal/core/v2/outline.js';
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

// Number, outline entry and independently displayed text must all agree.
function divided(sibling = '(1) Se publică harta.', target = '(2) Se comunică decizia în 8 zile.') {
  const title = 'Articolul 4';
  const base = fixture([title, sibling, target].join('\n'));
  const start = base.entry.charStart!;
  const para = (text: string, key: string, at: number): TldfBlock => ({
    id: 'a4p' + key,
    type: 'ALN',
    kind: 'alineat',
    number: { key, system: 'arabic' },
    span: [at, at + text.length],
    content: [{ text, role: 'bdy', span: [at, at + text.length], sep: '\n' }],
  });
  const first = para(sibling, '1', start + title.length + 1);
  const second = para(target, '2', first.span[1] + 1);
  const article: TldfBlock = {
    ...base.node,
    label: title,
    number: { key: '4', system: 'arabic' },
    content: [{ text: title, span: [start, start + title.length], role: 'ttl', sep: '\n' }],
    children: [first, second],
  };
  const body: TldfEnvelope = {
    ...base.body,
    accounting: { emitted_chars: second.span[1] - 3, separator_chars: 3, excluded_by_reason: {} },
    blocks: [base.heading, article],
  };
  const child: LegalOutlineEntry = {
    ...base.entry,
    path: second.id,
    nodeKind: 'alineat',
    numberKey: '2',
    depth: null,
    label: null,
    orderIndex: 2,
    charStart: second.span[0],
    charEnd: second.span[1],
  };
  const read = (block = article, e = child) =>
    articleText(base.entry, { ...body, blocks: [base.heading, block] }, open, e);
  return { ...base, body, first, second, article, child, target, read };
}

describe('verified paragraph and numbered article locations', () => {
  it('keeps the quote separate from a complete, independently readable article', () => {
    const ref = divided('(1) Termenul de la alin. (2) nu se aplică anexelor.');
    const words = readArticle(ref.entry, ref.body, open, ref.child);
    expect(words).toEqual({
      text: ref.target,
      articleContext: articleText(ref.entry, ref.body, open),
    });
    expect(readArticle(ref.entry, ref.body, { ...open, open: false }, ref.child)).toBeNull();
    expect(readArticle(ref.entry, ref.body, open)).not.toHaveProperty('articleContext');
    const first = '(1) A se vedea art. 8 alin. (2) și alin. (2) din prezentul articol.';
    const both = divided(first);
    expect(readArticle(both.entry, both.body, open, both.child)?.articleContext).toContain(first);
    for (const item of [
      divided('(1) Pentru art. 8 alin. (2) se plătește o taxă.'),
      divided('(1) Pentru art. 8, alin. (2) se plătește o taxă.'),
      divided('(1) Potrivit art. II alin. (2), se aplică o taxă.'),
      divided('(1) O referință inexistentă: subalin. (2).'),
      divided('(1) Potrivit articolului 8^1 alin. (2), se aplică o taxă.'),
      divided('(1) Sunt vizate și alin. (20) și alin. (12).'),
      divided('(1) Trimitere la alin. (2). ' + 'x'.repeat(2050)),
      divided(undefined, '(2) Pentru art. 9 alin. (2) se plătește separat.'),
    ]) {
      expect(readArticle(item.entry, item.body, open, item.child)).toEqual({ text: item.target });
    }
  });

  it.each(['Alin. (2)', 'alin.\u00a0(2)', 'alin.(2)'])(
    'recognizes a printed paragraph reference with variable spacing or case: %s',
    (reference) => {
      const ref = divided(`(1) ${reference} nu se aplică anexelor.`);
      expect(readArticle(ref.entry, ref.body, open, ref.child)?.articleContext).toBe(
        articleText(ref.entry, ref.body, open)
      );
    }
  );

  it('counts both copies of the requested text towards the reading limit', () => {
    const prefix = '(1) A se vedea alin. (2). ';
    const ref = divided(prefix + 'x');
    const length = articleText(ref.entry, ref.body, open)!.length + ref.target.length;
    for (const extra of [0, 1]) {
      const item = divided(prefix + 'x'.repeat(2001 - length + extra));
      const whole = articleText(item.entry, item.body, open)!;
      expect(whole.length + item.target.length).toBe(2000 + extra);
      expect(readArticle(item.entry, item.body, open, item.child)).toEqual({
        text: item.target,
        ...(extra === 0 && { articleContext: whole }),
      });
    }
  });

  it('reads one bounded paragraph from a longer article without increasing the whole article allowance', () => {
    const long = divided('(1) ' + 'a'.repeat(5400));
    expect(articleText(long.entry, long.body, open)).toBeNull();
    expect(long.read()).toBe(long.target);
    expect(divided('(1) ' + 'a'.repeat(8000)).read()).toBeNull();
    expect(divided(undefined, '(2) ' + 'a'.repeat(1996)).read()).toHaveLength(2000);
    expect(divided(undefined, '(2) ' + 'a'.repeat(1997)).read()).toBeNull();
    expect(divided(undefined, '(3) Alt text.').read()).toBeNull();
    expect(divided(undefined, '(2) ').read()).toBeNull();
  });
  it.each([
    ['(1) Următorul text se înlocuiește cu „(1) X.', '(2) Y.”'],
    ['(1) Se publică harta.', '(2) Cererea cuprinde:'],
    ['Un fragment fără număr.', '(2) Continuare.'],
    ['(1) Text incomplet: «primul.', '(2) Al doilea.'],
  ])(
    'does not present a fragment or cross-paragraph quote from %s as a standalone rule',
    (other, target) => {
      const t = divided(other, target);
      expect(articleText(t.entry, t.body, open)).toContain(target);
      expect(t.read()).toBeNull();
    }
  );
  it('keeps a balanced quotation within one complete paragraph', () => {
    const same = divided(undefined, '(2) Termenul „zi” se referă la o zi lucrătoare.');
    expect(same.read()).toBe(same.target);
  });
  it('rejects ambiguous numbering, positional or unsafe context, wrong form, span drift and duplicated IDs', () => {
    const { article, child, first, second, read, target } = divided();
    expect(read()).toBe(target);
    for (const patch of [
      { documentId: 'f9999' },
      { charStart: child.charStart! + 1 },
      { numberKey: '3' },
      { path: first.id },
      { numberStatus: 'ambiguous' },
      { path: 'prov:0:1' },
      { nodeKind: 'litera' },
    ])
      expect(read(article, { ...child, ...patch })).toBeNull();
    for (const sibling of [
      { ...first, number: { key: '2', system: 'arabic' } },
      { ...first, id: second.id },
      { ...first, annotation_role: 'amendment_note' as const },
      { ...first, placement: 'positional' as const },
      { ...first, struck: 'full' as const },
      { ...first, number: null },
      { ...first, kind: 'nota' as const },
    ])
      expect(read({ ...article, children: [sibling, second] })).toBeNull();
    expect(
      read({ ...article, content: article.content.map((r) => ({ ...r, role: 'bdy' })) })
    ).toBeNull();
    expect(
      read({ ...article, children: [first, { ...second, number: { key: '2', system: 'roman' } }] })
    ).toBeNull();
    expect(
      read({
        ...article,
        children: [first, { ...second, children: [{ ...second, id: 'nested', content: [] }] }],
      })
    ).toBeNull();
    expect(divided('(1) CNP 1900101223344.').read()).toBeNull();
  });
  it('never promotes an uncertain label or uses the first of several equal numbers', () => {
    const { entry, child } = divided();
    const all = [
      entry,
      { ...entry, path: 'annex', numberKey: '4^1' },
      child,
      { ...entry, path: 'unparsed', numberStatus: 'ambiguous', numberKey: null },
    ];
    expect(locateArticleNumber(all, '4')).toMatchObject({
      locatorStatus: 'one_candidate',
      matchCount: 1,
      unparsedArticles: 1,
      candidates: [{ path, addressable: true }],
    });
    expect(locateArticleNumber(all, '2').locatorStatus).toBe('no_match');
    expect(locateArticleNumber([entry, entry], '4').candidates.every((c) => !c.addressable)).toBe(
      true
    );
    const repeated = locateArticleNumber(
      Array.from({ length: 6 }, (_, i) => ({ ...entry, path: 'p' + String(i) })),
      '4'
    );
    expect(repeated).toMatchObject({ locatorStatus: 'ambiguous', truncated: true, matchCount: 6 });
    expect(repeated.candidates).toHaveLength(5);
    expect(
      locateArticleNumber([{ ...entry, path: 'prov:0:4' }], '4').candidates[0]?.addressable
    ).toBe(false);
  });

  it('keeps strict path and paragraph selection, protected under both MCP adapters', async () => {
    const { entry, child, target } = divided();
    let reads = 0;
    const tool = makeLegalMcpTools({
      v2: true,
      clientBaseUrl: 'https://fixture.invalid',
      articleLocations: async (_doc: string, n: string) => {
        reads++;
        return ok({ actId: '7', ...locateArticleNumber([entry], n) });
      },
      article: async (_doc: string, _path: string, number?: string) => {
        reads++;
        return ok({
          entry,
          actId: '7',
          text: target,
          ...(number === '2' && {
            paragraph: child,
            articleContext: `Articolul 4\n(1) Registrele demonstrative sunt exceptate de la alin. (2). CNP 1234567/2003.\n${target}`,
          }),
          generationToken: 'gen1:f9711:3:unit-v1',
          edition: {
            documentId,
            versionKind: 'consolidare',
            versionDate: null,
            portalLabelDate: null,
            caveat: 'unofficial_consolidation',
            sourceUrl: null,
            portalLabelRaw: null,
          },
        });
      },
    } as unknown as LegalMcpDeps).find((t) => t.name === 'get_legal_node')!;
    const select = { documentId, path, paragraphNumber: 2, includeText: true };
    const locate = { documentId, articleNumber: '4' };
    const combined = { ...locate, paragraphNumber: '2', includeText: true };
    const position = { ...locate, paragraphNumber: 2 };
    const masked = withTextMasked(tool, ACT_TEXTS);
    const protection = {
      hiddenNames: () =>
        makeHiddenNames([
          { name: 'comunică decizia', context: null, requestNo: '1' },
          { name: 'Registrele demonstrative', context: null, requestNo: '2' },
        ]),
    };
    const internal = withCnpMaskedOutput(masked, protection);
    const denied = withCnpMaskedOutput(masked, { gate: () => ({ kind: 'deny' }) });
    for (const args of [locate, select, combined, position]) {
      const refusal = await denied.handler(args);
      expect(refusal.ok).toBe(false);
      expect(refusal).not.toHaveProperty('meta.article');
      expect(JSON.stringify(refusal)).not.toContain('Registrele demonstrative');
    }
    for (const args of [
      { documentId },
      { ...locate, path },
      { ...combined, path },
      { documentId, paragraphNumber: 2 },
      { ...locate, paragraphNumber: -1 },
      { ...select, paragraphNumber: '(2)' },
      { ...select, paragraphNumber: '02' },
      { ...select, paragraphNumber: 0 },
      { ...select, paragraphNumber: null },
      { ...locate, asOf: 2025 },
    ])
      expect(await internal.handler(args)).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect((await internal.handler({ ...locate, documentId: '9711' })).meta).toMatchObject({
      locatorStatus: 'exact_form_required',
    });
    expect(reads).toBe(0);
    const maskedOnly = await masked.handler(select);
    expect(maskedOnly.meta).toMatchObject({
      article: { text: expect.stringContaining('CNP [CNP**]/2003') },
    });
    expect(maskedOnly.items?.[0]).toMatchObject({ text: target });
    expect(JSON.stringify(maskedOnly)).not.toContain('1234567');
    for (const args of [position, select]) {
      const badForm = await internal.handler({ ...args, documentId: '9711' });
      expect(badForm.meta).toMatchObject({ paragraphStatus: 'not_resolved' });
      expect(badForm.summary).toContain('paragraph could not be resolved');
    }
    const missing = await internal.handler({ documentId, articleNumber: '7' });
    expect(missing.meta).toMatchObject({ locatorStatus: 'no_match' });
    expect(missing.summary).toContain('Absence is unconfirmed');
    const rpc = createMcpHttpDispatcher(() => createKernelMcpServer([masked], {}, [], protection));
    try {
      for (const args of [locate, select, combined, position, { ...select, includeText: false }]) {
        const reply = await rpc.dispatch({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: tool.name, arguments: args },
        });
        const out = await internal.handler(args);
        expect(out.ok).toBe(true);
        expect(reply?.result).toMatchObject({ structuredContent: out });
        expect(JSON.stringify(reply?.result)).not.toContain('comunică decizia');
        expect(JSON.stringify(reply?.result)).not.toContain('Registrele demonstrative');
        expect(JSON.stringify(reply?.result)).not.toContain('1234567');
        expect(JSON.stringify(out)).not.toContain('Registrele demonstrative');
        if (!('paragraphNumber' in args)) {
          expect(out.meta).toMatchObject({ locatorStatus: 'one_candidate' });
          expect(out.items?.[0]).toMatchObject({
            path,
            link: 'https://fixture.invalid/legislation/acts/7?doc=%22f9711%22&nod=%22art4%22',
          });
          expect(out.items?.[0]).not.toHaveProperty('text');
        } else if (!('includeText' in args) || !args.includeText) {
          expect(out.meta).toMatchObject({
            textStatus: 'not_requested',
            locatorStatus: 'paragraph',
          });
          expect(out.summary).toContain('parser');
          expect(out.summary).toContain('quoted amendment');
          expect(out.link).toContain('&nod=%22a4p2%22');
          expect(out.items?.[0]).not.toHaveProperty('text');
          expect(JSON.stringify(out)).not.toContain('8 zile');
          expect(out.meta).not.toHaveProperty('article.text');
          expect(out.meta).not.toHaveProperty('article.link');
        } else {
          expect(out.meta).toMatchObject({
            article: {
              path,
              numberKey: '4',
              text: expect.stringContaining('sunt exceptate'),
              link: 'https://fixture.invalid/legislation/acts/7?doc=%22f9711%22&nod=%22art4%22',
            },
            textStatus: 'public_paragraph',
          });
          expect(out.link).toBe(
            'https://fixture.invalid/legislation/acts/7?doc=%22f9711%22&nod=%22a4p2%22'
          );
          expect(JSON.stringify(out)).toContain('8 zile');
          expect(out.summary).toContain('Unofficial consolidation');
        }
      }
      // A stale adapter returning its default article cannot satisfy an exact paragraph call.
      expect(await internal.handler({ ...select, paragraphNumber: '3' })).toMatchObject({
        items: [],
        meta: { textStatus: 'unavailable' },
      });
    } finally {
      await rpc.close();
    }
  });
});

it('only auto-reads an unambiguous numbered article with a unique public anchor', async () => {
  const { entry, child } = divided();
  const combined = { documentId, articleNumber: 4, paragraphNumber: '2', includeText: true };
  const unparsed: LegalOutlineEntry = {
    ...entry,
    path: 'unknown',
    numberStatus: 'ambiguous',
    numberKey: null,
  };
  let rows: readonly LegalOutlineEntry[] = [];
  let received: readonly unknown[] | undefined;
  const tool = makeLegalMcpTools({
    v2: true,
    clientBaseUrl: 'https://fixture.invalid',
    articleLocations: async (_doc: string, n: string) =>
      ok({ actId: '7', ...locateArticleNumber(rows, n) }),
    article: async (...args: readonly unknown[]) => {
      received = args;
      return ok(null);
    },
  } as unknown as LegalMcpDeps).find((t) => t.name === 'get_legal_node')!;
  for (const ambiguous of [
    [],
    [entry, unparsed],
    [entry, { ...child, path: entry.path }],
    [{ ...entry, path: 'prov:0:1' }],
    [entry, { ...entry, path: 'annex' }],
    [entry, { ...entry, path: 'annex', nodeKind: 'ART' }],
    [entry, { ...unparsed, nodeKind: 'ART' }],
    Array.from({ length: 6 }, (_, i) => ({ ...entry, path: 'r' + String(i) })),
  ]) {
    rows = ambiguous;
    const reply = await tool.handler(combined);
    expect(reply).toMatchObject({
      ok: true,
      meta: { textStatus: 'no_unique_article', paragraphStatus: 'not_resolved' },
    });
    const position = await tool.handler({ documentId, articleNumber: 4, paragraphNumber: 2 });
    expect(position.meta).toMatchObject({ paragraphStatus: 'not_resolved' });
    expect(position.meta).not.toHaveProperty('textStatus');
    expect(position.summary).toContain('paragraph could not be resolved');
    expect(position.items).toEqual(reply.items);
    expect(JSON.stringify(position)).not.toContain('a4p2');
    expect(reply.items).toHaveLength(Math.min(5, rows.filter((e) => e.numberKey === '4').length));
    expect(received).toBeUndefined();
    if (rows.length === 6)
      expect(reply.meta).toMatchObject({
        locatorStatus: 'ambiguous',
        matchCount: 6,
        truncated: true,
      });
  }
  rows = [entry];
  const unavailable = await tool.handler(combined);
  expect(received).toEqual([documentId, path, '2', { actId: '7', articleNumber: '4' }, 'text']);
  expect(unavailable).toMatchObject({
    ok: true,
    query: combined,
    items: [],
    meta: { textStatus: 'unavailable' },
  });
  expect(unavailable.link).toBeUndefined();
});
