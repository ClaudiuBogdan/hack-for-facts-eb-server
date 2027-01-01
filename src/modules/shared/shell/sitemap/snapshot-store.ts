/**
 * Shared Kernel — the per-pod snapshot of the sitemap key lists (owner-approved storage for step
 * 1, with the controls of the storage review, 1 Dec 2026).
 *
 * Each enabled type (a registered `SitemapListSource`) is built in memory:
 *  1. its source's candidates;
 *  2. the screen (`screenKeys`): the type pattern and the 11-digit run;
 *  3. for organization codes, the directory rule and the name mask's own natural-person-form
 *     function (`SitemapGuards`): any code the function gives is dropped, and its error fails
 *     the build;
 *  4. the order, then the after-check over the final list: the directory rule and the function
 *     asked again over exactly that list;
 * and only then published, by an atomic swap. A failed or partial build never becomes current.
 *
 * Controls:
 *  - one build at a time per pod, across all types (one queue); a request for a type already
 *    waiting or building joins it;
 *  - a pod's first builds wait a random stagger, which no request can skip;
 *  - a list lives 24 hours from the start of its build and is refreshed at 20 hours plus a
 *    jitter of up to an hour, the current list serving until its replacement is published;
 *  - each build has a whole-build deadline: every read of it races the deadline (a stalled read
 *    fails the build and frees the queue), and it is checked between batches;
 *  - a failed build is retried 3 times (about 1, 5 and 15 minutes, a fifth of jitter); after
 *    that, a request may schedule one attempt per 15 minutes, also for a list past its refresh
 *    age whose refresh failed;
 *  - once closed, nothing starts and nothing more is published.
 *
 * Logs: one line per build attempt, with counts and causes only, never a key.
 */

import { randomInt } from 'node:crypto';

import { err, type Result } from 'neverthrow';

import { inPieces } from './pieces.js';
import { serviceUnavailable, type ApiError } from '../../core/errors.js';
import {
  ELEVEN_DIGIT_RUN,
  SITEMAP_MAX_AGE_MS,
  SITEMAP_TYPES,
  candidatesOf,
  checkFinalList,
  keptKeys,
  orderKeys,
  partsFor,
  screenKeys,
  type SitemapListSource,
  type SitemapTypeName,
  type SitemapTypeSpec,
} from '../../core/sitemap.js';

/** The directory rule and the natural-person-form function, over batches (`guards.ts`). */
export interface SitemapGuards {
  /** The codes the directory rule of `spec` allows. `live` turns false at the deadline. */
  directoryAllowed(
    spec: SitemapTypeSpec,
    codes: readonly string[],
    live: () => boolean
  ): Promise<Result<ReadonlySet<string>, ApiError>>;
  /** The codes the name mask's natural-person-form function gives, among `codes`. */
  personCodes(
    codes: readonly string[],
    live: () => boolean
  ): Promise<Result<ReadonlySet<string>, ApiError>>;
  /**
   * The codes among `codes` outside `core.public_entities`, with no registry profile, whose
   * directory name carries a natural person's legal-form marker (`spec.nameMarkerGuard` types).
   */
  nameMarked(
    codes: readonly string[],
    live: () => boolean
  ): Promise<Result<ReadonlySet<string>, ApiError>>;
  /**
   * The codes among `codes` the organization label does not name, as the buyer page reads it
   * (`spec.pageNameGuard` types).
   */
  unnamed(
    codes: readonly string[],
    live: () => boolean
  ): Promise<Result<ReadonlySet<string>, ApiError>>;
}

export interface SitemapTimers {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface SitemapStoreOptions {
  /**
   * The longest random wait of a pod's first builds. Short: production's startup probe waits for the
   * lists, so a new pod serves nobody before them, and a rollout starts one pod at a time.
   */
  readonly startStaggerMaxMs: number;
  /** The age at which a list is rebuilt (before it expires at 24 hours). */
  readonly refreshAfterMs: number;
  /** The longest random addition to that age. */
  readonly refreshJitterMs: number;
  /** The whole-build deadline of one type. */
  readonly deadlineMs: number;
  /** The waits before the automatic retries of a failed build. */
  readonly retryDelaysMs: readonly number[];
  /** After the retries, the least time between two attempts a request may schedule. */
  readonly cooldownMs: number;
}

export const SITEMAP_STORE_DEFAULTS: SitemapStoreOptions = {
  startStaggerMaxMs: 5_000,
  refreshAfterMs: 20 * 60 * 60 * 1000,
  refreshJitterMs: 60 * 60 * 1000,
  deadlineMs: 120_000,
  retryDelaysMs: [60_000, 300_000, 900_000],
  cooldownMs: 900_000,
};

interface SitemapStoreLogger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
}

export interface SitemapStoreDeps {
  readonly sources: readonly SitemapListSource[];
  readonly guards: SitemapGuards;
  readonly logger: SitemapStoreLogger;
  readonly now?: () => number;
  /** A whole number drawn in [0, max]; a uniform random draw by default. */
  readonly draw?: (max: number) => number;
  readonly timers?: SitemapTimers;
  readonly options?: Partial<SitemapStoreOptions>;
}

export interface SitemapSnapshot {
  readonly type: SitemapTypeName;
  readonly keys: readonly string[];
  readonly builtAt: number;
  readonly expiresAt: number;
}

export type SitemapRead =
  | { readonly kind: 'ready'; readonly snapshot: SitemapSnapshot }
  | { readonly kind: 'unavailable'; readonly retryAfterSeconds: number };

export interface SitemapIndexEntry {
  readonly type: SitemapTypeName;
  readonly parts: number;
  readonly total: number;
}

export type SitemapIndexRead =
  | {
      readonly kind: 'ready';
      readonly entries: readonly SitemapIndexEntry[];
      readonly expiresAt: number;
      /** False while a type the index does not wait for (`indexWaits`) is left out. */
      readonly complete: boolean;
    }
  | { readonly kind: 'unavailable'; readonly retryAfterSeconds: number };

export interface SitemapStore {
  /** Schedule the pod's first builds, after the stagger. */
  start(): void;
  /** A type's list; null for a type with no source (not enabled). May schedule missing work. */
  read(type: string): SitemapRead | null;
  /**
   * Every fresh enabled type; none while a type the index waits for is not fresh. A type it does
   * not wait for is left out until fresh (`complete: false`). May schedule missing work.
   */
  index(): SitemapIndexRead;
  /** Resolves when the queue is empty (tests). */
  settled(): Promise<void>;
  close(): void;
}

interface TypeState {
  readonly spec: SitemapTypeSpec;
  readonly source: SitemapListSource;
  snapshot: SitemapSnapshot | null;
  /** queued or building */
  pending: boolean;
  /** Automatic retries spent in the current run of failures. */
  failures: number;
  /** When the next automatic attempt runs (a retry or a refresh), if any. */
  nextAttemptAt: number | null;
  timer: unknown;
  lastAttemptAt: number | null;
  unavailableAnswers: number;
}

const defaultTimers: SitemapTimers = {
  set: (run, ms) => {
    const handle = setTimeout(run, ms);
    handle.unref();
    return handle;
  },
  clear: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

const randomDraw = (max: number): number => (max <= 0 ? 0 : randomInt(0, max + 1));

/** A draw held to [0, max], whatever the injected draw returns. */
const bounded = (draw: (max: number) => number, max: number): number =>
  max <= 0 ? 0 : Math.min(max, Math.max(0, Math.trunc(draw(max))));

/** `delay` with up to a fifth of it added or taken off (whole milliseconds). */
const jittered = (draw: (max: number) => number, delay: number): number => {
  const spread = Math.trunc(delay / 5);
  return delay - spread + bounded(draw, 2 * spread);
};

const BUILD_RETRY_SECONDS = 60;

/** A build's failure, by a fixed cause (never a key, never a source's message). */
class BuildFailure extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export const makeSitemapStore = (deps: SitemapStoreDeps): SitemapStore => {
  const now = deps.now ?? (() => Date.now());
  const draw = deps.draw ?? randomDraw;
  const timers = deps.timers ?? defaultTimers;
  const options: SitemapStoreOptions = { ...SITEMAP_STORE_DEFAULTS, ...deps.options };

  const states = new Map<string, TypeState>();
  for (const spec of SITEMAP_TYPES) {
    const source = deps.sources.find((s) => s.type === spec.type);
    if (source === undefined) continue;
    states.set(spec.type, {
      spec,
      source,
      snapshot: null,
      pending: false,
      failures: 0,
      nextAttemptAt: null,
      timer: undefined,
      lastAttemptAt: null,
      unavailableAnswers: 0,
    });
  }

  let started = false;
  let staggerEndsAt: number | null = null;
  let staggerTimer: unknown;
  let closed = false;
  let queue: Promise<void> = Promise.resolve();
  /** The abort of the build running now, if any (closed with the store). */
  let building: AbortController | null = null;

  const setTimer = (state: TypeState, at: number): void => {
    if (state.timer !== undefined) timers.clear(state.timer);
    state.nextAttemptAt = at;
    state.timer = timers.set(
      () => {
        state.timer = undefined;
        state.nextAttemptAt = null;
        schedule(state);
      },
      Math.max(0, at - now())
    );
  };

  const build = async (state: TypeState): Promise<void> => {
    const { spec } = state;
    const startedAt = now();
    const deadline = startedAt + (spec.buildDeadlineMs ?? options.deadlineMs);
    // The build's own abort: its deadline or the store closing stops a source between its reads.
    const abort = new AbortController();
    building = abort;
    const live = (): boolean => now() < deadline && !abort.signal.aborted;
    /** A read of the build, raced against the deadline: a stalled read fails the build. */
    const within = <T>(work: Promise<Result<T, ApiError>>): Promise<Result<T, ApiError>> =>
      new Promise((resolve) => {
        const timer = timers.set(
          () => {
            abort.abort();
            resolve(err(serviceUnavailable('the sitemap build passed its deadline')));
          },
          Math.max(0, deadline - now())
        );
        void (async (): Promise<void> => {
          let result: Result<T, ApiError>;
          try {
            result = await work;
          } catch {
            result = err(serviceUnavailable('the sitemap build read failed'));
          }
          timers.clear(timer);
          resolve(result);
        })();
      });
    const replacedAge = state.snapshot === null ? null : startedAt - state.snapshot.builtAt;
    const counts = {
      candidates: 0,
      duplicates: 0,
      droppedPattern: 0,
      droppedLongRun: 0,
      droppedDirectory: 0,
      droppedPerson: 0,
      droppedNameMarker: 0,
      droppedNameless: 0,
      rows: 0,
      finalLongRun: 0,
      finalDirectoryRefused: 0,
      finalPersons: 0,
      finalNameMarked: 0,
      finalNameless: 0,
    };
    const step = <T>(result: Result<T, ApiError>, cause: string): T => {
      if (result.isErr()) throw new BuildFailure(`${cause}: ${result.error.type}`);
      if (!live()) throw new BuildFailure('deadline');
      return result.value;
    };
    let sourceFacts: Readonly<Record<string, number | string | null>> | null = null;
    try {
      const answer = candidatesOf(
        step(await within(state.source.listKeys(abort.signal)), 'source')
      );
      if (answer.isErr()) throw new BuildFailure(answer.error);
      sourceFacts = answer.value.facts;
      const screened = await inPieces(screenKeys(spec, answer.value.keys));
      Object.assign(counts, screened.counts);
      let keys = screened.kept;
      if (spec.organizationCodes) {
        const allowed = step(
          await within(deps.guards.directoryAllowed(spec, keys, live)),
          'directory'
        );
        const afterDirectory = await inPieces(keptKeys(keys, (k) => allowed.has(k)));
        counts.droppedDirectory = keys.length - afterDirectory.length;
        const persons = step(
          await within(deps.guards.personCodes(afterDirectory, live)),
          'persons'
        );
        keys = await inPieces(keptKeys(afterDirectory, (k) => !persons.has(k)));
        counts.droppedPerson = afterDirectory.length - keys.length;
      }
      if (spec.organizationCodes && spec.nameMarkerGuard) {
        const marked = step(await within(deps.guards.nameMarked(keys, live)), 'name markers');
        const unmarked = await inPieces(keptKeys(keys, (k) => !marked.has(k)));
        counts.droppedNameMarker = keys.length - unmarked.length;
        keys = unmarked;
      }
      if (spec.organizationCodes && spec.pageNameGuard) {
        const unnamed = step(await within(deps.guards.unnamed(keys, live)), 'page names');
        const named = await inPieces(keptKeys(keys, (k) => !unnamed.has(k)));
        counts.droppedNameless = keys.length - named.length;
        keys = named;
      }
      const ordered = await inPieces(orderKeys(spec, keys));
      counts.rows = ordered.length;
      counts.finalLongRun = (
        await inPieces(keptKeys(ordered, (k) => ELEVEN_DIGIT_RUN.test(k)))
      ).length;
      if (spec.organizationCodes) {
        // The after-check asks the function and then the directory rule again, over exactly the
        // list to be published: a natural-person form or a code turned non-public during the
        // build fails it (an empty answer passes only this, nothing else). The directory is read
        // last: nothing is awaited between its answer and the publication.
        counts.finalPersons = step(
          await within(deps.guards.personCodes(ordered, live)),
          'persons after-check'
        ).size;
        if (spec.nameMarkerGuard) {
          counts.finalNameMarked = step(
            await within(deps.guards.nameMarked(ordered, live)),
            'name markers after-check'
          ).size;
        }
        if (spec.pageNameGuard) {
          counts.finalNameless = step(
            await within(deps.guards.unnamed(ordered, live)),
            'page names after-check'
          ).size;
        }
      }
      const checked = await inPieces(checkFinalList(spec, ordered, counts.finalPersons));
      if (spec.organizationCodes) {
        const stillAllowed = step(
          await within(deps.guards.directoryAllowed(spec, ordered, live)),
          'directory after-check'
        );
        // The allowed ones among the codes asked, and the list holds each code once (`checked`): as
        // many as the list means every one of it. No walk over the list after this answer.
        counts.finalDirectoryRefused = ordered.length - stillAllowed.size;
      }
      if (counts.finalDirectoryRefused !== 0) {
        throw new BuildFailure('a code the directory rule refuses on the final list');
      }
      if (counts.finalNameMarked !== 0) {
        throw new BuildFailure('a name with a natural-person legal-form marker on the final list');
      }
      if (counts.finalNameless !== 0) {
        throw new BuildFailure('a code its page cannot name on the final list');
      }
      if (checked.isErr()) throw new BuildFailure(checked.error);
      if (!live()) throw new BuildFailure('deadline');
      if (closed) throw new BuildFailure('closed');
      building = null;
      state.snapshot = Object.freeze({
        type: spec.type,
        keys: Object.freeze(ordered),
        builtAt: startedAt,
        expiresAt: startedAt + SITEMAP_MAX_AGE_MS,
      });
      state.failures = 0;
      deps.logger.info(
        {
          event: 'sitemap-build',
          type: spec.type,
          outcome: 'published',
          durationMs: now() - startedAt,
          replacedAgeMs: replacedAge,
          unavailableAnswers: state.unavailableAnswers,
          ...counts,
          ...(sourceFacts !== null && { sourceFacts }),
        },
        'sitemap list published'
      );
      state.unavailableAnswers = 0;
      // Not closed (checked just before publishing, with no wait since): the refresh is due.
      setTimer(state, startedAt + options.refreshAfterMs + bounded(draw, options.refreshJitterMs));
    } catch (error) {
      const cause = error instanceof BuildFailure ? error.reason : 'unexpected';
      deps.logger.warn(
        {
          event: 'sitemap-build',
          type: spec.type,
          outcome: 'failed',
          cause,
          durationMs: now() - startedAt,
          replacedAgeMs: replacedAge,
          unavailableAnswers: state.unavailableAnswers,
          ...counts,
          ...(sourceFacts !== null && { sourceFacts }),
        },
        'sitemap list build failed'
      );
      state.unavailableAnswers = 0;
      const delay = options.retryDelaysMs[state.failures];
      if (delay !== undefined && !closed) {
        state.failures += 1;
        setTimer(state, now() + jittered(draw, delay));
      }
    }
  };

  const schedule = (state: TypeState): void => {
    if (closed || state.pending) return;
    state.pending = true;
    const run = async (): Promise<void> => {
      try {
        if (closed) return;
        state.lastAttemptAt = now();
        await build(state);
      } finally {
        state.pending = false;
      }
    };
    queue = queue.then(run, run);
  };

  const fresh = (state: TypeState): SitemapSnapshot | null =>
    state.snapshot !== null && now() < state.snapshot.expiresAt ? state.snapshot : null;

  /** When a request may next schedule an attempt (after the last one's cooldown). */
  const cooldownEndsAt = (state: TypeState): number =>
    state.lastAttemptAt === null ? 0 : state.lastAttemptAt + options.cooldownMs;

  /** Missing work a request may schedule: never before the stagger, never against a timer. */
  const scheduleOnRequest = (state: TypeState): void => {
    if (!started || staggerEndsAt !== null || state.pending) return;
    if (state.nextAttemptAt !== null) return;
    if (now() < cooldownEndsAt(state)) return;
    schedule(state);
  };

  /** A list past its refresh age, whose refresh and retries are spent, is rebuilt on request. */
  const refreshOnRequest = (state: TypeState, snapshot: SitemapSnapshot): void => {
    if (now() - snapshot.builtAt >= options.refreshAfterMs) scheduleOnRequest(state);
  };

  const retryAfter = (state: TypeState): number => {
    if (state.pending) return BUILD_RETRY_SECONDS;
    const seconds = (at: number): number => Math.max(1, Math.ceil((at - now()) / 1000));
    if (state.nextAttemptAt !== null) return seconds(state.nextAttemptAt);
    if (staggerEndsAt !== null) return seconds(staggerEndsAt) + BUILD_RETRY_SECONDS;
    const cooldown = cooldownEndsAt(state);
    return cooldown > now() ? seconds(cooldown) + BUILD_RETRY_SECONDS : BUILD_RETRY_SECONDS;
  };

  const unavailable = (state: TypeState): SitemapRead => {
    state.unavailableAnswers += 1;
    scheduleOnRequest(state);
    return { kind: 'unavailable', retryAfterSeconds: retryAfter(state) };
  };

  return {
    start() {
      if (started || closed) return;
      started = true;
      const wait = bounded(draw, options.startStaggerMaxMs);
      const all = [...states.values()];
      if (wait === 0) {
        for (const state of all) schedule(state);
        return;
      }
      staggerEndsAt = now() + wait;
      staggerTimer = timers.set(() => {
        staggerEndsAt = null;
        staggerTimer = undefined;
        for (const state of all) schedule(state);
      }, wait);
    },
    read(type) {
      const state = states.get(type);
      if (state === undefined) return null;
      const snapshot = fresh(state);
      if (snapshot === null) return unavailable(state);
      refreshOnRequest(state, snapshot);
      return { kind: 'ready', snapshot };
    },
    index() {
      const entries: SitemapIndexEntry[] = [];
      let expiresAt = Number.POSITIVE_INFINITY;
      let wait = 0;
      let complete = true;
      for (const state of states.values()) {
        const snapshot = fresh(state);
        if (snapshot === null) {
          // Asked for (scheduled) either way; only a type the index waits for holds it back.
          const answer = unavailable(state);
          if (!state.spec.indexWaits) {
            complete = false;
            continue;
          }
          if (answer.kind === 'unavailable') wait = Math.max(wait, answer.retryAfterSeconds);
          continue;
        }
        refreshOnRequest(state, snapshot);
        entries.push({
          type: snapshot.type,
          parts: partsFor(snapshot.keys.length),
          total: snapshot.keys.length,
        });
        expiresAt = Math.min(expiresAt, snapshot.expiresAt);
      }
      if (wait > 0) {
        return { kind: 'unavailable', retryAfterSeconds: Math.max(wait, BUILD_RETRY_SECONDS) };
      }
      // No enabled type: an empty index, true for this deployment, cached for an hour at most.
      if (states.size === 0) {
        return { kind: 'ready', entries, expiresAt: now() + 3_600_000, complete };
      }
      // Every enabled type left out (none the index waits for): as no index yet.
      if (entries.length === 0) {
        return { kind: 'unavailable', retryAfterSeconds: BUILD_RETRY_SECONDS };
      }
      return { kind: 'ready', entries, expiresAt, complete };
    },
    async settled() {
      for (;;) {
        const current = queue;
        await current;
        if (current === queue) return;
      }
    },
    close() {
      closed = true;
      building?.abort();
      if (staggerTimer !== undefined) timers.clear(staggerTimer);
      for (const state of states.values()) {
        if (state.timer !== undefined) timers.clear(state.timer);
      }
    },
  };
};
