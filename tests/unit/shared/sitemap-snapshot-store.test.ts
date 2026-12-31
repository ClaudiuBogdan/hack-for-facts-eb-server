/**
 * Shared Kernel — the per-pod snapshot of the sitemap key lists: its build (the source's
 * candidates, the screen, the directory rule, the natural-person-form function, the after-check),
 * its single queue, its stagger, refresh, deadline and retry, and what it answers before, during
 * and after a build.
 *
 * In-memory fakes for the sources and the guards; a manual clock and timers. Every code below is
 * invented.
 */
import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { serviceUnavailable, type ApiError } from '@/modules/shared/core/errors.js';
import {
  SITEMAP_MAX_AGE_MS,
  type SitemapListSource,
  type SitemapTypeName,
  type SitemapTypeSpec,
} from '@/modules/shared/core/sitemap.js';
import {
  makeSitemapStore,
  SITEMAP_STORE_DEFAULTS,
  type SitemapGuards,
  type SitemapStoreOptions,
} from '@/modules/shared/shell/sitemap/snapshot-store.js';

const HOUR = 3_600_000;
const MINUTE = 60_000;

/** A clock and timers moved by hand: a timer runs when the clock passes its time. */
const manualTime = (start = 1_800_000_000_000) => {
  let now = start;
  let next = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  /** Let every promise already started run to its end (real event-loop turns, not the clock). */
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const advance = async (ms: number): Promise<void> => {
    await flush();
    const until = now + ms;
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, t]) => t.at <= until)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      timers.delete(due[0]);
      now = Math.max(now, due[1].at);
      due[1].run();
      // Let the work a timer started settle before the next one.
      await flush();
    }
    now = until;
    await flush();
  };
  return {
    now: () => now,
    move: (ms: number) => {
      now += ms;
    },
    advance,
    pending: () => timers.size,
    timers: {
      set: (run: () => void, ms: number): unknown => {
        next += 1;
        timers.set(next, { at: now + ms, run });
        return next;
      },
      clear: (handle: unknown): void => {
        timers.delete(handle as number);
      },
    },
  };
};

const source = (
  type: SitemapTypeName,
  keys: readonly unknown[] | (() => Promise<Result<readonly unknown[], ApiError>>)
): SitemapListSource & { calls: number } => {
  const s = {
    type,
    calls: 0,
    listKeys: async () => {
      s.calls += 1;
      return typeof keys === 'function' ? keys() : ok(keys);
    },
  };
  return s;
};

/** Guards over fixed sets: codes allowed by the directory rule, and codes the function gives. */
const personsAmong =
  (persons: readonly string[]) =>
  (codes: readonly string[]): Result<ReadonlySet<string>, ApiError> =>
    ok(new Set(codes.filter((c) => persons.includes(c))));

const guards = (
  opts: {
    allowed?: (spec: SitemapTypeSpec) => ReadonlySet<string> | null;
    persons?: (codes: readonly string[]) => Result<ReadonlySet<string>, ApiError>;
    marked?: (codes: readonly string[]) => Result<ReadonlySet<string>, ApiError>;
    unnamed?: (codes: readonly string[]) => Result<ReadonlySet<string>, ApiError>;
    onCall?: () => void;
  } = {}
): SitemapGuards & { personCalls: string[][] } => {
  const personCalls: string[][] = [];
  return {
    personCalls,
    directoryAllowed: async (spec, codes) => {
      opts.onCall?.();
      const allowed = opts.allowed?.(spec) ?? null;
      return ok(new Set(allowed === null ? codes : codes.filter((c) => allowed.has(c))));
    },
    personCodes: async (codes) => {
      opts.onCall?.();
      personCalls.push([...codes]);
      return opts.persons?.(codes) ?? ok(new Set<string>());
    },
    nameMarked: async (codes) => {
      opts.onCall?.();
      return opts.marked?.(codes) ?? ok(new Set<string>());
    },
    unnamed: async (codes) => {
      opts.onCall?.();
      return opts.unnamed?.(codes) ?? ok(new Set<string>());
    },
  };
};

const options = (over: Partial<SitemapStoreOptions> = {}): Partial<SitemapStoreOptions> => ({
  startStaggerMaxMs: 0,
  ...over,
});

const logs = () => {
  const lines: unknown[] = [];
  const log = (obj: unknown) => {
    lines.push(obj);
  };
  return { lines, logger: { info: log, warn: log, error: log, debug: log } };
};

const storeWith = (
  sources: readonly SitemapListSource[],
  g: SitemapGuards,
  t: ReturnType<typeof manualTime>,
  over: Partial<SitemapStoreOptions> = {},
  draw: (max: number) => number = (max) => Math.floor(max / 2)
) => {
  const l = logs();
  const store = makeSitemapStore({
    sources,
    guards: g,
    logger: l.logger,
    now: t.now,
    draw,
    timers: t.timers,
    options: options(over),
  });
  return { store, lines: l.lines };
};

describe('sitemap snapshot: a build', () => {
  it('publishes the screened, guarded and ordered keys of a code type', async () => {
    const t = manualTime();
    const g = guards({
      allowed: () => new Set(['9921005', '7', '9921001', '12']),
      persons: personsAmong(['9921001']),
    });
    const { store } = storeWith(
      [source('entities', ['9921005', '09921005', '7', '9921001', '12', '99210050012', '13'])],
      g,
      t
    );
    store.start();
    await t.advance(0);
    const read = store.read('entities');
    expect(read?.kind).toBe('ready');
    if (read?.kind !== 'ready') return;
    // 09921005: off the pattern; 99210050012: an 11-digit run; 13: no directory row;
    // 9921001: a natural-person form.
    expect(read.snapshot.keys).toEqual(['7', '12', '9921005']);
    expect(read.snapshot.expiresAt - read.snapshot.builtAt).toBe(SITEMAP_MAX_AGE_MS);
    expect(Object.isFrozen(read.snapshot.keys)).toBe(true);
  });

  it('asks the natural-person-form function again over the final list, and fails if it names one', async () => {
    const t = manualTime();
    let call = 0;
    const g = guards({
      persons: () => {
        call += 1;
        // The first pass names nobody; the after-check over the final list names one.
        return ok(new Set(call === 1 ? [] : ['7']));
      },
    });
    const { store, lines } = storeWith([source('entities', ['7', '12'])], g, t);
    store.start();
    await t.advance(0);
    expect(g.personCalls).toEqual([
      ['7', '12'],
      ['7', '12'],
    ]);
    expect(store.read('entities')?.kind).toBe('unavailable');
    expect(JSON.stringify(lines)).toContain('a natural-person form on the final list');
  });

  it('fails when the natural-person-form function refuses, and publishes nothing', async () => {
    const t = manualTime();
    const g = guards({
      persons: () => err(serviceUnavailable('the registry forms could not be read')),
    });
    const { store } = storeWith([source('entities', ['7'])], g, t);
    store.start();
    await t.advance(0);
    expect(store.read('entities')?.kind).toBe('unavailable');
  });

  it('fails at the first refusal of the function, even when a later call would answer', async () => {
    const t = manualTime();
    let call = 0;
    const g = guards({
      persons: () => {
        call += 1;
        return call === 1
          ? err(serviceUnavailable('the registry forms could not be read'))
          : ok(new Set());
      },
    });
    const { store, lines } = storeWith([source('entities', ['7'])], g, t);
    store.start();
    await t.advance(0);
    expect(store.read('entities')?.kind).toBe('unavailable');
    expect(lines).toContainEqual(
      expect.objectContaining({ outcome: 'failed', cause: 'persons: ServiceUnavailable' })
    );
  });

  it('fails when the source refuses', async () => {
    const t = manualTime();
    const { store } = storeWith(
      [source('courts', async () => err(serviceUnavailable('down')))],
      guards(),
      t
    );
    store.start();
    await t.advance(0);
    expect(store.read('courts')?.kind).toBe('unavailable');
  });

  it('never asks the directory or the function about a type without organization codes', async () => {
    const t = manualTime();
    let calls = 0;
    const g = guards({ onCall: () => (calls += 1) });
    const { store } = storeWith([source('courts', ['TRIB', 'CA12'])], g, t);
    store.start();
    await t.advance(0);
    expect(calls).toBe(0);
    const read = store.read('courts');
    expect(read?.kind === 'ready' ? read.snapshot.keys : null).toEqual(['CA12', 'TRIB']);
  });

  it('publishes a verified empty list as a list', async () => {
    const t = manualTime();
    const { store } = storeWith([source('elections', [])], guards(), t);
    store.start();
    await t.advance(0);
    const read = store.read('elections');
    expect(read?.kind === 'ready' ? read.snapshot.keys : null).toEqual([]);
  });

  it('fails a list longer than one part', async () => {
    const t = manualTime();
    const many = Array.from({ length: 50_001 }, (_, i) => String(i + 1));
    const { store } = storeWith([source('ins-territories', many)], guards(), t);
    store.start();
    await t.advance(0);
    expect(store.read('ins-territories')?.kind).toBe('unavailable');
  });

  it('abandons a build that passes its whole-build deadline', async () => {
    const t = manualTime();
    const slow = source('courts', async () => {
      t.move(121_000);
      return ok(['TRIB']);
    });
    const { store, lines } = storeWith([slow], guards(), t);
    store.start();
    await t.advance(0);
    expect(store.read('courts')?.kind).toBe('unavailable');
    expect(JSON.stringify(lines)).toContain('deadline');
  });
});

describe('sitemap snapshot: the name markers of the buyers', () => {
  it('drops the buyers the name markers give, counts them, and checks the final list again', async () => {
    const t = manualTime();
    let call = 0;
    const g = guards({
      marked: (codes) => {
        call += 1;
        return ok(new Set(codes.filter((c) => c === '9921012')));
      },
    });
    const { store, lines } = storeWith(
      [source('procurement-institutions', ['9921004', '9921012'])],
      g,
      t
    );
    store.start();
    await t.advance(0);
    const read = store.read('procurement-institutions');
    expect(read?.kind === 'ready' ? read.snapshot.keys : null).toEqual(['9921004']);
    expect(call).toBe(2);
    expect(lines).toContainEqual(
      expect.objectContaining({ outcome: 'published', droppedNameMarker: 1, finalNameMarked: 0 })
    );
  });

  it('fails when the after-check finds a marked name on the final list', async () => {
    const t = manualTime();
    let call = 0;
    const g = guards({
      marked: (codes) => {
        call += 1;
        // A name changes between the first read and the after-check (the middle code of three).
        return ok(new Set(call === 1 ? [] : codes.filter((c) => c === '9921005')));
      },
    });
    const { store, lines } = storeWith(
      [source('procurement-institutions', ['9921004', '9921005', '9921012'])],
      g,
      t
    );
    store.start();
    await t.advance(0);
    expect(store.read('procurement-institutions')?.kind).toBe('unavailable');
    expect(JSON.stringify(lines)).toContain(
      'a name with a natural-person legal-form marker on the final list'
    );
  });

  it('fails when the names cannot be read', async () => {
    const t = manualTime();
    const g = guards({ marked: () => err(serviceUnavailable('the names could not be read')) });
    const { store } = storeWith([source('procurement-institutions', ['9921004'])], g, t);
    store.start();
    await t.advance(0);
    expect(store.read('procurement-institutions')?.kind).toBe('unavailable');
  });

  it('never reads the names for a type without the guard', async () => {
    const t = manualTime();
    let calls = 0;
    const g = guards({
      marked: () => {
        calls += 1;
        return ok(new Set<string>());
      },
    });
    const { store } = storeWith([source('entities', ['9921004'])], g, t);
    store.start();
    await t.advance(0);
    expect(store.read('entities')?.kind).toBe('ready');
    expect(calls).toBe(0);
  });
});

describe('sitemap snapshot: the page names of the buyers', () => {
  it('drops the buyers their page cannot name, counts them, and checks the final list again', async () => {
    const t = manualTime();
    const asked: string[][] = [];
    const g = guards({
      // A marked name goes first: the page names are asked about what the markers kept.
      marked: (codes) => ok(new Set(codes.filter((c) => c === '9921001'))),
      unnamed: (codes) => {
        asked.push([...codes]);
        return ok(new Set(codes.filter((c) => c === '9921012')));
      },
    });
    const { store, lines } = storeWith(
      [source('procurement-institutions', ['9921001', '9921004', '9921012'])],
      g,
      t
    );
    store.start();
    await t.advance(0);
    const read = store.read('procurement-institutions');
    expect(read?.kind === 'ready' ? read.snapshot.keys : null).toEqual(['9921004']);
    expect(asked).toEqual([['9921004', '9921012'], ['9921004']]);
    expect(lines).toContainEqual(
      expect.objectContaining({ outcome: 'published', droppedNameless: 1, finalNameless: 0 })
    );
  });

  it('fails when the after-check finds a page it cannot name on the final list', async () => {
    const t = manualTime();
    let call = 0;
    const g = guards({
      unnamed: (codes) => {
        call += 1;
        // A name turns into a placeholder between the first read and the after-check.
        return ok(new Set(call === 1 ? [] : codes.filter((c) => c === '9921005')));
      },
    });
    const { store, lines } = storeWith(
      [source('procurement-institutions', ['9921004', '9921005', '9921012'])],
      g,
      t
    );
    store.start();
    await t.advance(0);
    expect(store.read('procurement-institutions')?.kind).toBe('unavailable');
    expect(JSON.stringify(lines)).toContain('a code its page cannot name on the final list');
  });

  it('fails when the page names cannot be read, first or in the after-check', async () => {
    for (const failing of [1, 2]) {
      const t = manualTime();
      let call = 0;
      const g = guards({
        unnamed: () => {
          call += 1;
          return call === failing
            ? err(serviceUnavailable('the labels could not be read'))
            : ok(new Set<string>());
        },
      });
      const { store, lines } = storeWith([source('procurement-institutions', ['9921004'])], g, t);
      store.start();
      await t.advance(0);
      expect(store.read('procurement-institutions')?.kind, String(failing)).toBe('unavailable');
      expect(JSON.stringify(lines), String(failing)).toContain(
        failing === 1 ? 'page names: ' : 'page names after-check: '
      );
    }
  });

  it('never reads the page names for a type without the guard', async () => {
    const t = manualTime();
    let calls = 0;
    const g = guards({
      unnamed: () => {
        calls += 1;
        return ok(new Set<string>());
      },
    });
    const { store } = storeWith([source('entities', ['9921004'])], g, t);
    store.start();
    await t.advance(0);
    expect(store.read('entities')?.kind).toBe('ready');
    expect(calls).toBe(0);
  });
});

describe('sitemap snapshot: the companies, built at their own pace', () => {
  /** A source that answers when the test says, with keys of its type. */
  const pending = (type: SitemapTypeName, keys: readonly string[]) => {
    let answer: (() => void) | undefined;
    const reply = new Promise<void>((resolve) => {
      answer = resolve;
    });
    return {
      source: source(type, async () => {
        await reply;
        return ok(keys);
      }),
      answer: () => answer?.(),
    };
  };

  it('gives the companies their own build deadline, and every other type the default', async () => {
    const t = manualTime();
    const entities = pending('entities', ['9921004']);
    const companies = pending('companies', ['9921012']);
    const { store } = storeWith([entities.source, companies.source], guards(), t);
    store.start();
    await t.advance(0);
    // Past the default 120 s: the entities build fails; the companies build still runs.
    await t.advance(200_000);
    entities.answer();
    await t.advance(0);
    expect(store.read('entities')?.kind).toBe('unavailable');
    // One build at a time: the companies start once the entities fail.
    companies.answer();
    await t.advance(0);
    const read = store.read('companies');
    expect(read?.kind === 'ready' ? read.snapshot.keys : null).toEqual(['9921012']);
  });

  it('fails a companies build only past its own deadline of 15 minutes', async () => {
    const t = manualTime();
    const companies = pending('companies', ['9921012']);
    const { store, lines } = storeWith([companies.source], guards(), t);
    store.start();
    await t.advance(0);
    await t.advance(900_001);
    companies.answer();
    await t.advance(0);
    expect(store.read('companies')?.kind).toBe('unavailable');
    // The source's read raced the 15-minute deadline and lost.
    expect(lines).toContainEqual(
      expect.objectContaining({ type: 'companies', outcome: 'failed', durationMs: 900_000 })
    );
  });

  it('answers the index with the ready types while the companies build, then adds them', async () => {
    const t = manualTime();
    const companies = pending('companies', ['9921012']);
    const { store } = storeWith([source('entities', ['9921004']), companies.source], guards(), t);
    store.start();
    await t.advance(0);
    const before = store.index();
    expect(before).toMatchObject({
      kind: 'ready',
      complete: false,
      entries: [{ type: 'entities', parts: 1, total: 1 }],
    });
    companies.answer();
    await t.advance(0);
    expect(store.index()).toMatchObject({
      kind: 'ready',
      complete: true,
      entries: [
        { type: 'entities', parts: 1, total: 1 },
        { type: 'companies', parts: 1, total: 1 },
      ],
    });
  });

  it('still answers no index while a step-1 type is missing, whatever the companies', async () => {
    const t = manualTime();
    const entities = pending('entities', ['9921004']);
    const { store } = storeWith([entities.source, source('companies', ['9921012'])], guards(), t);
    store.start();
    await t.advance(0);
    expect(store.index().kind).toBe('unavailable');
  });
});

describe('sitemap snapshot: the facts of a source read', () => {
  const answering = (answer: unknown): SitemapListSource => ({
    type: 'procurement-institutions',
    listKeys: async () => ok(answer as readonly unknown[]),
  });

  it('logs a cutoff that could not be read, with its reason and no month', async () => {
    const t = manualTime();
    const facts = {
      pageCutoff: 'none',
      countedThrough: null,
      droppedAfterCutoff: 0,
      cutoffUnavailable: 'series-abstained',
    };
    const { store, lines } = storeWith([answering({ keys: ['9921004'], facts })], guards(), t);
    store.start();
    await t.advance(0);
    expect(store.read('procurement-institutions')?.kind).toBe('ready');
    expect(lines).toContainEqual(
      expect.objectContaining({ outcome: 'published', sourceFacts: facts })
    );
  });

  it('logs the counts and months a source gives on the build line, and lists its keys', async () => {
    const t = manualTime();
    const facts = { pageCutoff: '2026-10', countedThrough: '2026-10', droppedAfterCutoff: 3 };
    const { store, lines } = storeWith(
      [answering({ keys: ['9921012', '9921004'], facts })],
      guards(),
      t
    );
    store.start();
    await t.advance(0);
    const read = store.read('procurement-institutions');
    expect(read?.kind === 'ready' ? read.snapshot.keys : null).toEqual(['9921004', '9921012']);
    expect(lines).toContainEqual(
      expect.objectContaining({ outcome: 'published', candidates: 2, sourceFacts: facts })
    );
  });

  it('fails the build on facts that are not counts or months, and on an answer with no key list', async () => {
    for (const answer of [
      { keys: ['9921004'], facts: { pageCutoff: '9921004 TESTARE' } },
      { keys: ['9921004'], facts: { TESTARE: 1 } },
      { keys: ['9921004'], facts: { pageCutoff: 7 } },
      { keys: ['9921004'], facts: { droppedAfterCutoff: '2026-10' } },
      { keys: ['9921004'], facts: { droppedAfterCutoff: null } },
      { keys: ['9921004'], facts: { cutoffUnavailable: 'TESTARE' } },
      { keys: ['9921004'], facts: { cutoffUnavailable: null } },
      { keys: ['9921004'], facts: { droppedAfterCutoff: -1 } },
      { keys: ['9921004'], facts: { droppedAfterCutoff: 1.5 } },
      { keys: ['9921004'], facts: { nested: { droppedAfterCutoff: 1 } } },
      { keys: ['9921004'], facts: [1] },
      { keys: '9921004' },
      { facts: {} },
      null,
    ]) {
      const t = manualTime();
      const { store, lines } = storeWith([answering(answer)], guards(), t);
      store.start();
      await t.advance(0);
      expect(store.read('procurement-institutions')?.kind, JSON.stringify(answer)).toBe(
        'unavailable'
      );
      expect(JSON.stringify(lines)).toContain('the source answer is malformed');
      // A malformed fact is never logged.
      expect(JSON.stringify(lines)).not.toContain('TESTARE');
    }
  });
});

describe('sitemap snapshot: what can change during a build', () => {
  it('reads the directory rule again over the final list, and fails if it now refuses a code', async () => {
    const t = manualTime();
    let call = 0;
    const g = guards({
      allowed: () => {
        call += 1;
        // The code turns non-public between the first read and the after-check.
        return call === 1 ? null : new Set(['7']);
      },
    });
    const { store, lines } = storeWith([source('entities', ['7', '12'])], g, t);
    store.start();
    await t.advance(0);
    expect(call).toBe(2);
    expect(store.read('entities')?.kind).toBe('unavailable');
    expect(JSON.stringify(lines)).toContain('a code the directory rule refuses on the final list');
  });

  it('fails a read that never answers at the deadline, and frees the queue for the next type', async () => {
    const t = manualTime();
    const stalled = source('courts', () => new Promise(() => undefined));
    const elections = source('elections', ['ro:local:2024']);
    const { store, lines } = storeWith([stalled, elections], guards(), t);
    store.start();
    await t.advance(119_000);
    expect(elections.calls).toBe(0);
    await t.advance(1_000);
    expect(store.read('courts')?.kind).toBe('unavailable');
    expect(store.read('elections')?.kind).toBe('ready');
    expect(JSON.stringify(lines)).toContain('source: ServiceUnavailable');
  });

  it('aborts the running build when closed, so its source starts no further read', async () => {
    const t = manualTime();
    const seen: { signal: AbortSignal | null } = { signal: null };
    const courts: SitemapListSource = {
      type: 'courts',
      listKeys: (signal) => {
        seen.signal = signal;
        return new Promise(() => undefined);
      },
    };
    const { store } = storeWith([courts], guards(), t);
    store.start();
    await t.advance(0);
    expect(seen.signal?.aborted).toBe(false);
    store.close();
    expect(seen.signal?.aborted).toBe(true);
  });

  it('aborts the build at its deadline', async () => {
    const t = manualTime();
    const seen: { signal: AbortSignal | null } = { signal: null };
    const courts: SitemapListSource = {
      type: 'courts',
      listKeys: (signal) => {
        seen.signal = signal;
        return new Promise(() => undefined);
      },
    };
    const { store } = storeWith([courts], guards(), t);
    store.start();
    await t.advance(120_000);
    expect(seen.signal?.aborted).toBe(true);
    expect(store.read('courts')?.kind).toBe('unavailable');
  });

  it('starts nothing and publishes nothing once closed', async () => {
    const t = manualTime();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const courts = source('courts', async () => {
      await gate;
      return ok(['TRIB']);
    });
    const elections = source('elections', ['ro:local:2024']);
    const { store } = storeWith([courts, elections], guards(), t);
    store.start();
    await t.advance(0);
    store.close();
    release();
    await store.settled();
    expect(store.read('courts')?.kind).toBe('unavailable');
    expect(elections.calls).toBe(0);
  });
});

describe('sitemap snapshot: the queue', () => {
  it('runs one build at a time across all types', async () => {
    const t = manualTime();
    let running = 0;
    let most = 0;
    const slowSource = (type: SitemapTypeName) =>
      source(type, async () => {
        running += 1;
        most = Math.max(most, running);
        await Promise.resolve();
        await Promise.resolve();
        running -= 1;
        return ok([]);
      });
    const { store } = storeWith(
      [slowSource('courts'), slowSource('elections'), slowSource('ins-datasets')],
      guards(),
      t
    );
    store.start();
    await t.advance(0);
    await store.settled();
    expect(most).toBe(1);
    expect(store.index().kind).toBe('ready');
  });

  it('joins a request for a type already building or waiting, into its one build', async () => {
    const t = manualTime();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const courts = source('courts', async () => {
      await gate;
      return ok(['TRIB']);
    });
    const elections = source('elections', ['ro:local:2024']);
    const { store } = storeWith([courts, elections], guards(), t);
    store.start();
    await t.advance(0);
    // courts is building, elections waits behind it: requests add nothing.
    store.read('courts');
    store.read('elections');
    store.index();
    store.index();
    release();
    await store.settled();
    expect(courts.calls).toBe(1);
    expect(elections.calls).toBe(1);
    expect(store.index().kind).toBe('ready');
  });

  it('does not let a request jump the start stagger', async () => {
    const t = manualTime();
    const courts = source('courts', ['TRIB']);
    const { store } = storeWith([courts], guards(), t, { startStaggerMaxMs: 60_000 });
    store.start();
    expect(store.read('courts')?.kind).toBe('unavailable');
    expect(store.index().kind).toBe('unavailable');
    await t.advance(0);
    expect(courts.calls).toBe(0);
    await t.advance(60_000);
    expect(courts.calls).toBe(1);
  });

  it('has a new pod build within seconds: its startup probe waits for the lists', async () => {
    const t = manualTime();
    const courts = source('courts', ['TRIB']);
    const { startStaggerMaxMs } = SITEMAP_STORE_DEFAULTS;
    const { store } = storeWith([courts], guards(), t, { startStaggerMaxMs }, (max) => max);
    store.start();
    await t.advance(10_000);
    expect(store.index().kind).toBe('ready');
  });

  it('waits for the stagger before the first build of a pod', async () => {
    const t = manualTime();
    const courts = source('courts', ['TRIB']);
    const { store } = storeWith([courts], guards(), t, { startStaggerMaxMs: 90_000 });
    store.start();
    await t.advance(44_000);
    expect(courts.calls).toBe(0);
    await t.advance(2_000);
    expect(courts.calls).toBe(1);
  });
});

describe('sitemap snapshot: freshness, refresh and retry', () => {
  it('refreshes before expiry and keeps serving the current list until the new one is published', async () => {
    const t = manualTime();
    let keys = ['TRIB'];
    const courts = source('courts', async () => ok(keys));
    const { store } = storeWith([courts], guards(), t, {}, () => 0);
    store.start();
    await t.advance(0);
    keys = ['CA12', 'TRIB'];
    await t.advance(20 * HOUR - 1);
    expect(courts.calls).toBe(1);
    const before = store.read('courts');
    expect(before?.kind === 'ready' ? before.snapshot.keys : null).toEqual(['TRIB']);
    await t.advance(1);
    expect(courts.calls).toBe(2);
    const after = store.read('courts');
    expect(after?.kind === 'ready' ? after.snapshot.keys : null).toEqual(['CA12', 'TRIB']);
  });

  it('never serves a list past 24 hours from the start of its build', async () => {
    const t = manualTime();
    let fail = false;
    const courts = source('courts', async () =>
      fail ? err(serviceUnavailable('down')) : ok(['TRIB'])
    );
    const { store } = storeWith([courts], guards(), t, {}, () => 0);
    store.start();
    await t.advance(0);
    fail = true;
    await t.advance(24 * HOUR - 1);
    expect(store.read('courts')?.kind).toBe('ready');
    await t.advance(1);
    expect(store.read('courts')?.kind).toBe('unavailable');
  });

  it('retries a failed build three times, about 1, 5 and 15 minutes apart, then on request after 15 minutes', async () => {
    const t = manualTime();
    const courts = source('courts', async () => err(serviceUnavailable('down')));
    // The middle draw: the jitter adds nothing.
    const { store } = storeWith([courts], guards(), t);
    store.start();
    await t.advance(0);
    expect(courts.calls).toBe(1);
    await t.advance(MINUTE);
    expect(courts.calls).toBe(2);
    await t.advance(5 * MINUTE);
    expect(courts.calls).toBe(3);
    await t.advance(15 * MINUTE);
    expect(courts.calls).toBe(4);
    await t.advance(HOUR);
    expect(courts.calls).toBe(4);
    // Retries spent: a request schedules one attempt, at most one per 15 minutes.
    store.read('courts');
    await t.advance(0);
    expect(courts.calls).toBe(5);
    store.read('courts');
    await t.advance(0);
    expect(courts.calls).toBe(5);
    await t.advance(15 * MINUTE);
    store.index();
    await t.advance(0);
    expect(courts.calls).toBe(6);
  });

  it('rebuilds on request a list past its refresh age whose refresh retries are spent', async () => {
    const t = manualTime();
    let fail = false;
    const courts = source('courts', async () =>
      fail ? err(serviceUnavailable('down')) : ok(['TRIB'])
    );
    const { store } = storeWith([courts], guards(), t, {}, () => 0);
    store.start();
    await t.advance(0);
    fail = true;
    // The refresh at 20 hours and its three retries (48 s, 4 min, 12 min with this draw) fail.
    await t.advance(20 * HOUR + 17 * MINUTE);
    expect(courts.calls).toBe(5);
    fail = false;
    await t.advance(15 * MINUTE);
    expect(courts.calls).toBe(5);
    // The list still serves, and the request schedules its rebuild.
    expect(store.read('courts')?.kind).toBe('ready');
    await t.advance(0);
    expect(courts.calls).toBe(6);
    const read = store.read('courts');
    expect(read?.kind === 'ready' ? read.snapshot.builtAt : 0).toBeGreaterThan(t.now() - MINUTE);
  });

  it('answers the cooldown as the retry time once the retries are spent', async () => {
    const t = manualTime();
    const courts = source('courts', async () => err(serviceUnavailable('down')));
    const { store } = storeWith([courts], guards(), t);
    store.start();
    await t.advance(MINUTE + 5 * MINUTE + 15 * MINUTE);
    expect(courts.calls).toBe(4);
    await t.advance(MINUTE);
    const read = store.read('courts');
    // 14 minutes of cooldown left, plus the minute a build is given.
    expect(read?.kind === 'unavailable' ? read.retryAfterSeconds : 0).toBe(14 * 60 + 60);
  });

  it('jitters a retry by at most a fifth of its delay', async () => {
    const t = manualTime();
    const courts = source('courts', async () => err(serviceUnavailable('down')));
    const { store } = storeWith([courts], guards(), t, {}, () => 0);
    store.start();
    await t.advance(0);
    await t.advance(48_000 - 1);
    expect(courts.calls).toBe(1);
    await t.advance(1);
    expect(courts.calls).toBe(2);
  });

  it('answers a retry time while a type is unavailable', async () => {
    const t = manualTime();
    const courts = source('courts', async () => err(serviceUnavailable('down')));
    const { store } = storeWith([courts], guards(), t);
    store.start();
    await t.advance(0);
    const read = store.read('courts');
    expect(read?.kind).toBe('unavailable');
    if (read?.kind !== 'unavailable') return;
    expect(read.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(read.retryAfterSeconds).toBeLessThanOrEqual(60);
  });
});

describe('sitemap snapshot: the index', () => {
  it('answers only when every enabled type is fresh, and a ready type serves on its own', async () => {
    const t = manualTime();
    const { store } = storeWith(
      [
        source('courts', ['TRIB']),
        source('elections', async () => err(serviceUnavailable('down'))),
      ],
      guards(),
      t
    );
    expect(store.index().kind).toBe('unavailable');
    store.start();
    await t.advance(0);
    expect(store.read('courts')?.kind).toBe('ready');
    expect(store.index().kind).toBe('unavailable');
  });

  it('lists the enabled types in the fixed order, with their parts, totals and earliest expiry', async () => {
    const t = manualTime();
    const { store } = storeWith(
      [source('elections', ['ro:local:2024']), source('courts', ['TRIB', 'CA12'])],
      guards(),
      t
    );
    store.start();
    await t.advance(0);
    const index = store.index();
    expect(index.kind).toBe('ready');
    if (index.kind !== 'ready') return;
    expect(index.entries).toEqual([
      { type: 'courts', parts: 1, total: 2 },
      { type: 'elections', parts: 1, total: 1 },
    ]);
    const courts = store.read('courts');
    const elections = store.read('elections');
    if (courts?.kind !== 'ready' || elections?.kind !== 'ready') throw new Error('not ready');
    expect(index.expiresAt).toBe(Math.min(courts.snapshot.expiresAt, elections.snapshot.expiresAt));
  });

  it('answers an empty index when no type is enabled', () => {
    const t = manualTime();
    const { store } = storeWith([], guards(), t);
    const index = store.index();
    expect(index.kind === 'ready' ? index.entries : null).toEqual([]);
  });

  it('knows no type that has no source', () => {
    const t = manualTime();
    const { store } = storeWith([source('courts', ['TRIB'])], guards(), t);
    expect(store.read('elections')).toBeNull();
  });
});

describe('sitemap snapshot: the logs', () => {
  it('log counts and causes per build attempt, and never a key', async () => {
    const t = manualTime();
    const g = guards({
      allowed: () => new Set(['9921005', '9921001']),
      persons: personsAmong(['9921001']),
    });
    const { store, lines } = storeWith(
      [source('entities', ['9921005', '9921001', '9921004', '99210050012'])],
      g,
      t
    );
    store.start();
    await t.advance(0);
    const text = JSON.stringify(lines);
    for (const key of ['9921005', '9921001', '9921004', '99210050012']) {
      expect(text).not.toContain(key);
    }
    expect(lines).toContainEqual(
      expect.objectContaining({
        type: 'entities',
        outcome: 'published',
        candidates: 4,
        droppedLongRun: 1,
        droppedDirectory: 1,
        droppedPerson: 1,
        rows: 1,
        finalLongRun: 0,
        finalPersons: 0,
      })
    );
  });
});
