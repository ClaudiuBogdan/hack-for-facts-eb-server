import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makeBudgetMcpTools } from '@/modules/budget/shell/mcp/tools.js';
import { makeBudgetRepo } from '@/modules/budget/shell/repo/budget-repo.js';
import { makeBudgetDiscoveryRepo } from '@/modules/budget/shell/repo/discovery-repo.js';
import {
  foldedPattern,
  maskPersonName,
  serviceUnavailable,
  type NaturalPersonFormRepo,
} from '@/modules/shared/index.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

const row = (cui: string, name = 'Liceul Delta') => ({
  cui,
  name,
  entity_type: 'school',
  is_uat: false,
});
const setup = (
  rows: readonly ReturnType<typeof row>[] = [],
  offline = false,
  hidden: string[] = ['870212']
) => {
  const calls: CapturedQuery[] = [];
  const checked: string[][] = [];
  const forms: NaturalPersonFormRepo = {
    naturalPersonCodes: async (codes) => {
      checked.push([...codes].filter((code): code is string => typeof code === 'string'));
      return offline ? err(serviceUnavailable('unavailable')) : ok(new Set(hidden));
    },
  };
  const db = makeCapturingDb(calls, {
    respond: (sql, params) => {
      const limit = params.at(-1);
      return [
        ...(sql.includes('limit $') && typeof limit === 'number' ? rows.slice(0, limit) : rows),
      ];
    },
  });
  const discovery = makeBudgetDiscoveryRepo(db, forms);
  return {
    calls,
    checked,
    tool: makeBudgetMcpTools({
      repo: makeBudgetRepo(db),
      discovery,
      clientBaseUrl: 'https://fixture.invalid',
    }).find((t) => t.name === 'resolve_budget_filter')!,
    lookup: (q: string, limit = 10) => discovery.resolve('entity', q, limit),
  };
};

describe('budget institution lookup', () => {
  it.each(['4305857', 'RO4305857', ' CUI: RO 4305857 ', 'C.I.F. 4305857'])(
    'matches %s by CUI with the ranking identity rule',
    async (q) => {
      const { lookup, calls, checked } = setup();
      expect((await lookup(q)).isOk()).toBe(true);
      const query = calls[0]!;
      expect(query.sql).toContain('e.cui = $');
      expect(query.sql).not.toContain('ilike');
      expect(query.sql).toContain('length("e"."cui") <= 10');
      expect(query.sql).toContain('"o"."privacy_class"');
      expect(query.parameters).toEqual(expect.arrayContaining(['public', '4305857']));
      expect(checked).toEqual([]);
    }
  );

  it.each(['Școala 1234', 'Scoala 1234', 'Şcoala 1234', 'S\u0326coala 1234'])(
    'keeps the number in the school name %s',
    async (q) => {
      const { lookup, calls } = setup();
      await lookup(q);
      expect(calls[0]?.parameters).toContain(foldedPattern('scoala 1234'));
      expect(calls[0]?.sql).toContain('normalize(e.name, NFC)');
      expect(calls[0]?.sql).not.toContain('e.cui = $');
    }
  );
  it('does not silently drop long suffixes or search every institution for combining marks', async () => {
    const { lookup, calls } = setup();
    await lookup('\u0300\u0301');
    expect(calls).toHaveLength(0);
    const q = 'A'.repeat(210) + 'z';
    await lookup(q);
    expect(calls[0]?.parameters).toContain('%' + q + '%');
  });
  it.each([1, 10])('checks both homonyms to decide ambiguity at limit %i', async (limit) => {
    const { lookup, checked } = setup([row('870201'), row('870202')]);
    const r = await lookup('Liceul Delta', limit);
    expect(r.isOk() && r.value.every((x) => x.ambiguous)).toBe(true);
    expect(checked).toEqual([['870201', '870202']]);
  });
  it('applies the shared name mask before returning the resolved label', async () => {
    const name = 'PFA EXEMPLAR FICTIV';
    const { lookup } = setup([row('870212', name)]);
    const r = await lookup('870212');
    expect(r.isOk() && r.value[0]?.label).toBe(maskPersonName(name) ?? '870212');
    expect(r.isOk() && r.value[0]?.label).not.toBe(name);
  });
  it('withholds the page if a required names check fails', async () => {
    const r = await setup([row('870201')], true).lookup('Liceul Delta');
    expect(r.isErr()).toBe(true);
  });
});

describe('public institution name discovery', () => {
  const secret = 'EXEMPLAR FABRICAT';
  const person = row('870212', secret);
  const school = row('870201', 'Școala Exemplară Delta');
  const second = row('870202', 'Școala Exemplară Sud');

  it.each([0, 1, 2, 26, 255, 256, 500])(
    'keeps the same visible results behind %i masked matches',
    async (size) => {
      const hidden = Array.from({ length: size }, (_, i) =>
        row(String(840000 + i), 'Exemplar ' + String(i))
      );
      const ids = hidden.map((r) => r.cui);
      for (const limit of [1, 2, 25]) {
        for (const publicRows of [[], [school], [school, second]]) {
          const { lookup } = setup([...hidden, ...publicRows], false, ids);
          const result = (await lookup('Exemplar', limit))._unsafeUnwrap();
          expect(result).toEqual(
            publicRows.slice(0, limit).map((r) => ({
              dim: 'entity',
              value: r.cui,
              label: r.name,
              hint: 'school',
              score: null,
              ambiguous: publicRows.length === 2,
            }))
          );
        }
      }
    }
  );

  it('does not repeat name queries or expose a match through the result, hint or ambiguity', async () => {
    const args = { dim: 'entity', q: secret };
    const hidden = await setup([person]).tool.handler(args);
    const absent = await setup().tool.handler(args);
    expect(hidden).toEqual(absent);
    expect(hidden).toMatchObject({ ok: true, items: [], query: { dim: 'entity' } });
    expect(JSON.stringify(hidden)).not.toContain(secret);
    const byId = await setup([person]).tool.handler({ ...args, q: 'RO870212' });
    expect(byId).toMatchObject({
      ok: true,
      items: [{ value: person.cui, label: maskPersonName(secret), ambiguous: false }],
    });
    expect(JSON.stringify(byId)).not.toContain(secret);
  });

  it('does not distinguish an absent name from a hidden one during a registry outage', async () => {
    const responses = await Promise.all(
      [[], [person], [school]].map((rows) =>
        setup(rows, true).tool.handler({ dim: 'entity', q: 'Exemplar' })
      )
    );
    expect(responses[0]).toMatchObject({ ok: false, errorCode: 'SERVICE_UNAVAILABLE' });
    expect(responses[1]).toEqual(responses[0]);
    expect(responses[2]).toEqual(responses[0]);
  });
});

describe('stored institution identifiers', () => {
  it('only exposes labels for codes that can be checked as stored', async () => {
    const malformed = [
      'RO880011',
      '0880011',
      ' 880011',
      '880011 ',
      '88.0011',
      '88-0011',
      '',
      '  ',
      '8800a11',
    ];
    const { lookup, checked } = setup([...malformed.map((cui) => row(cui)), row('870201')]);
    expect((await lookup('Liceul Delta'))._unsafeUnwrap()).toMatchObject([
      { value: '870201', ambiguous: false },
    ]);
    expect(checked).toEqual([['870201']]);
  });
  it('withholds partial results if checking the full selection fails', async () => {
    const names = [
      row('870201'),
      ...Array.from({ length: 500 }, (_, i) => row(String(840000 + i))),
    ];
    const calls: CapturedQuery[] = [];
    const db = makeCapturingDb(calls, {
      respond: (sql, params) => {
        const limit = params.at(-1);
        return sql.includes('limit $') && typeof limit === 'number' ? names.slice(0, limit) : names;
      },
    });
    let reads = 0;
    const discovery = makeBudgetDiscoveryRepo(db, {
      naturalPersonCodes: async (cs) => {
        reads++;
        return reads === 1
          ? ok(new Set([...cs].filter((c): c is string => typeof c === 'string' && c !== '870201')))
          : err(serviceUnavailable('unavailable'));
      },
    });
    const result = await discovery.resolve('entity', 'Liceul Delta', 1);
    expect(result.isErr()).toBe(true);
    expect(reads).toBe(2);
  });
});
