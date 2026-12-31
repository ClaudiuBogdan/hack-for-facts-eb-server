import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  makeThreadWindow,
  reportThread,
  type ThreadMetrics,
} from '@/infra/runtime/thread-window.js';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Keeps the thread, as a long loop does. */
const hold = (ms: number): void => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};

afterEach(() => {
  vi.useRealTimers();
});

describe('the thread line', () => {
  it('says how long the thread was held, and starts anew after each reading', async () => {
    const window = makeThreadWindow();
    await wait(60);
    hold(300);
    await wait(60);
    const first = window.take();
    expect(first.longest_ms).toBeGreaterThan(200);
    expect(first.p99_ms).toBeLessThanOrEqual(first.longest_ms);
    expect(first.busy).toBeGreaterThan(0);
    expect(first.busy).toBeLessThanOrEqual(1);
    // No sample since: what was read is gone.
    expect(window.take()).toMatchObject({ longest_ms: 0, p99_ms: 0 });
    window.stop();
  });

  it('reports at its interval until it is stopped, whatever the report does', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const lines: ThreadMetrics[] = [];
    const stop = reportThread((metrics) => {
      lines.push(metrics);
      throw new Error('a report that fails');
    });
    vi.advanceTimersByTime(14_999);
    expect(lines).toHaveLength(0);
    vi.advanceTimersByTime(15_001);
    expect(lines).toHaveLength(2);
    expect(Object.keys(lines[0]!)).toEqual(['busy', 'longest_ms', 'p99_ms']);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(lines).toHaveLength(2);
  });
});
