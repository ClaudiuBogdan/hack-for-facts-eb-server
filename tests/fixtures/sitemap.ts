/**
 * Fakes for the sitemap key lists: a clock and timers moved by hand, a candidate source, the
 * guards (the directory rule, the natural-person-form function, the name markers and the page
 * names) over fixed sets, and the identity read behind the organization label.
 */
import { err, ok, type Result } from 'neverthrow';

import { databaseError, type ApiError } from '@/modules/shared/core/errors.js';

import type { IdentityRepo } from '@/modules/shared/core/ports.js';
import type { SitemapListSource, SitemapTypeName } from '@/modules/shared/core/sitemap.js';
import type { Organization } from '@/modules/shared/core/types.js';
import type {
  SitemapGuards,
  SitemapTimers,
} from '@/modules/shared/shell/sitemap/snapshot-store.js';

export interface ManualTime {
  readonly now: () => number;
  readonly move: (ms: number) => void;
  readonly advance: (ms: number) => Promise<void>;
  readonly timers: SitemapTimers;
}

/** A clock and timers moved by hand: a timer runs when the clock passes its time. */
export const manualTime = (start = 1_800_000_000_000): ManualTime => {
  let now = start;
  let next = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  /**
   * Let every promise already started run to its end (real event-loop turns, not the clock): the
   * work over a list of several pieces takes a turn for each.
   */
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 40; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  return {
    now: () => now,
    move: (ms) => {
      now += ms;
    },
    advance: async (ms) => {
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
        await flush();
      }
      now = until;
      await flush();
    },
    timers: {
      set: (run, ms) => {
        next += 1;
        timers.set(next, { at: now + ms, run });
        return next;
      },
      clear: (handle) => {
        timers.delete(handle as number);
      },
    },
  };
};

export const fakeSitemapSource = (
  type: SitemapTypeName,
  keys: readonly unknown[] | (() => Promise<Result<readonly unknown[], ApiError>>)
): SitemapListSource => ({
  type,
  listKeys: async () => (typeof keys === 'function' ? keys() : ok(keys)),
});

/**
 * Every code passes the directory rule; the function gives the `persons` among those asked, the
 * name markers the `marked` and the page names the `unnamed` among those asked.
 */
export const fakeSitemapGuards = (
  persons: readonly string[] = [],
  marked: readonly string[] = [],
  unnamed: readonly string[] = []
): SitemapGuards => ({
  directoryAllowed: async (_spec, codes) => ok(new Set(codes)),
  personCodes: async (codes) => ok(new Set(codes.filter((c) => persons.includes(c)))),
  nameMarked: async (codes) => ok(new Set(codes.filter((c) => marked.includes(c)))),
  unnamed: async (codes) => ok(new Set(codes.filter((c) => unnamed.includes(c)))),
});

/** A directory row named `name`, for the identity read behind the organization label. */
const organizationNamed = (cui: string, name: string): Organization => ({
  orgId: '1',
  cui,
  registrationNumber: null,
  kind: 'company',
  name,
  normalizedName: null,
  countyName: null,
  localityName: null,
  sirutaCode: null,
  firstSeenSource: 'test',
  attrs: {},
});

/**
 * The identity read behind the organization label (`findManyByCui`): `names` gives each code's
 * directory name, and a code not in it has no row. Each call's codes are kept; `failing` fails
 * every call.
 */
export const namingIdentity = (
  names: Readonly<Record<string, string>>,
  failing = false
): Pick<IdentityRepo, 'findManyByCui'> & { calls: string[][] } => {
  const calls: string[][] = [];
  return {
    calls,
    findManyByCui: async (cuis) => {
      calls.push([...cuis]);
      if (failing) return err(databaseError('findManyByCui failed'));
      const rows = new Map<string, Organization>();
      for (const cui of cuis) {
        const name = names[cui];
        if (name !== undefined) rows.set(cui, organizationNamed(cui, name));
      }
      return ok(rows);
    },
  };
};

/**
 * An invented company code: `base` followed by a check digit that is WRONG for it (the company
 * check: weights 7,5,3,2,1,7,5,3,2 right-aligned, sum times 10 modulo 11, 10 read as 0).
 */
export const inventedCode = (base: number): string => {
  const digits = String(base);
  const key = '753217532'.slice(-digits.length);
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) sum += Number(digits[i]) * Number(key[i]);
  const control = (sum * 10) % 11 === 10 ? 0 : (sum * 10) % 11;
  return `${digits}${String((control + 1) % 10)}`;
};
