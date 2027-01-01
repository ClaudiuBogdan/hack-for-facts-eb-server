/**
 * Companies repo — `resolveByName` over the palette index (the F11 re-point)
 * and its generation witness (api-repair-08).
 *
 * The query goes to the CONFIGURED palette index with the privacy-pinned,
 * role-filtered array filter, and the CUI comes from `hit.docKey` (palette
 * docs carry no `attrs.cui`). A witnessed generation supplies candidates even
 * when its scope differs from the published scope. Stale results are marked
 * `degraded`. A scripted Kysely driver answers by statement and executes
 * nothing; every expected value is a literal.
 */

import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type DatabaseConnection,
} from 'kysely';
import { err, ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { makeCompaniesRepo } from '@/modules/companies/shell/repo/companies-repo.js';
import { upstreamError } from '@/modules/shared/core/errors.js';

import {
  MOVED_SCOPE,
  PUBLISHED_SCOPE,
  UNAVAILABLE_SCOPE,
  UNPUBLISHED_SCOPE,
  WITHDRAWN_SCOPE,
} from './registry-fixtures.js';
import { noNaturalPersonForms } from '../../fixtures/natural-person-forms.js';
import { nonPublicAttrs, strayControl } from '../global-search/search-fixtures.js';

import type { MeiliClient, ProdDatabase, SearchHit } from '@/modules/shared/index.js';

/** The generation control for edition 7 at publication epoch 3, access epoch 11 (PUBLISHED_SCOPE). */
const CONTROL_7: Readonly<Record<string, unknown>> = {
  id: 'palette_generation_control',
  doc_type: 'palette_generation_control',
  doc_key: 'palette_generation_control',
  privacy_class: 'internal',
  control_version: 'palette-generation-control-v1',
  projection_version: 'palette-company-v1',
  generation_id: 'entities_build_1759600000000_ab12cd',
  registry_scope_key: 'onrc:published:7:3:11',
  onrc_edition_id: '7',
  onrc_publication_epoch: '3',
  company_access_epoch: '11',
  onrc_source_snapshot_id: 'onrc:2026-07-08',
  onrc_source_published_at: '2026-07-08',
  onrc_interpretation_version: 'onrc-edition-v1',
  onrc_dimension_policy_version: 'onrc-dimensions-v1',
  entity_count: 10,
  company_count: 4,
  company_value_digest: '00000000000000000000000000000000000000000000000000000000000000aa',
};
/** Another generation (a later build for the same scope key would differ in its id). */
const CONTROL_7_NEXT = { ...CONTROL_7, generation_id: 'entities_build_1759600900000_ef34gh' };

class ScriptedDriver extends DummyDriver {
  constructor(private readonly rowsFor: (sql: string) => readonly unknown[]) {
    super();
  }

  override acquireConnection(): Promise<DatabaseConnection> {
    const rowsFor = this.rowsFor;
    return Promise.resolve({
      executeQuery: (query) => Promise.resolve({ rows: [...rowsFor(query.sql)] as never[] }),
      streamQuery: async function* () {
        // never streamed
      },
    });
  }
}

const VALIDATION_ROW = { cui: '2816464', name: 'DEDEMAN SRL' };
const FALLBACK_ROW = {
  cui: '2816464',
  name: 'DEDEMAN SRL',
  normalized_name: 'dedeman srl',
  county_name: null,
};

/** Spine validation, qualified edition names and the capped fallback, by statement. */
const scriptedDb = (
  opts: {
    fallback?: readonly unknown[];
    profile?: Record<string, unknown>;
    validation?: Record<string, unknown> | readonly Record<string, unknown>[];
  } = {}
) => {
  const statements: string[] = [];
  const parameters: (readonly unknown[])[] = [];
  const db = new Kysely<ProdDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () =>
        new ScriptedDriver((sql) => {
          if (sql.includes(' ilike ')) return opts.fallback ?? [FALLBACK_ROW];
          if (sql.includes('onrc_published_profiles')) {
            return [{ cui: '2816464', name: 'DEDEMAN S.R.L.', ...opts.profile }];
          }
          if (sql.includes('"core"."organizations"'))
            return [opts.validation ?? VALIDATION_ROW].flat();
          return [];
        }),
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log: (event) => {
      if (event.level === 'query') {
        statements.push(event.query.sql.replace(/\s+/gu, ' '));
        parameters.push(event.query.parameters);
      }
    },
  });
  return { db, statements, parameters };
};

const indexHit = (over: Partial<SearchHit> = {}): SearchHit => ({
  id: 'company_2816464_x',
  docType: 'company',
  title: 'STALE INDEX TITLE SRL',
  snippet: null,
  score: 0.66,
  source: 'meili',
  attrs: { privacy_class: 'public' },
  docKey: '2816464',
  cuis: ['2816464'],
  ...over,
});

/** A Meili client whose control reads answer `controls` in order (the last repeats). */
const meiliWith = (
  hits: readonly SearchHit[] | 'down',
  controls: readonly (Readonly<Record<string, unknown>> | null)[] | 'absent'
) => {
  const searchEntities = vi.fn(async () =>
    hits === 'down'
      ? err(upstreamError('meili unreachable', 'meilisearch'))
      : ok({ hits, facetDistribution: {}, estimatedTotalHits: hits.length })
  );
  let reads = 0;
  const readGenerationControl = vi.fn(async () => {
    const list = controls === 'absent' ? [null] : controls;
    const answer = list[Math.min(reads, list.length - 1)] ?? null;
    reads += 1;
    return ok(answer);
  });
  const client = (controls === 'absent'
    ? { searchEntities }
    : { searchEntities, readGenerationControl }) as unknown as MeiliClient;
  return { client, searchEntities, readGenerationControl };
};

const NAME_HIT = (label: string, labelSource: string, confidence: number) => ({
  dim: 'name',
  value: '2816464',
  label,
  cui: '2816464',
  confidence,
  labelSource,
});

describe('resolveByName over a witnessed palette generation', () => {
  it('requires an explicit public label before validating a company candidate', async () => {
    const meili = meiliWith(
      nonPublicAttrs.map((attrs) => indexHit({ attrs })),
      [CONTROL_7]
    );
    const { db, parameters } = scriptedDb({ fallback: [] });
    const repo = makeCompaniesRepo(db, noNaturalPersonForms, { meiliEntitiesIndex: 'entities' });
    const result = await repo.resolveByName('demo', 8, meili.client, PUBLISHED_SCOPE);
    expect(result._unsafeUnwrap()).toEqual({ hits: [], degraded: false });
    expect(JSON.stringify(parameters)).not.toContain('2816464');
  });

  it('never uses the control as a name candidate or label', async () => {
    const meili = meiliWith([strayControl], [CONTROL_7]);
    const { db, parameters } = scriptedDb({ fallback: [] });
    const repo = makeCompaniesRepo(db, noNaturalPersonForms, { meiliEntitiesIndex: 'entities' });
    const result = await repo.resolveByName('demo', 8, meili.client, PUBLISHED_SCOPE);
    expect(result._unsafeUnwrap()).toEqual({ hits: [], degraded: false });
    expect(JSON.stringify(parameters)).not.toContain(strayControl.id);
  });

  it('never extracts an unrelated company code from a malformed index key', async () => {
    const { db, parameters } = scriptedDb({ fallback: [] });
    const repo = makeCompaniesRepo(db, noNaturalPersonForms);
    const meili = meiliWith([indexHit({ docKey: 'Atelier 2816464 SRL', cuis: [] })], [CONTROL_7]);
    const result = await repo.resolveByName('atelier', 8, meili.client, PUBLISHED_SCOPE);
    expect(result._unsafeUnwrap().hits).toEqual([]);
    expect(JSON.stringify(parameters)).not.toContain('2816464');
  });

  it.each([
    { localForm: 'SRL', inMask: false, name: 'Synthetic S.R.L.', expected: 'Cluj' },
    { localForm: 'PFA', inMask: false, name: 'Synthetic PFA', expected: undefined },
    { localForm: 'SRL', inMask: true, name: 'Synthetic S.R.L.', expected: undefined },
    { localForm: 'SRL', inMask: false, name: null, expected: undefined },
  ])(
    'links a county only to a displayable registry name $localForm (masked in other edition $inMask)',
    async ({ localForm, inMask, name, expected }) => {
      const { db, statements } = scriptedDb({
        profile: {
          name,
          p_legal_form: localForm,
          p_eligibility_reason: 'eligible',
          registry_county: 'JUDEȚUL CLUJ',
        },
      });
      const repo = makeCompaniesRepo(db, {
        naturalPersonCodes: async () => ok(new Set(inMask ? ['2816464'] : [])),
      });
      const meili = meiliWith([indexHit()], [CONTROL_7]);
      // By its code: a name that is served masked is not found by a part of it.
      const result = await repo.resolveByName('2816464', 2, meili.client, PUBLISHED_SCOPE);
      const hit = result._unsafeUnwrap().hits[0];
      expect(hit).toBeDefined();
      expect(hit?.registryCounty).toBe(expected);
      const [query] = statements.filter((s) => s.includes('onrc_published_profiles'));
      expect(query).toContain("p.legal_person_eligibility = 'eligible'");
      expect(query).toContain(
        "p.county_basis in ('single_observation', 'consistent_observations')"
      );
      expect(query).toContain("p.name_basis in ('single_observation', 'consistent_observations')");
      expect(query).toContain("t.privacy_class = 'public'");
      expect(statements).toHaveLength(2);
    }
  );
  it.each(['the index', 'the table'])(
    'finds a name that is served masked in full or by its code only, from %s',
    async (from) => {
      const row = {
        ...FALLBACK_ROW,
        name: 'TESTESCU QARBIN PFA',
        normalized_name: 'testescu qarbin',
      };
      const { db } = scriptedDb({ fallback: [row], validation: row });
      const repo = makeCompaniesRepo(db, {
        naturalPersonCodes: async () => ok(new Set([row.cui])),
      });
      const meili = meiliWith(from === 'the index' ? [indexHit()] : [], [CONTROL_7]);
      const found = async (q: string) =>
        (await repo.resolveByName(q, 8, meili.client, PUBLISHED_SCOPE))
          ._unsafeUnwrap()
          .hits.map((hit) => hit.cui);
      for (const q of ['testescu qarbin', 'Qarbin Testescu PFA', row.cui])
        expect(await found(q), q).toEqual([row.cui]);
      for (const q of ['testescu', 'testescu qarbi', 'testescu qarbin ana'])
        expect(await found(q), q).toEqual([]);
    }
  );
  it('shows the company of a surname behind many names that are served masked', async () => {
    const people = Array.from({ length: 45 }, (_, n) => ({
      cui: String(9900000 + n),
      name: `TESTESCU QARBIN${'A'.repeat(n)} PFA`,
    }));
    const rows = [...people, { cui: VALIDATION_ROW.cui, name: 'TESTESCU SRL' }];
    const { db } = scriptedDb({ validation: rows });
    const repo = makeCompaniesRepo(db, {
      naturalPersonCodes: async () => ok(new Set(people.map((row) => row.cui))),
    });
    const hits = rows.map((row) => indexHit({ docKey: row.cui, cuis: [row.cui] }));
    const found = await repo.resolveByName(
      'testescu',
      10,
      meiliWith(hits, [CONTROL_7]).client,
      PUBLISHED_SCOPE
    );
    expect(found._unsafeUnwrap().hits.map((hit) => hit.cui)).toEqual([VALIDATION_ROW.cui]);
  });

  it('accepts the engine candidates for the pinned published scope, labelled from the edition', async () => {
    const meili = meiliWith([indexHit()], [CONTROL_7]);
    const { db, statements } = scriptedDb();
    const repo = makeCompaniesRepo(db, noNaturalPersonForms, { meiliEntitiesIndex: 'entities' });
    const res = await repo.resolveByName('dedeman', 8, meili.client, PUBLISHED_SCOPE);

    expect(meili.searchEntities).toHaveBeenCalledWith('dedeman', 'entities', {
      policy: 'baseline',
      filter: ['privacy_class = "public"', 'roles IN ["company"]'],
      limit: 50,
    });
    expect(meili.readGenerationControl).toHaveBeenCalledTimes(2);
    expect(meili.readGenerationControl).toHaveBeenCalledWith('entities');
    // Search-index text is never a label: the edition's qualified name is.
    expect(res._unsafeUnwrap()).toEqual({
      hits: [NAME_HIT('DEDEMAN S.R.L.', 'onrc_edition', 0.66)],
      degraded: false,
    });
    expect(statements.some((s) => s.includes(' ilike '))).toBe(false);
  });

  it('a witnessed zero takes the existing fallback as a healthy (not degraded) answer', async () => {
    const meili = meiliWith([], [CONTROL_7]);
    const { db, statements } = scriptedDb({ fallback: [] });
    const repo = makeCompaniesRepo(db, noNaturalPersonForms, { meiliEntitiesIndex: 'entities' });
    expect(
      (await repo.resolveByName('zzz', 8, meili.client, PUBLISHED_SCOPE))._unsafeUnwrap()
    ).toEqual({
      hits: [],
      degraded: false,
    });
    expect(statements.filter((s) => s.includes(' ilike '))).toHaveLength(1);
  });

  it('drops an engine candidate whose CUI fails the kind=company validation', async () => {
    const meili = meiliWith([indexHit({ docKey: '4305857', cuis: ['4305857'] })], [CONTROL_7]);
    const { db } = scriptedDb({ fallback: [] });
    const repo = makeCompaniesRepo(db, noNaturalPersonForms, { meiliEntitiesIndex: 'entities' });
    // The validation answers only 2816464, so 4305857 is not a company: the
    // fallback answers (empty here), and the witnessed engine is not degraded.
    expect(
      (await repo.resolveByName('cluj', 8, meili.client, PUBLISHED_SCOPE))._unsafeUnwrap()
    ).toEqual({ hits: [], degraded: false });
  });
});

describe('resolveByName when the generation is not witnessed current', () => {
  it.each([
    ['no control document', [null]],
    ['a client without the exact control read', 'absent'],
    ['a malformed control', [{ ...CONTROL_7, onrc_edition_id: '07' }]],
    ['a generation changed between the two reads', [CONTROL_7, CONTROL_7_NEXT]],
  ] as const)(
    '%s: the engine candidates are not accepted; the bounded fallback answers degraded',
    async (_label, controls) => {
      const meili = meiliWith([indexHit()], controls === 'absent' ? 'absent' : [...controls]);
      const { db, statements } = scriptedDb();
      const repo = makeCompaniesRepo(db, noNaturalPersonForms, { meiliEntitiesIndex: 'entities' });
      const res = await repo.resolveByName('dedeman', 8, meili.client, PUBLISHED_SCOPE);
      expect(res._unsafeUnwrap()).toEqual({
        hits: [NAME_HIT('DEDEMAN S.R.L.', 'onrc_edition', 1)],
        degraded: true,
      });
      // No validation of engine candidates ran: only the fallback scan did.
      expect(statements.filter((s) => s.includes(' ilike '))).toHaveLength(1);
      expect(statements.filter((s) => s.includes('"cui" in'))).toHaveLength(0);
    }
  );

  it('keeps witnessed candidates on a scope change and flags them as degraded', async () => {
    const meili = meiliWith([indexHit()], [CONTROL_7]);
    const { db, statements } = scriptedDb();
    const repo = makeCompaniesRepo(db, noNaturalPersonForms, { meiliEntitiesIndex: 'entities' });
    // MOVED_SCOPE: edition 7, publication epoch 4 (everything else equal).
    const res = await repo.resolveByName('dedeman', 8, meili.client, MOVED_SCOPE);
    expect(res._unsafeUnwrap()).toEqual({
      hits: [NAME_HIT('DEDEMAN S.R.L.', 'onrc_edition', 0.66)],
      degraded: true,
    });
    expect(statements.some((s) => s.includes(' ilike '))).toBe(false);
  });

  it('a stale zero is never a healthy zero', async () => {
    const meili = meiliWith([], [CONTROL_7]);
    const { db } = scriptedDb({ fallback: [] });
    const repo = makeCompaniesRepo(db, noNaturalPersonForms, { meiliEntitiesIndex: 'entities' });
    expect((await repo.resolveByName('zzz', 8, meili.client, MOVED_SCOPE))._unsafeUnwrap()).toEqual(
      { hits: [], degraded: true }
    );
  });

  it.each([UNPUBLISHED_SCOPE, WITHDRAWN_SCOPE, UNAVAILABLE_SCOPE])(
    'refuses name resolution before search or fallback when the registry is $state',
    async (scope) => {
      const meili = meiliWith([indexHit()], [CONTROL_7]);
      const { db, statements } = scriptedDb();
      const repo = makeCompaniesRepo(db, noNaturalPersonForms, { meiliEntitiesIndex: 'entities' });
      const res = await repo.resolveByName('dedeman', 8, meili.client, scope);
      expect(res.isErr() && res.error.type).toBe('ServiceUnavailable');
      expect(res.isErr() && res.error.message).toContain('company names cannot be evaluated');
      expect(statements).toEqual([]);
      expect(meili.searchEntities).not.toHaveBeenCalled();
      expect(meili.readGenerationControl).not.toHaveBeenCalled();
    }
  );

  it('an engine failure is degraded and reads the control once (nothing to witness)', async () => {
    const meili = meiliWith('down', [CONTROL_7]);
    const { db } = scriptedDb({ fallback: [] });
    const repo = makeCompaniesRepo(db, noNaturalPersonForms, { meiliEntitiesIndex: 'entities' });
    expect(
      (await repo.resolveByName('cluj', 8, meili.client, PUBLISHED_SCOPE))._unsafeUnwrap().degraded
    ).toBe(true);
    expect(meili.searchEntities).toHaveBeenCalledTimes(1);
    expect(meili.readGenerationControl).toHaveBeenCalledTimes(1);
  });

  it('reports degraded when no engine is configured at all', async () => {
    const { db } = scriptedDb({ fallback: [] });
    const repo = makeCompaniesRepo(db, noNaturalPersonForms, { meiliEntitiesIndex: 'entities' });
    expect(
      (await repo.resolveByName('cluj', 8, null, PUBLISHED_SCOPE))._unsafeUnwrap().degraded
    ).toBe(true);
  });
});

describe('the bounded pg fallback is deterministic (CQA-28)', () => {
  const row = (cui: string, name: string) => ({
    cui,
    name: name.toUpperCase(),
    normalized_name: name,
    county_name: null,
  });
  // Three prefix matches (each scores the clamped 1) and one interior match.
  const ROWS = [
    row('9000006', 'dacia gama srl'),
    row('31000002', 'auto dacia srl'),
    row('14000001', 'dacia alfa srl'),
    row('2000003', 'dacia beta srl'),
  ];
  const resolve = async (rows: readonly unknown[], limit = 8) => {
    const { db, statements, parameters } = scriptedDb({ fallback: rows });
    const repo = makeCompaniesRepo(db, noNaturalPersonForms, { meiliEntitiesIndex: 'entities' });
    const res = await repo.resolveByName('dacia', limit, null, PUBLISHED_SCOPE);
    return { hits: res._unsafeUnwrap().hits, statements, parameters };
  };

  it('caps the scan at the first 200 matches in unique-CUI order', async () => {
    const { statements, parameters } = await resolve(ROWS);
    const at = statements.flatMap((s, i) => (s.includes(' ilike ') ? [i] : []));
    expect(at).toHaveLength(1);
    const i = at[0] ?? -1;
    const limit = / order by "cui" limit \$(\d+)$/u.exec(statements[i] ?? '');
    expect(limit).not.toBeNull();
    expect(parameters[i]?.[Number(limit?.[1]) - 1]).toBe(200);
  });

  it('breaks equal scores by CUI whatever order the rows arrive in', async () => {
    const forward = await resolve(ROWS);
    const reversed = await resolve([...ROWS].reverse());
    expect(forward.hits.map((h) => [h.cui, h.confidence])).toEqual([
      ['14000001', 1],
      ['2000003', 1],
      ['9000006', 1],
      ['31000002', 1 / 6 + 1 / 15],
    ]);
    expect(reversed.hits).toEqual(forward.hits);
  });

  it('the result cap keeps the same leading candidates', async () => {
    const { hits } = await resolve([...ROWS].reverse(), 2);
    expect(hits.map((h) => h.cui)).toEqual(['14000001', '2000003']);
  });
});
