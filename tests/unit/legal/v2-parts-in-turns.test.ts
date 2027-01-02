/**
 * A law stored in many parts: its list and its outline take one part in each turn of the event loop,
 * and the answers are the same.
 */

import { describe, expect, it } from 'vitest';

import { convertFormChunk, type V2RenderComponent } from '@/modules/legal/core/v2/tldf-unit.js';
import { makeLegalOutlineRepoV2 } from '@/modules/legal/shell/repo/v2/outline-v2.js';
import { makeLegalRenderSourceV2 } from '@/modules/legal/shell/repo/v2/render-v2.js';

import { makeCapturingDb } from '../../fixtures/capturing-db.js';
import { renderRows } from '../../fixtures/legal/stored-rows.js';

const PARTS = 6;

/** Six stored parts of one article and one bold mark each. */
const parts = Array.from({ length: PARTS }, (_, seq) => {
  const start = seq * 10;
  const text = `Art. ${String(seq + 1)} ab`;
  const span = [start, start + text.length];
  return {
    chunk_seq: seq,
    char_start: start,
    char_end: start + text.length,
    body: JSON.stringify({
      ...(seq === 0 && {
        format: 'tldf-unit',
        format_version: '1',
        offset_unit: 'utf16_code_unit',
        contains_non_bmp: false,
        shape: 'standard_articles',
      }),
      blocks: [
        { id: `art${String(seq)}`, kind: 'articol', type: 'ART', span, content: [{ text, span }] },
      ],
      marks: [{ ordinal: seq, kind: 'bold', span: [start, start + 4] }],
    }),
  };
});

const head = {
  form_id: '9',
  form_kind: 'original',
  caveat: null,
  portal_label_raw: null,
  portal_label_date: null,
  portal_order_date: '2020-01-01',
  receipt_id: '55',
  status: 'served',
  public_chunks: PARTS,
  published_at: '2026-11-19T10:00:00+00:00',
  text_sha256: 'e'.repeat(64),
  compiler_version: 'unit-compiler-v1',
  body_sha256: 'b'.repeat(64),
  parse_build_id: 'p',
  content_parser_version: 'v9',
  source_url: 'https://legislatie.just.ro/Public/DetaliiDocumentAfis/1',
};
const form = {
  route_status: 'bound',
  head,
  components: [
    {
      ordinal: 0,
      render_state: 'structured',
      fidelity_flags: [],
      chunks: parts,
      links: [],
      assets: [],
    },
  ],
};

const gateRow = {
  form_id: '9',
  act_id: '7',
  ordinal: 0,
  composition_digest: 'd1',
  unit_id: '70',
  restricted_provisions: null,
};
const outlineUnit = {
  ...gateRow,
  text_length: 59,
  provisions: parts.map((p, i) => ({
    provision_seq: i,
    kind: 'articol',
    citation_path: null,
    address: `art:${String(i + 1)}`,
    address_state: 'parsed',
    label_raw: `Articolul ${String(i + 1)}`,
    source_element_id: null,
    char_start: p.char_start,
    char_end: p.char_end,
  })),
};

/** Runs `read` and counts the turns of the event loop until it ends. */
const countingTurns = async <T>(read: () => Promise<T>): Promise<{ value: T; turns: number }> => {
  let turns = 0;
  let waiting = true;
  const wait = (): void => {
    if (!waiting) return;
    turns += 1;
    setImmediate(wait);
  };
  setImmediate(wait);
  const value = await read();
  waiting = false;
  return { value, turns };
};

describe('a law of many parts', () => {
  it('takes one part of the list in each turn, and answers the same', async () => {
    const source = makeLegalRenderSourceV2(
      makeCapturingDb([], { respond: () => renderRows(form) })
    );
    const { value, turns } = await countingTurns(() => source.read('f9', 0));
    expect(turns).toBeGreaterThanOrEqual(PARTS - 1);

    const list = value._unsafeUnwrap();
    expect(list.kind).toBe('manifest');
    const unit: V2RenderComponent = {
      componentOrdinal: 0,
      renderState: 'structured',
      chunks: parts.map((p) => ({
        chunkSeq: p.chunk_seq,
        charStart: p.char_start,
        charEnd: p.char_end,
        body: p.body,
      })),
      links: new Map(),
      publicAssets: new Map(),
    };
    const whole = convertFormChunk(
      {
        documentId: 'f9',
        runId: 55,
        compilerVersion: 'unit-compiler-v1',
        textSha256: head.text_sha256,
        bodySha256: head.body_sha256,
        parseBuildId: 'p',
        contentParserVersion: 'v9',
        sourceUrl: head.source_url,
      },
      [unit],
      0
    )._unsafeUnwrap();
    expect(list.tldf).toEqual(whole.tldf);
    expect(list.tldf).toMatchObject({
      accounting: { emitted_chars: 54, separator_chars: 0 },
      chunks: parts.map((p, i) => ({
        chunk_index: i + 1,
        block_id: `art${String(i)}`,
        block_count: 1,
        span: [p.char_start, p.char_end],
      })),
    });
  });

  it('reads every part before it judges one without blocks', async () => {
    const withBodies = (bodies: Record<number, string>) => ({
      ...form,
      components: form.components.map((c) => ({
        ...c,
        chunks: parts.map((p) => ({ ...p, body: bodies[p.chunk_seq] ?? p.body })),
      })),
    });
    const detailOf = async (bodies: Record<number, string>) => {
      const db = makeCapturingDb([], { respond: () => renderRows(withBodies(bodies)) });
      return (await makeLegalRenderSourceV2(db).read('f9', 0))._unsafeUnwrapErr();
    };
    const empty = '{"blocks":[],"marks":[]}';
    expect(await detailOf({ 2: empty })).toMatchObject({
      reason: 'render_inconsistent',
      detail: 'a stored chunk of a multi-chunk unit holds no blocks',
    });
    expect(await detailOf({ 2: empty, 4: 'not json' })).toMatchObject({
      reason: 'render_inconsistent',
      detail: 'chunk 4 is not JSON',
    });
  });

  it('reads one part in one go', async () => {
    const source = makeLegalRenderSourceV2(
      makeCapturingDb([], { respond: () => renderRows(form) })
    );
    const { value, turns } = await countingTurns(() => source.read('f9', 3));
    expect(value._unsafeUnwrap().kind).toBe('chunk');
    expect(turns).toBeLessThan(PARTS - 1);
  });

  it('takes one part of the outline in each turn', async () => {
    const outline = makeLegalOutlineRepoV2(
      makeCapturingDb([], {
        respond: (sql) =>
          sql.includes('unit_render') && sql.includes('with units as')
            ? [
                { unit: outlineUnit, body: null },
                ...parts.map((p) => ({ unit: null, body: p.body })),
              ]
            : [gateRow],
      })
    );
    const { value, turns } = await countingTurns(() =>
      outline.outline({ documentId: 'f9', maxDepth: 7, page: { first: 50 } })
    );
    expect(turns).toBeGreaterThanOrEqual(PARTS - 1);
    expect(value._unsafeUnwrap().items.map((e) => e.path)).toEqual(
      parts.map((_, i) => `art${String(i)}`)
    );
  });
});
