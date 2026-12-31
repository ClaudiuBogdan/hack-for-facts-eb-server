/**
 * Site-wide D6 — the supplier disclosure port and the flows decorator: off
 * means no query and no change; on, the public set comes from the
 * supplier_disclosure view (read whole: every row is disclosed), is cached per data_as_of, and fails closed (absent table,
 * absent release → empty; a failed read → an error, never an answer). A non-public code's incoming
 * direct-acquisition flows are excluded; outgoing flows and public codes are
 * untouched.
 */
import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { withDirectPurchases } from '@/modules/shared/shell/repo/direct-purchases-repo.js';
import { makeFlowsRepo } from '@/modules/shared/shell/repo/flows-repo.js';
import {
  makeSupplierDisclosureRepo,
  withSupplierDisclosure,
} from '@/modules/shared/shell/repo/supplier-disclosure-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';
import { directPurchasesOf } from '../../fixtures/flows/direct-purchases.js';

import type { FlowReadOptions, FlowsRepo, SupplierDisclosurePort } from '@/modules/shared/index.js';

interface World {
  tables: boolean;
  asOf: string | null;
  codes: string[];
  fail: boolean;
}

/** The code load: the public view, never the classification table itself. */
const DISCLOSURE = 'from "procurement_v3"."supplier_disclosure"';

const build = (world: World, clock = { t: 0 }) => {
  const captured: CapturedQuery[] = [];
  const openings: string[] = [];
  const db = makeCapturingDb(captured, {
    onBeginTransaction: ({ isolationLevel, accessMode }) =>
      openings.push(`${String(isolationLevel)} ${String(accessMode)}`),
    respond: (text) => {
      if (world.fail) throw new Error('boom');
      if (text.includes('to_regclass')) return [{ release: world.tables, privacy: world.tables }];
      if (text.includes('max(data_as_of)')) return [{ as_of: world.asOf }];
      if (text.includes(DISCLOSURE)) return world.codes.map((code) => ({ code }));
      return [];
    },
  });
  return {
    captured,
    openings,
    port: (enforced: boolean) => makeSupplierDisclosureRepo(db, enforced, () => clock.t),
  };
};

const codeLoads = (captured: CapturedQuery[]) =>
  captured.filter((query) => query.sql.includes(DISCLOSURE)).length;

describe('supplier disclosure port', () => {
  it('runs no query when not enforced', async () => {
    const { captured, port } = build({ tables: true, asOf: 'a', codes: ['1'], fail: false });
    expect((await port(false).publicSupplierCodes())._unsafeUnwrap().size).toBe(0);
    expect(captured).toHaveLength(0);
  });

  it('opens its read-only transaction in one message and sets nothing else', async () => {
    const { captured, openings, port } = build({ tables: true, asOf: 'a', codes: [], fail: false });
    await port(true).publicSupplierCodes();
    expect(openings).toEqual(['repeatable read read only']);
    expect(captured.filter(({ sql }) => sql.startsWith('set '))).toEqual([]);
  });

  it('loads the public codes and caches them per data_as_of', async () => {
    const world = {
      tables: true,
      asOf: '2026-11-18 03:10:00+00',
      codes: ['14399840'],
      fail: false,
    };
    const { captured, port } = build(world);
    const disclosure = port(true);
    expect([...(await disclosure.publicSupplierCodes())._unsafeUnwrap()]).toEqual(['14399840']);
    await disclosure.publicSupplierCodes();
    expect(codeLoads(captured)).toBe(1);
    world.asOf = '2026-11-19 03:10:00+00';
    world.codes = ['14399840', '4305857'];
    expect((await disclosure.publicSupplierCodes())._unsafeUnwrap().size).toBe(2);
    expect(codeLoads(captured)).toBe(2);
  });

  it('reads only the public view, whole, and never the classification table', async () => {
    const world = { tables: true, asOf: '2026-11-18T03:10:00.000000Z', codes: ['1'], fail: false };
    const { captured, port } = build(world);
    await port(true).publicSupplierCodes();
    const text = captured.map((query) => query.sql).join('\n');
    const params = captured.flatMap((query) => query.parameters.map(String));
    expect(text).toContain(DISCLOSURE);
    expect(text).not.toContain('supplier_privacy');
    expect(text).not.toMatch(/\bpublic is\b/u);
    expect(params).toContain('procurement_v3.supplier_disclosure');
    expect(params).not.toContain('procurement_v3.supplier_privacy');
  });

  it('the set carries the publication it was read from (null when none is readable)', async () => {
    const world = { tables: true, asOf: '2026-11-18T03:10:00.000000Z', codes: ['1'], fail: false };
    const { port } = build(world);
    expect((await port(true).publicSupplierCodes())._unsafeUnwrap().asOf).toBe(world.asOf);
    const absent = build({ ...world, tables: false });
    expect((await absent.port(true).publicSupplierCodes())._unsafeUnwrap().asOf).toBeNull();
    // D6 off: no publication applies.
    expect((await port(false).publicSupplierCodes())._unsafeUnwrap().asOf).toBeUndefined();
  });

  it.each([
    ['tables absent', { tables: false, asOf: 'a', codes: ['1'], fail: false }],
    ['no release row', { tables: true, asOf: null, codes: ['1'], fail: false }],
  ] as const)('fails closed with %s', async (_label, world) => {
    const { port } = build({ ...world, codes: [...world.codes] });
    expect((await port(true).publicSupplierCodes())._unsafeUnwrap().size).toBe(0);
  });

  it('a failed read is an error to repeat: no older set in its place, and nothing remembered', async () => {
    const world = {
      tables: true,
      asOf: '2026-11-18T03:10:00.000000Z',
      codes: ['14399840'],
      fail: false,
    };
    const { port } = build(world);
    const disclosure = port(true);
    expect((await disclosure.publicSupplierCodes())._unsafeUnwrap().has('14399840')).toBe(true);
    world.fail = true;
    for (const read of [
      disclosure.publicSupplierCodes(),
      disclosure.publicSupplierCodes({ fresh: true }),
      disclosure.privacyAsOf(),
    ]) {
      const error = (await read)._unsafeUnwrapErr();
      expect(error.type).toBe('ServiceUnavailable');
      expect(error.message).toContain('repeat the request');
    }
    // At the same moment of the clock: the next request reads again.
    world.fail = false;
    expect((await disclosure.publicSupplierCodes())._unsafeUnwrap().has('14399840')).toBe(true);
    expect((await disclosure.privacyAsOf())._unsafeUnwrap()).toBe(world.asOf);
    // A publication that came during the failure and withholds the supplier is the next answer.
    world.fail = true;
    expect((await disclosure.publicSupplierCodes()).isErr()).toBe(true);
    world.fail = false;
    const served = world.asOf;
    world.asOf = '2026-11-19T03:10:00.000000Z';
    world.codes = [];
    expect((await disclosure.publicSupplierCodes())._unsafeUnwrap().has('14399840')).toBe(false);
    // And a failure does not forget what was served: an older publication still names nobody.
    world.fail = true;
    expect((await disclosure.publicSupplierCodes()).isErr()).toBe(true);
    world.fail = false;
    world.asOf = served;
    world.codes = ['14399840'];
    expect((await disclosure.publicSupplierCodes())._unsafeUnwrap().size).toBe(0);
  });

  it("logs a failed read once a minute, with the database's code and nothing of its message", async () => {
    const warnings: unknown[] = [];
    const clock = { t: 0 };
    const failing: { code: string | undefined } = { code: '57014' };
    const db = makeCapturingDb([], {
      respond: (text) => {
        if (!text.includes('to_regclass')) return [];
        throw Object.assign(new Error('terminating 10.0.0.7 as 2000002'), {
          code: failing.code,
          detail: 'Key (code, name)=(2000002, EXEMPLU SRL)',
        });
      },
    });
    const disclosure = makeSupplierDisclosureRepo(db, true, () => clock.t, {
      warn: (obj) => warnings.push(obj),
    });
    const answered = [await disclosure.publicSupplierCodes()];
    clock.t = 59_000;
    answered.push(await disclosure.publicSupplierCodes({ fresh: true }));
    expect(warnings).toEqual([{ component: 'supplier-disclosure', code: '57014' }]);
    clock.t = 61_000;
    failing.code = undefined; // no connection within the limit: the driver gives no SQLSTATE
    await disclosure.privacyAsOf();
    expect(warnings[1]).toEqual({ component: 'supplier-disclosure', code: 'none' });
    clock.t = 122_000;
    failing.code = 'ECONNRESET'; // a code of the network, not of the database
    await disclosure.privacyAsOf();
    expect(warnings[2]).toEqual({ component: 'supplier-disclosure', code: 'none' });
    expect(JSON.stringify([warnings, answered])).not.toMatch(/2000002|EXEMPLU|10\.0\.0\.7/u);
  });

  it('withholds everyone once the grant is revoked, even with a warm set and the same data_as_of', async () => {
    const world = {
      tables: true,
      asOf: '2026-11-18 03:10:00+00',
      codes: ['14399840'],
      fail: false,
    };
    const { port } = build(world);
    const disclosure = port(true);
    expect((await disclosure.publicSupplierCodes())._unsafeUnwrap().size).toBe(1);
    // A revoked SELECT leaves the catalog entry and data_as_of in place; the probe reports it.
    world.tables = false;
    expect((await disclosure.publicSupplierCodes())._unsafeUnwrap().size).toBe(0);
  });

  it("a fresh read never joins a load already in flight (it may predate the caller's facts)", async () => {
    const world = {
      tables: true,
      asOf: '2026-11-18 03:10:00+00',
      codes: ['14399840'],
      fail: false,
    };
    const releaseReads = (captured: CapturedQuery[]) =>
      captured.filter((query) => query.sql.includes('max(data_as_of)')).length;
    const joined = build(world);
    const shared = joined.port(true);
    await Promise.all([shared.publicSupplierCodes(), shared.publicSupplierCodes()]);
    expect(releaseReads(joined.captured)).toBe(1);
    const fresh = build(world);
    const own = fresh.port(true);
    await Promise.all([own.publicSupplierCodes(), own.publicSupplierCodes({ fresh: true })]);
    expect(releaseReads(fresh.captured)).toBe(2);
  });

  it('a call after a publish never joins a load that read the publication before it', async () => {
    const before = '2026-11-18T03:10:00.000000Z';
    const after = '2026-11-19T03:10:00.000000Z';
    const world = { asOf: before, codes: ['14399840'] };
    const holder: { port?: SupplierDisclosurePort } = {};
    let later: Promise<unknown[]> | undefined;
    const captured: CapturedQuery[] = [];
    const db = makeCapturingDb(captured, {
      respond: (text) => {
        if (text.includes('to_regclass')) return [{ release: true, privacy: true }];
        if (text.includes('max(data_as_of)')) return [{ as_of: world.asOf }];
        if (!text.includes(DISCLOSURE)) return [];
        const rows = world.codes.map((code) => ({ code }));
        if (later === undefined && holder.port !== undefined) {
          // The first load has read; the nightly publish withholds the supplier and
          // commits; then a status request and a supplier check arrive.
          world.asOf = after;
          world.codes = [];
          const port = holder.port;
          later = Promise.all([port.privacyAsOf(), port.publicSupplierCodes()]);
        }
        return rows;
      },
    });
    const disclosure = makeSupplierDisclosureRepo(db, true);
    holder.port = disclosure;
    expect((await disclosure.privacyAsOf())._unsafeUnwrap()).toBe(before);
    const [asOf, codes] = (await later) as [
      Awaited<ReturnType<SupplierDisclosurePort['privacyAsOf']>>,
      Awaited<ReturnType<SupplierDisclosurePort['publicSupplierCodes']>>,
    ];
    expect(asOf._unsafeUnwrap()).toBe(after);
    expect(codes._unsafeUnwrap().has('14399840')).toBe(false);
    // The two later calls arrived together and shared one load.
    expect(captured.filter((query) => query.sql.includes('max(data_as_of)'))).toHaveLength(2);
  });

  it('withholds everyone, and warns once, when a load reads an older publication than one served', async () => {
    const newer = '2026-11-19T03:10:00.000000Z';
    const older = '2026-11-18T03:10:00.000000Z';
    const world = { tables: true, asOf: newer, codes: ['14399840'], fail: false };
    const warnings: unknown[] = [];
    const captured: CapturedQuery[] = [];
    const db = makeCapturingDb(captured, {
      respond: (text) => {
        if (text.includes('to_regclass')) return [{ release: true, privacy: true }];
        if (text.includes('max(data_as_of)')) return [{ as_of: world.asOf }];
        if (text.includes(DISCLOSURE)) return world.codes.map((code) => ({ code }));
        return [];
      },
    });
    const disclosure = makeSupplierDisclosureRepo(db, true, () => 0, {
      warn: (obj) => warnings.push(obj),
    });
    expect((await disclosure.privacyAsOf())._unsafeUnwrap()).toBe(newer);
    // A replica behind the one that served `newer` still names the supplier.
    world.asOf = older;
    expect((await disclosure.privacyAsOf())._unsafeUnwrap()).toBeNull();
    expect((await disclosure.publicSupplierCodes())._unsafeUnwrap().size).toBe(0);
    expect((await disclosure.publicSupplierCodes({ fresh: true }))._unsafeUnwrap().size).toBe(0);
    expect(warnings).toEqual([
      { component: 'supplier-disclosure', readAsOf: older, servedAsOf: newer },
    ]);
    // Caught up: served again, and the withheld answer was never cached as absent.
    world.asOf = newer;
    expect((await disclosure.privacyAsOf())._unsafeUnwrap()).toBe(newer);
    expect((await disclosure.publicSupplierCodes())._unsafeUnwrap().has('14399840')).toBe(true);
  });

  it('re-probes an absent source only after its TTL', async () => {
    const world = { tables: false, asOf: 'a', codes: ['9'], fail: false };
    const clock = { t: 0 };
    const { port } = build(world, clock);
    const disclosure = port(true);
    await disclosure.publicSupplierCodes();
    world.tables = true;
    clock.t = 30_000;
    expect((await disclosure.publicSupplierCodes())._unsafeUnwrap().size).toBe(0);
    clock.t = 61_000;
    expect((await disclosure.publicSupplierCodes())._unsafeUnwrap().has('9')).toBe(true);
  });
});

describe('flows decorator', () => {
  const recordingFlows = () => {
    const calls: { method: string; options: FlowReadOptions | undefined }[] = [];
    const flows = {
      getFlowSummary: (
        _c: string,
        direction: 'in' | 'out',
        _y?: boolean,
        options?: FlowReadOptions
      ) => {
        calls.push({ method: `summary:${direction}`, options });
        return Promise.resolve(
          ok({
            direction,
            count: 0,
            knownAmountCount: 0,
            totalAmountRon: '0',
            minYear: null,
            maxYear: null,
            byFlowType: [],
            byYear: [],
          })
        );
      },
      getTopCounterparties: (
        _c: string,
        direction: 'in' | 'out',
        _l: number,
        options?: FlowReadOptions
      ) => {
        calls.push({ method: `top:${direction}`, options });
        return Promise.resolve(ok([]));
      },
      getIncomingMoney: (_c: string, _l: number, options?: FlowReadOptions) => {
        calls.push({ method: 'incoming', options });
        return Promise.resolve(
          ok({
            summary: {
              direction: 'in',
              count: 0,
              knownAmountCount: 0,
              totalAmountRon: '0',
              minYear: null,
              maxYear: null,
              byFlowType: [],
              byYear: [],
            },
            topPayers: [],
          })
        );
      },
    } as unknown as FlowsRepo;
    return { calls, flows };
  };
  const disclosure = (enforced: boolean, codes: string[]): SupplierDisclosurePort => ({
    enforced,
    privacyAsOf: () => Promise.resolve(ok(null)),
    publicSupplierCodes: () => Promise.resolve(ok(new Set(codes))),
  });

  it("withholds a non-public code's incoming direct-acquisition flows", async () => {
    const { calls, flows } = recordingFlows();
    const gated = withSupplierDisclosure(flows, disclosure(true, ['14399840']));
    await gated.getFlowSummary('30254716', 'in', true);
    await gated.getTopCounterparties('30254716', 'in', 10);
    expect(calls.map((c) => c.options?.excludeFlowTypes)).toEqual([
      ['direct_acquisition'],
      ['direct_acquisition'],
    ]);
  });

  it("withholds a non-public code's direct-acquisition money from its payee money read", async () => {
    const { calls, flows } = recordingFlows();
    await withSupplierDisclosure(flows, disclosure(true, ['14399840'])).getIncomingMoney(
      '30254716',
      50
    );
    expect(calls).toEqual([
      { method: 'incoming', options: { excludeFlowTypes: ['direct_acquisition'] } },
    ]);
  });

  it('gives a withheld supplier the total of its other kind, with no sign of the withheld one', async () => {
    const CONTRACTS = {
      ...{ flow_year: 2024, flow_type: 'procurement_contract' },
      ...{ count: '2', known: '2', total: '4.25' },
    };
    const table = makeFlowsRepo(makeCapturingDb([], { respond: () => [CONTRACTS] }));
    const read = async (codes: string[], sold: boolean) => {
      const years = [{ year: 2023, count: 1, totalAmountRon: '1.15' }];
      const { port, asked } = directPurchasesOf(sold ? { received: { '30254716': years } } : {});
      const flows = withDirectPurchases(table, port, async () => new Map());
      const gated = withSupplierDisclosure(flows, disclosure(true, codes));
      const money = await gated.getIncomingMoney('30254716', 50, { omitTopPayers: true });
      const summary = await gated.getFlowSummary('30254716', 'in');
      return { asked, money: money._unsafeUnwrap(), summary: summary._unsafeUnwrap() };
    };
    const withheld = await read([], true);
    for (const answer of [withheld.money.summary, withheld.summary]) {
      expect(answer).toMatchObject({ count: 2, knownAmountCount: 2, totalAmountRon: '4.25' });
      expect(answer).toMatchObject({ minYear: 2024 });
      expect(answer.byFlowType.map((row) => row.flowType)).toEqual(['procurement_contract']);
    }
    // Its purchases are not even read, and the whole answer is the one of a code without any.
    expect(withheld.asked).toEqual(['through']);
    const neverSold = await read(['30254716'], false);
    expect(withheld.money).toEqual(neverSold.money);
    expect(withheld.summary).toEqual(neverSold.summary);
    const shown = await read(['30254716'], true);
    for (const answer of [shown.money.summary, shown.summary]) {
      expect(answer).toMatchObject({ count: 3, totalAmountRon: null, minYear: 2023 });
      expect(answer.byFlowType).toHaveLength(2);
    }
  });

  it('reads a public code, or any code with the rule disabled, unchanged', async () => {
    const { calls, flows } = recordingFlows();
    await withSupplierDisclosure(flows, disclosure(true, ['14399840'])).getIncomingMoney(
      '14399840',
      50
    );
    await withSupplierDisclosure(flows, disclosure(false, [])).getIncomingMoney('30254716', 50);
    expect(calls.map((c) => c.options?.excludeFlowTypes)).toEqual([undefined, undefined]);
  });

  it('leaves public codes, outgoing flows and the disabled rule unchanged', async () => {
    const { calls, flows } = recordingFlows();
    await withSupplierDisclosure(flows, disclosure(true, ['14399840'])).getFlowSummary(
      '14399840',
      'in'
    );
    await withSupplierDisclosure(flows, disclosure(true, [])).getFlowSummary('4305857', 'out');
    await withSupplierDisclosure(flows, disclosure(false, [])).getFlowSummary('30254716', 'in');
    expect(calls.map((c) => c.options?.excludeFlowTypes)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});
