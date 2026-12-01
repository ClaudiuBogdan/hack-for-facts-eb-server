/**
 * The CNP mask on the agent's streamed answer (owner decision of 30 Nov 2026). The chat route
 * hijacks its reply, so the response hook never sees it; this transform masks the UI stream itself:
 *
 * - text and reasoning deltas: a trailing digit run is held back until the next delta of the same
 *   part (or its end) shows where it stops, so a CNP split across deltas is masked whole;
 * - tool inputs the model wrote: masked in `tool-input-available` / `tool-input-error`, and the
 *   partial `tool-input-delta` chunks are dropped (the whole input follows in one of those two);
 * - every other chunk carrying data is masked as a value.
 */

import { maskCnpDeep, maskCnpForLog } from '@/common/privacy/cnp.js';

import type { UIMessageChunk } from 'ai';

/** Correlation ids, kept as they are: masking two could merge two parts or tool calls. */
export const AGENT_ID_KEYS: ReadonlySet<string> = new Set(['id', 'toolCallId', 'messageId']);

const ZERO = 48;
const NINE = 57;
const isDigit = (c: number): boolean => c >= ZERO && c <= NINE;

/** The trailing digit run's start in `text` (text.length when it ends with no digit). */
const trailingDigitsStart = (text: string): number => {
  let i = text.length;
  while (i > 0 && isDigit(text.charCodeAt(i - 1))) i -= 1;
  return i;
};

export const cnpMaskedUiStream = (): TransformStream<UIMessageChunk, UIMessageChunk> => {
  /** Held trailing digits per streamed part id. */
  const held = new Map<string, string>();

  const release = (id: string, delta: string, end: boolean): string => {
    const text = (held.get(id) ?? '') + delta;
    const cut = end ? text.length : trailingDigitsStart(text);
    if (cut === text.length) held.delete(id);
    else held.set(id, text.slice(cut));
    return maskCnpForLog(text.slice(0, cut));
  };

  return new TransformStream<UIMessageChunk, UIMessageChunk>({
    transform(chunk, controller) {
      switch (chunk.type) {
        case 'text-delta':
        case 'reasoning-delta': {
          const delta = release(chunk.id, chunk.delta, false);
          if (delta !== '') controller.enqueue({ ...chunk, delta });
          return;
        }
        case 'text-end':
        case 'reasoning-end': {
          const rest = release(chunk.id, '', true);
          if (rest !== '')
            controller.enqueue({
              type: chunk.type === 'text-end' ? 'text-delta' : 'reasoning-delta',
              id: chunk.id,
              delta: rest,
            });
          controller.enqueue(chunk);
          return;
        }
        case 'tool-input-delta':
          return;
        default:
          controller.enqueue(
            maskCnpDeep(chunk, { keepKeys: AGENT_ID_KEYS, keepKeysMaxDepth: 0 }).value
          );
      }
    },
    flush(controller) {
      // A part the stream never ended (an abort): what was held is sent masked, not dropped silently.
      for (const id of [...held.keys()]) {
        const rest = release(id, '', true);
        if (rest !== '') controller.enqueue({ type: 'text-delta', id, delta: rest });
      }
    },
  });
};
