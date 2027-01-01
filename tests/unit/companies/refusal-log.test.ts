/**
 * Where an operator reads why a companies answer was refused: one log line with
 * a fixed code, beside an answer that says the same sentence for every cause.
 */

import { describe, expect, it } from 'vitest';

import { logGuardRefusal, logRegistryUnavailable } from '@/modules/companies/shell/refusal-log.js';

import type { Logger } from '@/modules/shared/index.js';

const recorder = () => {
  const lines: unknown[] = [];
  const logger = {
    warn: (fields: unknown, message: string) => {
      lines.push([fields, message]);
    },
  } as unknown as Logger;
  return { lines, logger };
};

describe('the log line of a refused companies answer', () => {
  it('holds the operation and the code, nothing else', () => {
    const { lines, logger } = recorder();
    for (const cause of [
      'state_unreadable',
      'state_not_current',
      'epoch_moved',
      'source_moved',
    ] as const)
      logGuardRefusal(logger)(cause);
    for (const cause of ['registry_unreadable', 'epoch_unreadable'] as const)
      logRegistryUnavailable(logger)(cause);
    const guard = 'companies analytics answer refused by its guard';
    const registry = 'companies registry is unavailable';
    expect(lines).toEqual([
      [{ operation: 'confirmCurrent', cause: 'state_unreadable' }, guard],
      [{ operation: 'confirmCurrent', cause: 'state_not_current' }, guard],
      [{ operation: 'confirmCurrent', cause: 'epoch_moved' }, guard],
      [{ operation: 'confirmCurrent', cause: 'source_moved' }, guard],
      [{ operation: 'captureRegistryScope', cause: 'registry_unreadable' }, registry],
      [{ operation: 'captureRegistryScope', cause: 'epoch_unreadable' }, registry],
    ]);
  });

  it('is silent without a logger', () => {
    expect(() => {
      logGuardRefusal(undefined)('epoch_moved');
      logRegistryUnavailable(undefined)('epoch_unreadable');
    }).not.toThrow();
  });
});
