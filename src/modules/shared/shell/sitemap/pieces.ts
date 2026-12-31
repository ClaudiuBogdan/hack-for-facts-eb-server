/**
 * Shared Kernel — runs the sitemap lists' long work in pieces (`InPieces`): between two of them the
 * thread is free, so a pod goes on answering while it builds a list, and no transaction of another
 * request waits for it.
 */

import { setImmediate as nextTurn } from 'node:timers/promises';

import type { InPieces } from '../../core/sitemap.js';

export const inPieces = async <T>(work: InPieces<T>): Promise<T> => {
  for (;;) {
    const step = work.next();
    if (step.done === true) return step.value;
    await nextTurn();
  }
};
