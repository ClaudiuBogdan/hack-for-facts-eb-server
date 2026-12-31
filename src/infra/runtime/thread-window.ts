/**
 * How busy the process's one thread is: a line to stdout every 15 seconds, beside the pools' line
 * (`transparenta.db.pool`). While the thread is held, no request goes on and every open transaction
 * waits. Three numbers only: no path, no request, no text leaves the process. Both delays are
 * sampled every 20 ms: a hold reads up to that much shorter than it was, and a shorter one than that
 * may not be seen at all.
 */
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const INTERVAL_MS = 15_000;
/** The sampling step of the delay histogram: a thread that is never held reads as this. */
const STEP_MS = 20;

export interface ThreadMetrics {
  /** The share of the interval the thread worked, 0 to 1. */
  readonly busy: number;
  /** How late the thread came to a sample, in milliseconds: at most, and in 99 of 100 samples. */
  readonly longest_ms: number;
  readonly p99_ms: number;
}

/** The thread since the last call, and the end of the watch. */
export const makeThreadWindow = (): {
  readonly take: () => ThreadMetrics;
  readonly stop: () => void;
} => {
  const delay = monitorEventLoopDelay({ resolution: STEP_MS });
  delay.enable();
  let since = performance.eventLoopUtilization();
  /** Nanoseconds of the histogram as whole milliseconds beyond the sampling step. */
  const late = (nanoseconds: number): number =>
    delay.count === 0 ? 0 : Math.max(0, Math.round(nanoseconds / 1_000_000) - STEP_MS);
  return {
    take: () => {
      const now = performance.eventLoopUtilization();
      const { utilization } = performance.eventLoopUtilization(now, since);
      const metrics = {
        busy: Math.round(utilization * 1_000) / 1_000,
        longest_ms: late(delay.max),
        p99_ms: late(delay.percentile(99)),
      };
      since = now;
      delay.reset();
      return metrics;
    },
    stop: () => {
      delay.disable();
    },
  };
};

const emit = (thread: ThreadMetrics): void => {
  if (!process.stdout.writable || process.stdout.writableNeedDrain) return;
  process.stdout.write(JSON.stringify({ event: 'transparenta.api.thread', thread }) + '\n');
};

/** Reports the thread every 15 seconds until the returned function is called. */
export const reportThread = (
  report: (metrics: ThreadMetrics) => void = emit,
  intervalMs = INTERVAL_MS
): (() => void) => {
  const window = makeThreadWindow();
  const timer = setInterval(() => {
    try {
      report(window.take());
    } catch {
      // Observability must not affect the service.
    }
  }, intervalMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    window.stop();
  };
};
