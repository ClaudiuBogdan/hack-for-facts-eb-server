import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import {
  compareParliamentGroups,
  type RecordedDivision,
} from '@/modules/parliament/core/group-comparison.js';
import { makeParliamentMcpTools } from '@/modules/parliament/shell/mcp/tools.js';
import { makeParliamentRepo } from '@/modules/parliament/shell/repo/parliament-repo.js';
import { serviceUnavailable } from '@/modules/shared/index.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';
import cases from '../../fixtures/mcp-eval/group-comparison.json' with { type: 'json' };

import type { ParliamentRepo } from '@/modules/parliament/core/ports.js';
import type { ParliamentVoteGroupBreakdown } from '@/modules/parliament/core/types.js';

const query = {
  groups: ['Alfa', 'Delta'],
  chamber: 'camera_deputatilor',
  from: '2025-11-03',
  to: '2025-11-13',
};
const count = (
  groupName: string,
  pentru: number,
  impotriva: number,
  other: Partial<ParliamentVoteGroupBreakdown> = {}
) => ({
  groupName,
  pentru,
  impotriva,
  abtinere: 0,
  nuAVotat: 0,
  conflicting: 0,
  unknown: 0,
  ...other,
});
const alpha = count('Alfa', 4, 0);
const delta = count('Delta', 0, 4);
const vote = (key: number, ...positions: ParliamentVoteGroupBreakdown[]): RecordedDivision => ({
  voteKey: `cdep:${String(key)}`,
  day: query.from,
  tallyMismatch: false,
  unattributed: 0,
  unattributedConflict: false,
  positions,
});
const compare = async (votes: RecordedDivision[]) => {
  const result = await compareParliamentGroups(
    { comparisonDivisions: async () => ok(votes) },
    query
  );
  if (result.isErr()) throw new Error(result.error.message);
  return result.value;
};

describe('parliamentary groups on the same recorded divisions', () => {
  it('keeps within-group cohesion distinct from alignment and caps examples only', async () => {
    const result = await compare(Array.from({ length: 10 }, (_, i) => vote(i, alpha, delta)));
    expect(result).toMatchObject({
      publicDivisions: 10,
      comparable: 10,
      same: 0,
      opposite: 10,
      samePercent: '0.00',
      examplesOnly: true,
    });
    expect(result.examples.map((v) => v.voteKey)).toEqual(['cdep:0', 'cdep:1']);
  });
  it('counts each division once, without weighting by number of ballots', async () => {
    const result = await compare([
      vote(1, alpha, count('Delta', 3, 1)),
      vote(2, alpha, count('Delta', 0, 100)),
      vote(3, alpha, delta),
    ]);
    expect(result).toMatchObject({
      samePercent: '33.33',
      opposite: 2,
      same: 1,
      examplesOnly: false,
    });
  });
  it('gives each exclusion one reason and keeps an undefined rate distinct from zero', async () => {
    const votes = [
      { ...vote(1), tallyMismatch: true },
      vote(2, alpha, count('delta', 3, 0)),
      vote(3, alpha, count('Delta', 2, 1, { conflicting: 1 })),
      vote(4, alpha, count('Delta', 3, 0, { unknown: 1 })),
      vote(5, alpha, count('Delta', 1, 0, { abtinere: 40 })),
      vote(6, alpha, count('Delta', 3, 0, { nuAVotat: 4 })),
      vote(7, alpha, count('Delta', 3, 3)),
      vote(8, alpha, count('Delta', 3, 1, { nuAVotat: 3 })),
    ];
    expect(await compare(votes)).toMatchObject({
      publicDivisions: 8,
      comparable: 0,
      samePercent: null,
      excluded: { tallyMismatch: 1, missingGroup: 1, unresolved: 2, tie: 2, noDirection: 2 },
      examples: [],
    });
    expect(await compare([])).toMatchObject({ publicDivisions: 0, samePercent: null });
  });
  it('refuses a lead that public positions without one attributable group could overturn', async () => {
    const held = await compare([
      { ...vote(1, count('Alfa', 1, 0), count('Delta', 10, 0)), unattributed: 10 },
    ]);
    expect(held).toMatchObject({
      comparable: 0,
      samePercent: null,
      excluded: { uncertainAttribution: 1 },
    });
    const stable = await compare([{ ...vote(1, alpha, delta), unattributed: 3 }]);
    expect(stable).toMatchObject({ comparable: 1, opposite: 1 });
    const tied = await compare([{ ...vote(1, alpha, delta), unattributed: 4 }]);
    expect(tied.comparable).toBe(0);
    const conflict = await compare([
      { ...vote(1, alpha, delta), unattributed: 1, unattributedConflict: true },
    ]);
    expect(conflict.excluded.unresolved).toBe(1);
  });

  it('uses a strict lead over all choices, without requiring an absolute majority', async () => {
    const result = await compare([
      vote(1, count('Alfa', 4, 3, { abtinere: 3, nuAVotat: 2 }), count('Delta', 1, 0)),
    ]);
    expect(result.samePercent).toBe('100.00');
  });
  it('refuses invalid groups and dates before reading, and preserves dependency failures', async () => {
    let reads = 0;
    const repo = {
      comparisonDivisions: async () => {
        reads++;
        return err(serviceUnavailable('unavailable'));
      },
    };
    for (const input of [
      { groups: ['Alfa', ' Alfa '] },
      { groups: ['Alfa'] },
      { groups: ['Alfa', ''] },
      { from: '2025-02-29' },
      { to: '2025-01-01' },
      { chamber: 'other' },
    ]) {
      expect(await compareParliamentGroups(repo, { ...query, ...input })).toMatchObject({
        error: { type: 'InvalidInput' },
      });
    }
    expect(reads).toBe(0);
    expect(await compareParliamentGroups(repo, query)).toMatchObject({
      error: { type: 'ServiceUnavailable' },
    });
  });
  it('bounds public positions by selected division keys in one read-only snapshot', async () => {
    const captures: CapturedQuery[] = [];
    const settings: unknown[] = [];
    const db = makeCapturingDb(captures, {
      onBeginTransaction: (s) => settings.push(s),
      respond: (s) =>
        s.includes('vote_positions')
          ? []
          : [{ vote_key: 'cdep:721', day: query.from, mismatch: false }],
    });
    try {
      const result = await compareParliamentGroups(makeParliamentRepo(db), query);
      expect(result).toMatchObject({
        value: { publicDivisions: 1, comparable: 0, excluded: { missingGroup: 1 } },
      });
      expect(settings).toEqual([{ accessMode: 'read only', isolationLevel: 'repeatable read' }]);
      expect(captures).toHaveLength(2);
      const [window, rows] = captures;
      expect(window?.parameters).toEqual(
        expect.arrayContaining([query.from, query.to, query.chamber, 'public', 501])
      );
      expect(rows?.parameters).toEqual(
        expect.arrayContaining([['cdep:721'], ...query.groups, 'public'])
      );
      expect(rows?.sql).toContain('group_name_variant_count');
      expect(rows?.sql).toContain('is_current');
      expect(rows?.sql).toContain('inner join "parliament"."vote_observations"');
      expect(rows?.sql).toContain('"vp"."privacy_class"');
      expect(rows?.sql).toContain('"vo"."privacy_class"');
      expect(rows?.sql).toContain('representative_observation_key');
      expect(rows?.sql).not.toContain('member_name');
    } finally {
      await db.destroy();
    }
  });
  it('rejects overflow before looking at any ballot records', async () => {
    const calls: CapturedQuery[] = [];
    const db = makeCapturingDb(calls, {
      respond: () => Array.from({ length: 501 }, (_, n) => ({ vote_key: String(n) })),
    });
    try {
      expect(await compareParliamentGroups(makeParliamentRepo(db), query)).toMatchObject({
        error: { type: 'InvalidInput' },
      });
      expect(calls).toHaveLength(1);
    } finally {
      await db.destroy();
    }
  });

  it.each(cases)(
    'replays the bilingual $id exercise with the recorded group labels',
    async ({ args, expect: expected }) => {
      const choices = [
        'yyyn/nnny',
        'yyyn/yyyn',
        'nnny/nnny',
        'nnyy/yyyn',
        'aaay/yyyn',
        'ooyn/yyyn',
        'yyyn/yyyn',
        'nnny/yyyn',
        'yyyn',
        'ynna/yyno',
      ];
      const rows = choices.map((pair, i) => {
        const positions = pair.split('/').map((votes, j) => {
          const tally = (letter: string) => votes.split(letter).length - 1;
          return count(j === 0 ? 'Alfa' : 'Delta', tally('y'), tally('n'), {
            abtinere: tally('a'),
            nuAVotat: tally('o'),
          });
        });
        return {
          ...vote(721 + i, ...positions),
          day: '2025-11-' + String(i + 3).padStart(2, '0'),
          tallyMismatch: i === 6,
        };
      });
      const data = await compareParliamentGroups(
        {
          comparisonDivisions: async ({ from, to }) =>
            ok(rows.filter((d) => d.day >= from && d.day <= to)),
        },
        args
      );
      expect(data).toMatchObject({ value: expected });
    }
  );

  it('explains only flagged tallies without changing the denominator or inventing a group error', async () => {
    const rows = [{ ...vote(1, alpha, delta), tallyMismatch: true }];
    const repo = { comparisonDivisions: async () => ok(rows) } as Pick<
      ParliamentRepo,
      'comparisonDivisions'
    >;
    const tool = makeParliamentMcpTools({
      repo: repo as ParliamentRepo,
      meili: null,
      clientBaseUrl: 'https://fixture.invalid',
    }).find((t) => t.name === 'compare_parliament_groups')!;
    const flagged = await tool.handler(query);
    expect(flagged).toMatchObject({
      item: { comparable: 0, samePercent: null, excluded: { tallyMismatch: 1 } },
      meta: {
        tallyMismatch: expect.stringContaining(
          'official count disagrees with the recorded individual votes'
        ),
      },
    });
    expect(flagged.meta?.['tallyMismatch']).toContain('does not compare group subtotals');
    expect(flagged.meta?.['tallyMismatch']).toContain('excluded for a tally mismatch');
    rows.push(vote(2, alpha, delta));
    const mixed = await tool.handler(query);
    expect(mixed.item).toMatchObject({ comparable: 1, samePercent: '0.00', opposite: 1 });
    expect(mixed.meta).toHaveProperty('tallyMismatch');
    rows.shift();
    const clear = await tool.handler(query);
    expect(clear.meta).not.toHaveProperty('tallyMismatch');
    expect(clear.item).toMatchObject({
      comparable: 1,
      samePercent: '0.00',
      excluded: { tallyMismatch: 0 },
    });
  });

  it('links the first exclusion even when no division qualified', async () => {
    const repo = { comparisonDivisions: async () => ok([vote(9, alpha)]) } as Pick<
      ParliamentRepo,
      'comparisonDivisions'
    >;
    const tool = makeParliamentMcpTools({
      repo: repo as ParliamentRepo,
      meili: null,
      clientBaseUrl: 'https://fixture.invalid',
    }).find((t) => t.name === 'compare_parliament_groups');
    const result = await tool?.handler(query);
    expect(result?.meta).not.toHaveProperty('tallyMismatch');
    expect(result).toMatchObject({
      ok: true,
      item: { samePercent: null, firstExcluded: { voteKey: 'cdep:9', reason: 'missingGroup' } },
      link: 'https://fixture.invalid/parlament/voturi/camera/cdep%3A9',
      items: [],
    });
  });

  it('links the individual roll calls and rejects silently broadened filters', async () => {
    const repo = { comparisonDivisions: async () => ok([vote(7, alpha, delta)]) } as Pick<
      ParliamentRepo,
      'comparisonDivisions'
    >;
    const tool = makeParliamentMcpTools({
      repo: repo as ParliamentRepo,
      meili: null,
      clientBaseUrl: 'https://fixture.invalid',
    }).find((t) => t.name === 'compare_parliament_groups');
    expect(await tool?.handler(query)).toMatchObject({
      ok: true,
      item: { opposite: 1 },
      items: [{ link: 'https://fixture.invalid/parlament/voturi/camera/cdep%3A7' }],
    });
    expect(await tool?.handler({ ...query, year: 2024 })).toMatchObject({ ok: false });
  });
});
