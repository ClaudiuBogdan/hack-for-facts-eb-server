/**
 * Shared Kernel — runs work in pieces (`InPieces`), one in each turn of the event loop.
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
