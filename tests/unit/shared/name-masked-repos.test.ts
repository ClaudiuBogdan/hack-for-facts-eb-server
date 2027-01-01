/**
 * Kernel — the identity and flows repositories as every caller gets them: a
 * name served for a natural-person code is masked, whatever read returned it.
 * In-memory repositories stand in for the SQL ones; the expectations are
 * written by hand.
 */
import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { serviceUnavailable, type ApiError } from '@/modules/shared/core/errors.js';
import {
  maskedFlowsRepo,
  maskedIdentityRepo,
  withMaskedNamePairs,
  withMaskedNames,
} from '@/modules/shared/core/name-masked-repos.js';

import type {
  FlowsRepo,
  IdentityRepo,
  NaturalPersonFormRepo,
} from '@/modules/shared/core/ports.js';
import type { Cui, MoneyFlow, Organization } from '@/modules/shared/core/types.js';

/** Synthetic: all fail the company check digit. */
const PERSON = '9921001' as Cui;
const COMPANY = '9921004' as Cui;
const ROOT = '9921005' as Cui;

const PERSON_NAME = 'TESTESCU FICTIV PFA';
const PERSON_MASKED = 'T*** F*** PFA';

/** A forms read that takes PERSON, and records what it was asked. */
const forms = (answer: 'ok' | 'fails' = 'ok') => {
  const asked: string[][] = [];
  const repo: NaturalPersonFormRepo = {
    naturalPersonCodes: async (cuis) => {
      const codes = [...cuis].filter((cui): cui is string => typeof cui === 'string');
      asked.push(codes);
      return answer === 'fails'
        ? err(serviceUnavailable('the registry forms of the served names could not be read'))
        : ok(new Set(codes.filter((cui) => cui === PERSON)));
    },
  };
  return { repo, asked };
};

const org = (cui: Cui | null, name: string, over: Partial<Organization> = {}): Organization => ({
  orgId: '7',
  cui,
  registrationNumber: null,
  kind: 'company',
  name,
  normalizedName: name.toLowerCase(),
  countyName: 'Cluj',
  localityName: null,
  sirutaCode: null,
  firstSeenSource: 'test',
  attrs: {},
  ...over,
});

const unused = (): never => {
  throw new Error('not part of this test');
};

const identity = (over: Partial<IdentityRepo>): IdentityRepo => ({
  findByCui: unused,
  findManyByCui: unused,
  findByOrgId: unused,
  getIdentifiers: unused,
  searchByName: unused,
  resolve: unused,
  territoryForCui: unused,
  ...over,
});

const flowsRepo = (over: Partial<FlowsRepo>): FlowsRepo => ({
  getFlowSummary: unused,
  getTopCounterparties: unused,
  getIncomingMoney: unused,
  listFlows: unused,
  getCounterpartyNetwork: unused,
  aggregateFlows: unused,
  ...over,
});

const KIND = 'direct_acquisition';

describe('withMaskedNames', () => {
  it('asks once for the codes of the page and maps the rows the answer takes', async () => {
    const f = forms();
    const rows: { cui: string | null; name: string | null }[] = [
      { cui: PERSON, name: PERSON_NAME },
      { cui: COMPANY, name: 'ALFA TEST SRL' },
      { cui: null, name: 'NO CODE NAME' },
    ];
    const served = (
      await withMaskedNames(
        f.repo,
        rows,
        (row) => [row.cui],
        (row, isPerson, mask) => (isPerson(row.cui) ? { ...row, name: mask(row.name) } : row)
      )
    )._unsafeUnwrap();
    expect(served).toEqual([
      { cui: PERSON, name: PERSON_MASKED },
      { cui: COMPANY, name: 'ALFA TEST SRL' },
      { cui: null, name: 'NO CODE NAME' },
    ]);
    expect(f.asked).toEqual([[PERSON, COMPANY]]);
  });

  it('serves nothing when the forms cannot be read', async () => {
    const result = await withMaskedNames(
      forms('fails').repo,
      [{ cui: PERSON, name: PERSON_NAME }],
      (row) => [row.cui],
      (row) => row
    );
    expect(result.isErr()).toBe(true);
  });

  it('reads nothing for rows without a code', async () => {
    const f = forms();
    const rows = [{ cui: null, name: 'NO CODE NAME' }];
    const served = await withMaskedNames(
      f.repo,
      rows,
      (row) => [row.cui],
      (row) => row
    );
    expect(served._unsafeUnwrap()).toEqual(rows);
    expect(f.asked).toEqual([]);
  });
});

describe('the identity repository every caller gets', () => {
  it('masks the name, the folded name and the source name of a natural-person code', async () => {
    const f = forms();
    const repo = maskedIdentityRepo(
      identity({
        findByCui: async () =>
          ok(
            org(PERSON, PERSON_NAME, {
              attrs: {
                source_name: 'Testescu Fictiv',
                minted: true,
                category: 'x',
                unlisted_key: 'TESTESCU FICTIV',
                entity_type: { nested: 'TESTESCU FICTIV' },
              },
            })
          ),
      }),
      f.repo
    );
    const served = (await repo.findByCui(PERSON))._unsafeUnwrap();
    expect(served).toMatchObject({
      cui: PERSON,
      name: PERSON_MASKED,
      normalizedName: 't*** f*** pfa',
      countyName: 'Cluj',
    });
    // The listed keys with plain values, and the source name masked; nothing else.
    expect(served?.attrs).toEqual({ source_name: 'T*** F***', minted: true, category: 'x' });
    expect(JSON.stringify(served)).not.toMatch(/TESTESCU|Testescu Fictiv|testescu/u);
    expect(f.asked).toEqual([[PERSON]]);
  });

  it('serves any other organization exactly as read', async () => {
    const stored = org(COMPANY, 'ALFA TEST SRL', { attrs: { anything: { goes: 'ALFA' } } });
    const repo = maskedIdentityRepo(identity({ findByCui: async () => ok(stored) }), forms().repo);
    expect((await repo.findByCui(COMPANY))._unsafeUnwrap()).toEqual(stored);
  });

  it('lets the code stand in when nothing is left of a masked name', async () => {
    const repo = maskedIdentityRepo(
      identity({ findByOrgId: async () => ok(org(PERSON, PERSON, { normalizedName: PERSON })) }),
      forms().repo
    );
    expect((await repo.findByOrgId('7'))._unsafeUnwrap()).toMatchObject({
      name: PERSON,
      normalizedName: null,
    });
  });

  it('asks nothing for an organization that was not found or has no code', async () => {
    const f = forms();
    const repo = maskedIdentityRepo(
      identity({
        findByCui: async () => ok(null),
        findByOrgId: async () => ok(org(null, 'NO CODE NAME')),
      }),
      f.repo
    );
    expect((await repo.findByCui(PERSON))._unsafeUnwrap()).toBeNull();
    expect((await repo.findByOrgId('7'))._unsafeUnwrap()?.name).toBe('NO CODE NAME');
    expect(f.asked).toEqual([]);
  });

  it('masks a batch with one read', async () => {
    const f = forms();
    const repo = maskedIdentityRepo(
      identity({
        findManyByCui: async () =>
          ok(
            new Map([
              [PERSON, org(PERSON, PERSON_NAME)],
              [COMPANY, org(COMPANY, 'ALFA TEST SRL')],
            ])
          ),
      }),
      f.repo
    );
    const served = (await repo.findManyByCui([PERSON, COMPANY]))._unsafeUnwrap();
    expect([...served.entries()].map(([cui, o]) => [cui, o.name])).toEqual([
      [PERSON, PERSON_MASKED],
      [COMPANY, 'ALFA TEST SRL'],
    ]);
    expect(f.asked).toEqual([[PERSON, COMPANY]]);
  });

  describe('a search by name', () => {
    const match = (cui: Cui, name: string) => ({
      orgId: cui,
      cui,
      name,
      normalizedName: name.toLowerCase(),
      countyName: null,
      kind: 'company' as const,
    });
    const found = [match(PERSON, PERSON_NAME), match(COMPANY, 'TESTESCU SRL')];
    const searched = vi.fn<IdentityRepo['searchByName']>(async (_q, limit) =>
      ok(found.slice(0, limit))
    );
    const repo = maskedIdentityRepo(
      identity({
        searchByName: searched,
        findByCui: async (cui) => ok(cui === PERSON ? org(PERSON, PERSON_NAME) : null),
        findByOrgId: async (orgId) =>
          ok(org(orgId, orgId === PERSON ? PERSON_NAME : 'TESTESCU SRL', { orgId })),
      }),
      forms().repo
    );
    const names = async (q: string, limit = 5) =>
      (await repo.searchByName(q, limit))._unsafeUnwrap().map((row) => row.name);

    it('finds a masked name in full, in any order, and serves it masked', async () => {
      expect(await names('testescu fictiv')).toEqual([PERSON_MASKED, 'TESTESCU SRL']);
      expect(await names('Fictiv Testescu PFA')).toEqual([PERSON_MASKED, 'TESTESCU SRL']);
    });

    it('takes it as absent otherwise, before the matches are cut', async () => {
      for (const q of ['testescu', 'testescu f', 'testescu ficti', 'testescu fictiv ana'])
        expect(await names(q), q).toEqual(['TESTESCU SRL']);
      expect(await names('testescu', 1)).toEqual(['TESTESCU SRL']);
    });

    it('resolves a name by the same rule, and a tax code as before', async () => {
      expect((await repo.resolve('testescu fictiv'))._unsafeUnwrap()?.org.name).toBe(PERSON_MASKED);
      expect((await repo.resolve('testescu'))._unsafeUnwrap()?.org.name).toBe('TESTESCU SRL');
      expect((await repo.resolve(`RO${PERSON}`))._unsafeUnwrap()?.org.name).toBe(PERSON_MASKED);
      expect((await repo.resolve(PERSON.slice(0, -1)))._unsafeUnwrap()).toBeNull();
    });
  });

  it('gives the error, and no organization, when the forms cannot be read', async () => {
    const repo = maskedIdentityRepo(
      identity({ findByCui: async () => ok(org(PERSON, PERSON_NAME)) }),
      forms('fails').repo
    );
    const result = await repo.findByCui(PERSON);
    expect(result.isErr()).toBe(true);
    expect(JSON.stringify(result)).not.toContain('TESTESCU');
  });

  it('gives the reads that return no name as the repository answers them, asking nothing', async () => {
    const f = forms();
    const identifiers = [{ scheme: 'cui', value: PERSON, source: 'test' }];
    const repo = maskedIdentityRepo(
      identity({
        getIdentifiers: async (orgId) => (orgId === '7' ? ok(identifiers) : ok([])),
        territoryForCui: async () => ok(null),
      }),
      f.repo
    );
    expect((await repo.getIdentifiers('7'))._unsafeUnwrap()).toBe(identifiers);
    expect((await repo.territoryForCui(PERSON))._unsafeUnwrap()).toBeNull();
    expect(f.asked).toEqual([]);
  });
});

describe('the flows repository every caller gets', () => {
  const flow = (over: Partial<MoneyFlow>): MoneyFlow =>
    ({
      payerCui: ROOT,
      payerName: 'ROOT TEST SA',
      payeeCui: COMPANY,
      payeeName: 'ALFA TEST SRL',
      ...over,
    }) as MoneyFlow;

  it('masks a counterparty by its own code', async () => {
    const f = forms();
    const repo = maskedFlowsRepo(
      flowsRepo({
        getTopCounterparties: async () =>
          ok([
            {
              cui: PERSON,
              name: PERSON_NAME,
              flowType: KIND,
              totalAmountRon: '10.00',
              flowCount: 1,
            },
            {
              cui: COMPANY,
              name: 'ALFA TEST SRL',
              flowType: KIND,
              totalAmountRon: '5.00',
              flowCount: 1,
            },
            { cui: ROOT, name: null, flowType: KIND, totalAmountRon: '1.00', flowCount: 1 },
          ]),
      }),
      f.repo
    );
    const served = (await repo.getTopCounterparties(ROOT, 'out', 10))._unsafeUnwrap();
    expect(served.map((party) => party.name)).toEqual([PERSON_MASKED, 'ALFA TEST SRL', null]);
    expect(f.asked).toEqual([[PERSON, COMPANY, ROOT]]);
  });

  it("masks a payee's top payers by their own codes and keeps the summary", async () => {
    const f = forms();
    const summary = {
      direction: 'in' as const,
      count: 3,
      knownAmountCount: 3,
      totalAmountRon: '16.00',
      minYear: 2024,
      maxYear: 2025,
      byFlowType: [
        {
          flowType: 'direct_acquisition',
          count: 3,
          knownAmountCount: 3,
          totalAmountRon: '16.00',
        },
      ],
      byYear: [
        {
          year: 2025,
          flowType: 'direct_acquisition',
          count: 2,
          knownAmountCount: 2,
          totalAmountRon: '15.00',
        },
        {
          year: 2024,
          flowType: 'direct_acquisition',
          count: 1,
          knownAmountCount: 1,
          totalAmountRon: '1.00',
        },
      ],
    };
    const repo = maskedFlowsRepo(
      flowsRepo({
        getIncomingMoney: async () =>
          ok({
            summary,
            topPayers: [
              {
                cui: PERSON,
                name: PERSON_NAME,
                flowType: KIND,
                totalAmountRon: '10.00',
                flowCount: 1,
              },
              {
                cui: COMPANY,
                name: 'ALFA TEST SRL',
                flowType: KIND,
                totalAmountRon: '5.00',
                flowCount: 1,
              },
              { cui: ROOT, name: null, flowType: KIND, totalAmountRon: '1.00', flowCount: 1 },
            ],
            directPurchasesThrough: '2026-11-30',
          }),
      }),
      f.repo
    );
    const served = (await repo.getIncomingMoney(ROOT, 50))._unsafeUnwrap();
    expect(served.summary).toEqual(summary);
    expect(served.directPurchasesThrough).toBe('2026-11-30');
    expect(served.topPayers.map((party) => party.name)).toEqual([
      PERSON_MASKED,
      'ALFA TEST SRL',
      null,
    ]);
    expect(f.asked).toEqual([[PERSON, COMPANY, ROOT]]);
  });

  it('serves no payee money when the person forms cannot be read', async () => {
    const repo = maskedFlowsRepo(
      flowsRepo({
        getIncomingMoney: async () =>
          ok({
            summary: {
              direction: 'in' as const,
              count: 1,
              knownAmountCount: 1,
              totalAmountRon: '10.00',
              minYear: 2025,
              maxYear: 2025,
              byFlowType: [],
              byYear: [],
            },
            topPayers: [
              {
                cui: PERSON,
                name: PERSON_NAME,
                flowType: KIND,
                totalAmountRon: '10.00',
                flowCount: 1,
              },
            ],
            directPurchasesThrough: null,
          }),
      }),
      forms('fails').repo
    );
    expect((await repo.getIncomingMoney(ROOT, 50)).isErr()).toBe(true);
  });

  it('masks the payer and the payee of a flow, each by its own code, and keeps the page', async () => {
    const f = forms();
    const repo = maskedFlowsRepo(
      flowsRepo({
        listFlows: async () =>
          ok({
            items: [
              flow({ payeeCui: PERSON, payeeName: PERSON_NAME }),
              flow({ payerCui: PERSON, payerName: 'Testescu Fictiv' }),
              flow({ payeeCui: null, payeeName: 'NO CODE NAME' }),
            ],
            next: 'cursor-1',
          }),
      }),
      f.repo
    );
    const page = (await repo.listFlows(ROOT, { direction: 'out', limit: 3 }))._unsafeUnwrap();
    expect(page.items.map((item) => [item.payerName, item.payeeName])).toEqual([
      ['ROOT TEST SA', PERSON_MASKED],
      ['T*** F***', 'ALFA TEST SRL'],
      ['ROOT TEST SA', 'NO CODE NAME'],
    ]);
    expect(page.next).toBe('cursor-1');
    expect(f.asked).toHaveLength(1);
  });

  it('masks a network node by its code, the root included, and leaves the edges', async () => {
    const edges = [{ payerCui: PERSON, payeeCui: COMPANY, totalAmount: '1.00', flowCount: 1 }];
    const repo = maskedFlowsRepo(
      flowsRepo({
        getCounterpartyNetwork: async () =>
          ok({
            rootCui: PERSON,
            depth: 1,
            nodes: [
              { cui: PERSON, name: PERSON_NAME, totalIn: '0', totalOut: '1.00' },
              { cui: COMPANY, name: 'ALFA TEST SRL', totalIn: '1.00', totalOut: '0' },
            ],
            edges,
          }),
      }),
      forms().repo
    );
    const network = (await repo.getCounterpartyNetwork(PERSON, 1, 10))._unsafeUnwrap();
    expect(network.nodes.map((node) => node.name)).toEqual([PERSON_MASKED, 'ALFA TEST SRL']);
    expect(network.edges).toEqual(edges);
  });

  it('gives the error when the forms cannot be read, and the inner error without asking', async () => {
    const failing = maskedFlowsRepo(
      flowsRepo({
        getTopCounterparties: async () =>
          ok([
            {
              cui: PERSON,
              name: PERSON_NAME,
              flowType: KIND,
              totalAmountRon: '1.00',
              flowCount: 1,
            },
          ]),
      }),
      forms('fails').repo
    );
    expect((await failing.getTopCounterparties(ROOT, 'out', 10)).isErr()).toBe(true);

    const f = forms();
    const innerError: Result<never, ApiError> = err(serviceUnavailable('down'));
    const broken = maskedFlowsRepo(flowsRepo({ listFlows: async () => innerError }), f.repo);
    expect((await broken.listFlows(ROOT, { direction: 'in', limit: 1 })).isErr()).toBe(true);
    expect(f.asked).toEqual([]);
  });

  it('gives the reads that return no party as the repository answers them, asking nothing', async () => {
    const f = forms();
    const groups = [{ key: '2024', count: 2, totalAmountRon: '3.00' }];
    const seen: unknown[] = [];
    const repo = maskedFlowsRepo(
      flowsRepo({
        aggregateFlows: async (groupBy, filters) => {
          seen.push([groupBy, filters]);
          return ok(groups);
        },
      }),
      f.repo
    );
    expect((await repo.aggregateFlows('year', { yearFrom: 2024 }))._unsafeUnwrap()).toBe(groups);
    expect(seen).toEqual([['year', { yearFrom: 2024 }]]);
    expect(f.asked).toEqual([]);
  });
});

describe('withMaskedNamePairs', () => {
  const PAIRS = [
    { code: 'cui', name: 'name' },
    { code: 'beneficiaryCui', name: 'beneficiaryName' },
  ];

  it('masks each named field by the code beside it, at any depth, with one read', async () => {
    const f = forms();
    const value = {
      meta: { release: 'r1' },
      items: [
        { beneficiaryCui: PERSON, beneficiaryName: PERSON_NAME, amount: '10.00' },
        { beneficiaryCui: COMPANY, beneficiaryName: 'ALFA TEST SRL', amount: '5.00' },
      ],
      byKey: new Map([
        [
          'k',
          [{ cui: PERSON, name: 'Testescu Fictiv', nested: { cui: ROOT, name: 'ROOT TEST SA' } }],
        ],
      ]),
    };
    const served = (await withMaskedNamePairs(f.repo, value, PAIRS))._unsafeUnwrap();
    expect(served).toEqual({
      meta: { release: 'r1' },
      items: [
        { beneficiaryCui: PERSON, beneficiaryName: PERSON_MASKED, amount: '10.00' },
        { beneficiaryCui: COMPANY, beneficiaryName: 'ALFA TEST SRL', amount: '5.00' },
      ],
      byKey: new Map([
        ['k', [{ cui: PERSON, name: 'T*** F***', nested: { cui: ROOT, name: 'ROOT TEST SA' } }]],
      ]),
    });
    expect(f.asked).toEqual([[PERSON, COMPANY, ROOT]]);
    // The value that was read is not changed in place.
    expect(value.items[0]?.beneficiaryName).toBe(PERSON_NAME);
  });

  it('serves null for a name the mask leaves nothing of', async () => {
    const served = await withMaskedNamePairs(forms().repo, { cui: PERSON, name: '12345' }, PAIRS);
    expect(served._unsafeUnwrap()).toEqual({ cui: PERSON, name: null });
  });

  it('gives the value itself, and reads nothing, when no name stands beside a code', async () => {
    const f = forms();
    const value = {
      items: [
        { beneficiaryCui: null, beneficiaryName: 'NO CODE NAME' },
        { beneficiaryCui: PERSON, beneficiaryName: null },
        { cui: PERSON, title: 'no name field' },
      ],
      when: new Date(0),
    };
    expect((await withMaskedNamePairs(f.repo, value, PAIRS))._unsafeUnwrap()).toBe(value);
    expect(f.asked).toEqual([]);
  });

  it('masks inside an object that has no prototype, as a row of some drivers is', async () => {
    const row = Object.assign(Object.create(null) as Record<string, unknown>, {
      cui: PERSON,
      name: PERSON_NAME,
    });
    const served = (
      await withMaskedNamePairs(forms().repo, { rows: [row] }, PAIRS)
    )._unsafeUnwrap();
    expect(served.rows[0]).toEqual({ cui: PERSON, name: PERSON_MASKED });
  });

  it('gives back the very value when it holds codes but none is a natural-person form', async () => {
    const value = { items: [{ cui: COMPANY, name: 'ALFA TEST SRL' }], byKey: new Map([['k', 1]]) };
    const served = (await withMaskedNamePairs(forms().repo, value, PAIRS))._unsafeUnwrap();
    expect(served).toBe(value);
  });

  it('keeps a key named like the prototype accessor as plain data', async () => {
    const row = { cui: PERSON, name: PERSON_NAME };
    Object.defineProperty(row, '__proto__', { value: { x: 1 }, enumerable: true, writable: true });
    const served = (await withMaskedNamePairs(forms().repo, { row }, PAIRS))._unsafeUnwrap();
    expect(served.row.name).toBe(PERSON_MASKED);
    expect(Object.keys(served.row)).toEqual(['cui', 'name', '__proto__']);
    expect(Object.getPrototypeOf(served.row)).toBe(Object.prototype);
  });

  it('leaves what is not plain data as it is', async () => {
    const when = new Date(0);
    const served = (
      await withMaskedNamePairs(forms().repo, { cui: PERSON, name: PERSON_NAME, when }, PAIRS)
    )._unsafeUnwrap();
    expect(served.when).toBe(when);
    expect(served.name).toBe(PERSON_MASKED);
  });

  it('gives the error, and no value, when the forms cannot be read', async () => {
    const result = await withMaskedNamePairs(
      forms('fails').repo,
      { cui: PERSON, name: PERSON_NAME },
      PAIRS
    );
    expect(result.isErr()).toBe(true);
    expect(JSON.stringify(result)).not.toContain('TESTESCU');
  });
});
