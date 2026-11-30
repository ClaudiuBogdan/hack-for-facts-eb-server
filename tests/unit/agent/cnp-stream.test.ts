/**
 * The CNP mask on the agent's streamed answer (owner decision of 30 Nov 2026): the hijacked chat
 * reply never passes the response hook. Synthetic code only.
 */

import { describe, expect, it } from 'vitest';

import { CNP_PLACEHOLDER } from '@/common/privacy/cnp.js';
import { cnpMaskedUiStream } from '@/modules/agent/shell/rest/cnp-stream.js';

import type { UIMessageChunk } from 'ai';

const A = '1800101401237';

const run = async (chunks: readonly UIMessageChunk[]): Promise<UIMessageChunk[]> => {
  const source = new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  const out: UIMessageChunk[] = [];
  const reader = source.pipeThrough(cnpMaskedUiStream()).getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) return out;
    out.push(next.value);
  }
};

const textOf = (chunks: readonly UIMessageChunk[], id: string): string =>
  chunks.map((c) => (c.type === 'text-delta' && c.id === id ? c.delta : '')).join('');

describe('cnpMaskedUiStream', () => {
  it('masks a CNP split across text deltas, and one at the end of a part', async () => {
    const out = await run([
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: `CNP ${A.slice(0, 4)}` },
      { type: 'text-delta', id: 't1', delta: A.slice(4, 9) },
      { type: 'text-delta', id: 't1', delta: `${A.slice(9)}, apoi ${A.slice(0, 7)}` },
      { type: 'text-delta', id: 't1', delta: A.slice(7) },
      { type: 'text-end', id: 't1' },
    ]);
    expect(textOf(out, 't1')).toBe(`CNP ${CNP_PLACEHOLDER}, apoi ${CNP_PLACEHOLDER}`);
    expect(out.at(-1)).toEqual({ type: 'text-end', id: 't1' });
  });

  it('leaves ordinary numbers and longer digit runs as they are', async () => {
    const out = await run([
      { type: 'text-delta', id: 't', delta: `anul 2024, suma 1234567890123, nr. ${A}9` },
      { type: 'text-end', id: 't' },
    ]);
    expect(textOf(out, 't')).toBe(`anul 2024, suma 1234567890123, nr. ${A}9`);
  });

  it('drops tool-input deltas and masks the whole tool input, keeping the ids', async () => {
    const out = await run([
      { type: 'tool-input-start', toolCallId: `call_${A}`, toolName: 'search' },
      { type: 'tool-input-delta', toolCallId: `call_${A}`, inputTextDelta: `{"q":"${A}"}` },
      {
        type: 'tool-input-available',
        toolCallId: `call_${A}`,
        toolName: 'search',
        input: { q: A, id: A },
      },
    ]);
    expect(out.map((c) => c.type)).toEqual(['tool-input-start', 'tool-input-available']);
    expect(out[1]).toMatchObject({
      toolCallId: `call_${A}`,
      input: { q: CNP_PLACEHOLDER, id: CNP_PLACEHOLDER },
    });
  });
});
