/**
 * `parliamentPerson` reads the person only. Mandates, group periods and career totals are read by
 * their own fields, when a request names them: the totals walk every ballot of a career, and most
 * requests do not ask for them.
 */
import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { makeParliamentResolvers } from '@/modules/parliament/shell/graphql/resolvers.js';
import { databaseError, type ApiError } from '@/modules/shared/index.js';

import type { ParliamentRepo } from '@/modules/parliament/core/ports.js';
import type {
  ParliamentActivityCounts,
  ParliamentGroupInterval,
  ParliamentMember,
  ParliamentPerson,
} from '@/modules/parliament/core/types.js';

const okp = <T>(value: T): Promise<Result<T, ApiError>> => Promise.resolve(ok(value));

/** Every method throws unless overridden: a read nobody asked for fails loudly. */
const makeRepo = (over: Partial<ParliamentRepo>): ParliamentRepo =>
  new Proxy({} as ParliamentRepo, {
    get: (_target, name: string) =>
      over[name as keyof ParliamentRepo] ??
      ((): never => {
        throw new Error(`unexpected repo call: ${name}`);
      }),
  });

const PERSON = {
  personId: '4242',
  canonicalName: 'Synthetic Person',
  normalizedName: 'synthetic person',
} as ParliamentPerson;

const mandate = (mandateKey: string): ParliamentMember => ({ mandateKey }) as ParliamentMember;

const counts = (
  votes: number,
  initiatives: number,
  speeches: number
): ParliamentActivityCounts => ({
  votes,
  initiatives,
  speeches,
  controlItems: 900,
  declarations: 900,
});

type FieldResolver = (parent: unknown, args: unknown) => Promise<unknown>;
const resolve = (repo: ParliamentRepo, type: string, field: string): FieldResolver => {
  const resolvers = makeParliamentResolvers({
    repo,
    meili: null,
    legalActLoader: undefined,
    searchEngineUp: false,
    isApiKeyAuthorized: () => false,
  }) as Record<string, Record<string, FieldResolver>>;
  const found = resolvers[type]?.[field];
  if (found === undefined) throw new Error(`no resolver ${type}.${field}`);
  return found;
};

describe('parliamentPerson', () => {
  it('reads the person and nothing else', async () => {
    const findPerson = vi.fn(() => okp<ParliamentPerson | null>(PERSON));
    const repo = makeRepo({ findPerson });
    expect(await resolve(repo, 'Query', 'parliamentPerson')(null, { personId: '4242' })).toEqual(
      PERSON
    );
    expect(findPerson).toHaveBeenCalledExactlyOnceWith('4242');
  });

  it('is null for an unknown person', async () => {
    const repo = makeRepo({ findPerson: () => okp<ParliamentPerson | null>(null) });
    expect(await resolve(repo, 'Query', 'parliamentPerson')(null, { personId: '1' })).toBeNull();
  });
});

describe('ParliamentPerson fields', () => {
  it('reads mandates and group periods each on their own', async () => {
    const mandates = makeRepo({ listPersonMandates: () => okp([mandate('a')]) });
    expect(await resolve(mandates, 'ParliamentPerson', 'mandates')(PERSON, {})).toEqual([
      mandate('a'),
    ]);
    const period = { groupId: 'g' } as ParliamentGroupInterval;
    const periods = makeRepo({ listGroupIntervalsForPerson: () => okp([period]) });
    expect(await resolve(periods, 'ParliamentPerson', 'groupIntervals')(PERSON, {})).toEqual([
      period,
    ]);
  });

  it('sums the career totals over the mandates', async () => {
    const byMandate: Readonly<Record<string, ParliamentActivityCounts>> = {
      a: counts(10, 2, 0),
      b: counts(0, 1, 5),
    };
    const repo = makeRepo({
      listPersonMandates: () => okp([mandate('a'), mandate('b')]),
      memberActivityCounts: (key) => okp(byMandate[key] ?? counts(0, 0, 0)),
    });
    expect(await resolve(repo, 'ParliamentPerson', 'careerTotals')(PERSON, {})).toEqual({
      mandates: 2,
      votes: 10,
      initiatives: 3,
      speeches: 5,
    });
  });

  it('is zero without a mandate, and an error when a count fails', async () => {
    const none = makeRepo({ listPersonMandates: () => okp([]) });
    expect(await resolve(none, 'ParliamentPerson', 'careerTotals')(PERSON, {})).toEqual({
      mandates: 0,
      votes: 0,
      initiatives: 0,
      speeches: 0,
    });
    const failing = makeRepo({
      listPersonMandates: () => okp([mandate('a')]),
      memberActivityCounts: () => Promise.resolve(err(databaseError('count failed'))),
    });
    await expect(resolve(failing, 'ParliamentPerson', 'careerTotals')(PERSON, {})).rejects.toThrow(
      'count failed'
    );
  });
});
