import { describe, expect, it } from 'vitest';

import { makeParliamentRepo } from '@/modules/parliament/shell/repo/parliament-repo.js';

import { makeCapturingDb } from '../../fixtures/capturing-db.js';

interface Captured {
  readonly sql: string;
  readonly parameters: readonly unknown[];
}

const flat = (value: string): string => value.replace(/\s+/gu, ' ').trim();

describe('canonical vote-position SQL', () => {
  it('serves one current logical position and its lossless observation metadata', async () => {
    const captured: Captured[] = [];
    const repo = makeParliamentRepo(makeCapturingDb(captured));

    const result = await repo.listVoteRecords('senat:1', { first: 20 });
    expect(result.isOk()).toBe(true);

    const query = flat(captured[0]?.sql ?? '');
    expect(query).toContain('"vo"."vote_key" = "vp"."vote_key"');
    expect(query).toContain('"vo"."privacy_class" =');
    expect(captured[0]?.parameters).toContain('public');
    expect(query).toContain('from "parliament"."vote_positions" as "vp"');
    expect(query).toContain('"vp"."is_current" = true');
    expect(query).toContain('"vp"."position_status"');
    expect(query).toContain('"vp"."observed_choices"');
    expect(query).toContain('"vp"."group_name_variant_count"');
    expect(query).not.toContain('vote_records');
  });

  it('reports conflicts and unknowns outside every effective-choice bucket', async () => {
    const captured: Captured[] = [];
    const repo = makeParliamentRepo(makeCapturingDb(captured));

    const result = await repo.voteGroupBreakdown('senat:1');
    expect(result.isOk()).toBe(true);

    const query = flat(captured[0]?.sql ?? '');
    expect(query).toContain('"vo"."vote_key" = "vp"."vote_key"');
    expect(query).toContain('"vo"."privacy_class" =');
    expect(captured[0]?.parameters).toContain('public');
    expect(query).toContain('"vp"."position_status" = \'confirmed\'');
    expect(query).toContain("vp.position_status = 'conflicting_choice'");
    expect(query).toContain("vp.position_status in ('unknown_marker', 'identity_conflict')");
    expect(query).toContain("vp.effective_choice = 'nu_a_votat'");
    expect(query).toContain('"vp"."group_name_variant_count" =');
  });

  it('applies member choice filters only to an effective canonical choice', async () => {
    const captured: Captured[] = [];
    const repo = makeParliamentRepo(makeCapturingDb(captured));

    const result = await repo.listMemberVotes(
      'senat:2024:1',
      { first: 20 },
      { choice: { in: ['pentru'] } }
    );
    expect(result.isOk()).toBe(true);

    const query = flat(captured[0]?.sql ?? '');
    expect(query).toContain('"vo"."vote_key" = "vp"."vote_key"');
    expect(query).toContain('"vo"."privacy_class" =');
    expect(captured[0]?.parameters).toContain('public');
    expect(query).toContain('"vp"."effective_choice" in');
    expect(query).toContain('"vp"."is_current" = true');
    expect(query).not.toContain('"vo"."choice"');
  });

  it('keeps participation shares separate from the pooled for/against index', async () => {
    const common = {
      abtinere: '0',
      nu_a_votat: '0',
      conflicting: '0',
      unknown: '0',
      vote_count: '1',
    };
    const db = makeCapturingDb([], {
      respond: () => [
        { ...common, group_name: 'A', pentru: '1', impotriva: '0', nu_a_votat: '99' },
        { ...common, group_name: 'B', pentru: '0', impotriva: '0', abtinere: '8' },
        { ...common, group_name: 'C', pentru: '8', impotriva: '8', vote_count: '2' },
      ],
    });
    const result = await makeParliamentRepo(db).cohesionForVoteKeys(['senat:1', 'senat:2']);
    expect(result._unsafeUnwrap()).toMatchObject([
      { groupName: 'A', forPct: 1, absentPct: 99, cohesionIndex: 1 },
      { groupName: 'B', abstainPct: 100, cohesionIndex: null },
      { groupName: 'C', voteCount: 2, forPct: 50, againstPct: 50, cohesionIndex: 0 },
    ]);
  });

  it('keeps zero distinct from null even when all six displayed shares coincide', async () => {
    const common = { abtinere: '0', conflicting: '0', unknown: '0', vote_count: '500' };
    const db = makeCapturingDb([], {
      respond: () => [
        { ...common, group_name: 'A', pentru: '1', impotriva: '1', nu_a_votat: '49998' },
        { ...common, group_name: 'B', pentru: '0', impotriva: '0', nu_a_votat: '50000' },
        { ...common, group_name: 'C', pentru: '6001', impotriva: '6000', nu_a_votat: '0' },
      ],
    });
    const keys = Array.from({ length: 500 }, (_, i) => `senat:${String(i)}`);
    const result = await makeParliamentRepo(db).cohesionForVoteKeys(keys);
    const shares = {
      forPct: 0,
      againstPct: 0,
      abstainPct: 0,
      absentPct: 100,
      conflictingPct: 0,
      unknownPct: 0,
      voteCount: 500,
    };
    expect(result._unsafeUnwrap()).toMatchObject([
      { ...shares, groupName: 'A', cohesionIndex: 0 },
      { ...shares, groupName: 'B', cohesionIndex: null },
      // Even the reported zero alone cannot prove exact equality of the raw counts.
      { groupName: 'C', forPct: 50, againstPct: 50, cohesionIndex: 0 },
    ]);
  });

  it('includes non-choice participation in cohesion percentages', async () => {
    const captured: Captured[] = [];
    const repo = makeParliamentRepo(makeCapturingDb(captured));

    const result = await repo.cohesionForVoteKeys(['senat:1']);
    expect(result.isOk()).toBe(true);

    const query = flat(captured[0]?.sql ?? '');
    expect(query).toContain('"vo"."vote_key" = "vp"."vote_key"');
    expect(query).toContain('"vo"."privacy_class" =');
    expect(captured[0]?.parameters).toContain('public');
    expect(query).toContain("vp.position_status = 'conflicting_choice'");
    expect(query).toContain("vp.position_status in ('unknown_marker', 'identity_conflict')");
    expect(query).toContain('count(distinct vp.vote_key)');
    expect(query).toContain('"vp"."group_name_variant_count" =');
  });
});
