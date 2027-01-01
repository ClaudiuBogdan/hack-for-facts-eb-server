/**
 * Legal — `searchLegal` usecase routing (mocked ports). Covers:
 *  - identifier router: a clean citation short-circuits to the act card (NO embed);
 *  - semantic OFF → qVec=null + "semantic search unavailable" caveat (lexical path);
 *  - semantic ON → embeds with the `search_query:` prefix, passes the vector down;
 *  - channel routing (sections vs docs vs auto).
 */

import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { LEGAL_ORIGINAL_TEXT_CAVEAT } from '@/modules/legal/core/provenance.js';
import { searchLegal, type LegalSearchDeps } from '@/modules/legal/core/usecases.js';
import {
  upstreamError,
  type ApiError,
  type CapabilityResolver,
  type SyntheticClient,
} from '@/modules/shared/index.js';

import type { LegalActsRepo, LegalRetrievalRepo } from '@/modules/legal/core/ports.js';
import type {
  LegalAct,
  LegalActCard,
  LegalDocHit,
  LegalSectionHit,
  LegalVersionProvenance,
} from '@/modules/legal/core/types.js';

const card: LegalActCard = {
  actId: '66150',
  actNaturalKey: 'lege:227:2015:',
  actType: 'lege',
  actNumber: '227',
  actYear: 2015,
  issuerSlug: 'parlamentul',
  canonicalDocumentId: '171282',
  displayCitation: 'Legea nr. 227/2015',
  status: 'abrogat-partial',
  statusEvidence: {},
  entryIntoForce: '2015-09-10',
  inDegree: 2621,
  canonical: null,
  summary: null,
  aliases: ['codul fiscal'],
  citationKeys: [],
  versionCount: 2,
  amendedAfterPublication: 295,
};

/** The card's plain act, as `findActsByCitationNumber` returns it. */
const asAct = (c: LegalActCard): LegalAct => ({
  actId: c.actId,
  actNaturalKey: c.actNaturalKey,
  actType: c.actType,
  actNumber: c.actNumber,
  actYear: c.actYear,
  issuerSlug: c.issuerSlug,
  canonicalDocumentId: c.canonicalDocumentId,
  displayCitation: c.displayCitation,
  status: c.status,
  statusEvidence: c.statusEvidence,
  entryIntoForce: c.entryIntoForce,
  inDegree: c.inDegree,
});

/** Seven "Ordinul nr. 1/2020" of seven issuers (production acts, in_degree desc). */
const ordin1of2020 = ['103577', '103638', '103694', '103756', '103982', '103990', '105085'].map(
  (actId, i): LegalActCard => ({
    ...card,
    actId,
    actNaturalKey: `ordin:1:2020:issuer-${String(i)}`,
    actType: 'ordin',
    actNumber: '1',
    actYear: 2020,
    issuerSlug: `issuer-${String(i)}`,
    displayCitation: 'Ordinul nr. 1/2020',
    status: 'in-vigoare',
    inDegree: 10 - i,
    aliases: [],
  })
);

const capabilities = (semantic: boolean): CapabilityResolver => ({
  engines: { meili: true, opensearch: true },
  forDomain: () => ({ semantic }),
});

const provenance: LegalVersionProvenance = {
  versionKind: 'corp',
  versionDate: '2015-09-10',
  sourceUrl: 'https://legislatie.just.ro/Public/DetaliiDocument/171282',
  amendedAfterPublication: 295,
  latestConsolidationDate: null,
  latestConsolidationLoaded: false,
};

const makeDeps = (over: {
  semanticReady?: boolean;
  getActCard?: LegalActsRepo['getActCard'];
  findActsByCitationNumber?: LegalActsRepo['findActsByCitationNumber'];
  versionProvenanceForActs?: LegalActsRepo['versionProvenanceForActs'];
  searchSections?: LegalRetrievalRepo['searchSections'];
  searchDocs?: LegalRetrievalRepo['searchDocs'];
  embed?: SyntheticClient['embed'];
}): LegalSearchDeps => {
  const sections: readonly LegalSectionHit[] = [];
  const docs: readonly LegalDocHit[] = [];
  return {
    retrieval: {
      searchSections:
        over.searchSections ??
        (async (): Promise<Result<readonly LegalSectionHit[], ApiError>> => ok(sections)),
      searchDocs:
        over.searchDocs ??
        (async (): Promise<Result<readonly LegalDocHit[], ApiError>> => ok(docs)),
      // The SQL search paths never hydrate engine keys — a call here would mean
      // the usecase took the engine branch, which these tests do not exercise.
      hydrateSections: () => {
        throw new Error('hydrateSections is not under test');
      },
    },
    acts: {
      getActCard:
        over.getActCard ?? (async (): Promise<Result<LegalActCard | null, ApiError>> => ok(null)),
      findActsByCitationNumber:
        over.findActsByCitationNumber ??
        (async (): Promise<Result<readonly LegalAct[], ApiError>> => ok([])),
      versionProvenanceForActs:
        over.versionProvenanceForActs ??
        (async (
          actIds: readonly string[]
        ): Promise<Result<ReadonlyMap<string, LegalVersionProvenance>, ApiError>> =>
          ok(new Map(actIds.map((id) => [id, provenance])))),
    } as unknown as LegalActsRepo,
    synthetic: {
      embed:
        over.embed ??
        (async (): Promise<Result<readonly number[], ApiError>> => ok([0.1, 0.2, 0.3])),
    } as unknown as SyntheticClient,
    capabilities: capabilities(over.semanticReady ?? true),
    embeddingModel: 'nomic-embed-text-v1.5',
    semanticReady: over.semanticReady ?? true,
    clientBaseUrl: 'https://transparenta.eu',
  };
};

describe('searchLegal — identifier router', () => {
  it('a clean citation short-circuits to the act card (no embed call)', async () => {
    const embed = vi.fn();
    const deps = makeDeps({
      getActCard: async () => ok({ ...card, everydayName: 'Codul fiscal' }),
      findActsByCitationNumber: async () => ok([asAct(card)]),
      embed: embed,
    });
    const res = await searchLegal(deps, {
      q: 'legea 227/2015',
      filter: {},
      channel: 'auto',
      includeHistorical: false,
      limit: 5,
    });
    expect(res.isOk()).toBe(true);
    const out = res._unsafeUnwrap();
    expect(out.acts).toHaveLength(1);
    expect(out.acts[0]?.act.actId).toBe('66150');
    expect(out.acts[0]?.act.everydayName).toBe('Codul fiscal');
    expect(out.caveats[0]).toContain('295 de referințe de modificare/completare');
    expect(embed).not.toHaveBeenCalled();
  });

  it('labels ranked text results after an exact citation misses', async () => {
    const deps = makeDeps({
      searchDocs: async () => ok([{ act: asAct(card), summary: null, score: 1, provenance: null }]),
    });
    const result = (
      await searchLegal(deps, {
        q: 'legea 9/2025',
        filter: {},
        channel: 'docs',
        includeHistorical: false,
        limit: 5,
      })
    )._unsafeUnwrap();
    expect(result.acts[0]?.act.displayCitation).toBe(card.displayCitation);
    expect(result.caveats).toContainEqual(expect.stringContaining('potriviri după text'));
    expect(result.caveats.join(' ')).not.toContain('eligibil');
  });

  const repeatedYear = {
    q: 'Legea 227/2015',
    filter: { year: { eq: 2015 } },
    channel: 'docs' as const,
    includeHistorical: false,
    limit: 3,
  };

  it.each([
    { filter: { year: { eq: 2016 } } },
    { filter: { year: { eq: 2015, gte: 2014 } } },
    { filter: { ...repeatedYear.filter, status: { in: ['abrogat'] } } },
    { filter: { ...repeatedYear.filter, exclude: { year: { eq: 2015 } } } },
    { filter: { ...repeatedYear.filter, q: { contains: 'other' } } },
    { channel: 'sections' as const },
    { q: 'Legea 227/2015 art. 1' },
  ])('keeps additional constraints on the ordinary path: %j', async (change) => {
    let calls = 0;
    const deps = makeDeps({
      findActsByCitationNumber: async () => {
        calls++;
        return ok([]);
      },
    });
    await searchLegal(deps, { ...repeatedYear, ...change });
    expect(calls).toBe(0);
  });

  it('only treats a repeated year as redundant for a complete eligible citation set', async () => {
    const repealed: LegalActCard = { ...card, status: 'abrogat' };
    const ranked = { ...asAct(card), actId: 'other' };
    const read = async (
      rows: LegalAct[],
      hydrated: LegalActCard | null,
      includeHistorical = false
    ) => {
      const deps = makeDeps({
        findActsByCitationNumber: async () => ok(rows),
        getActCard: async () => ok(hydrated),
        searchDocs: async () => ok([{ act: ranked, summary: null, score: 1, provenance: null }]),
      });
      const result = (
        await searchLegal(deps, { ...repeatedYear, includeHistorical })
      )._unsafeUnwrap();
      return result.acts.map((h) => h.act.actId);
    };
    // A joint order may carry the citation as a secondary identity.
    for (const primary of [{ actYear: 2016 }, { actType: 'ordin' }, { actNumber: '1' }]) {
      expect(await read([{ ...card, ...primary }], card)).toEqual(['other']);
    }
    expect(await read([repealed], repealed)).toEqual(['other']);
    expect(await read([repealed], repealed, true)).toEqual([card.actId]);
    expect(await read([card, { ...repealed, actId: '2' }], card)).toEqual(['other']);
    expect(
      await read(
        Array.from({ length: 26 }, (_, i) => ({ ...card, actId: String(i) })),
        card
      )
    ).toEqual(['other']);
    for (const stale of [
      null,
      repealed,
      { ...card, ended: true },
      { ...card, actYear: 2016 },
      { ...card, actId: '2' },
    ]) {
      expect(await read([card], stale)).toEqual(['other']);
    }
  });

  it('a filter.q never rides the shortcut — it is a second text constraint (I-21)', async () => {
    const getActCard = vi.fn(async () => ok(card));
    const deps = makeDeps({ getActCard });
    const res = await searchLegal(deps, {
      q: 'legea 227/2015',
      filter: { q: { contains: 'ZZZ_NONMATCH_LEGAL_AUDIT_20261015' } },
      channel: 'docs',
      includeHistorical: false,
      limit: 1,
    });
    expect(getActCard).not.toHaveBeenCalled();
    if (res.isOk()) {
      expect(res.value.acts.map((hit) => hit.act.actId)).not.toContain('66150');
    }
  });
});

describe('searchLegal — a citation number is a candidate set (I-21)', () => {
  const byId = new Map(ordin1of2020.map((c) => [c.actId, c]));
  const ordinDeps = (
    rows: readonly LegalActCard[],
    searchDocs?: LegalRetrievalRepo['searchDocs']
  ) =>
    makeDeps({
      getActCard: async (ref) => ok(byId.get(ref.actId ?? '') ?? null),
      findActsByCitationNumber: async () => ok(rows.map(asAct)),
      ...(searchDocs === undefined ? {} : { searchDocs }),
    });
  const ask = (q: string, limit = 10, includeHistorical = false) => ({
    q,
    filter: {},
    channel: 'auto' as const,
    includeHistorical,
    limit,
  });

  it("puts the Government's own decision first when the citation names the Government", async () => {
    const other = { ...card, actId: '2', displayCitation: 'Hotărârea nr. 9/2022' };
    const hg = {
      ...card,
      actId: '1',
      displayCitation: 'HG nr. 9/2022',
      status: 'abrogat' as const,
    };
    const deps = makeDeps({
      getActCard: async (ref) => ok([other, hg].find((c) => c.actId === ref.actId) ?? null),
      findActsByCitationNumber: async () => ok([other, hg].map(asAct)),
    });
    const order = async (q: string) =>
      (await searchLegal(deps, ask(q)))._unsafeUnwrap().acts.map((hit) => hit.act.actId);
    expect(await order('HG9/2022')).toEqual(['1', '2']);
    expect(await order('hotărârea 9/2022')).toEqual(['2', '1']);
  });

  it('returns every holder of the number, with an exact total and an ambiguity caveat', async () => {
    const out = (await searchLegal(ordinDeps(ordin1of2020), ask('ordinul 1/2020')))._unsafeUnwrap();
    expect(out.acts.map((hit) => hit.act.actId)).toEqual(ordin1of2020.map((c) => c.actId));
    expect(out.actsTotal).toBe(7);
    expect(out.totalsExhaustive).toBe(true);
    expect(out.caveats[0]).toBe('Numărul 1/2020 desemnează 7 acte diferite; precizați emitentul.');
  });

  it('a page smaller than the set keeps the exact total', async () => {
    const out = (
      await searchLegal(ordinDeps(ordin1of2020), ask('Ordinul nr. 1/2020', 2))
    )._unsafeUnwrap();
    expect(out.acts).toHaveLength(2);
    expect(out.actsTotal).toBe(7);
    expect(out.totalsExhaustive).toBe(true);
  });

  it('a repeated year can count all issuers only when every card fits', async () => {
    const run = async (rows: LegalActCard[], limit: number) =>
      (
        await searchLegal(ordinDeps(rows), {
          ...ask('Ordinul 1/2020', limit),
          filter: { year: { eq: 2020 } },
        })
      )._unsafeUnwrap();
    const out = await run(ordin1of2020, 7);
    expect(out.acts).toHaveLength(7);
    expect(out.actsTotal).toBe(7);
    expect(out.totalsExhaustive).toBe(true);
    expect(out.caveats[0]).toContain('7 acte');

    for (const last of [ordin1of2020[6]!, { ...ordin1of2020[6]!, status: 'abrogat' as const }]) {
      const page = await run([...ordin1of2020.slice(0, 6), last], 2);
      expect(page.totalsExhaustive).toBe(false);
      expect(page.actsTotal).toBeNull();
    }
  });

  it('a set larger than the read is not exhaustive and has no total', async () => {
    const many = Array.from({ length: 26 }, (_, i): LegalActCard => ({
      ...ordin1of2020[0]!,
      actId: String(200000 + i),
    }));
    many.forEach((c) => byId.set(c.actId, c));
    const out = (await searchLegal(ordinDeps(many), ask('ordinul 1/2020', 5)))._unsafeUnwrap();
    expect(out.acts).toHaveLength(5);
    expect(out.actsTotal).toBeNull();
    expect(out.totalsExhaustive).toBe(false);
    // The caveat must not state an exact count the read did not establish.
    expect(out.caveats[0]).toBe(
      'Numărul 1/2020 desemnează cel puțin 25 acte diferite (lista este limitată); precizați emitentul.'
    );
  });

  it('finds the repealed holders too, those in force first', async () => {
    const rows: LegalActCard[] = [{ ...ordin1of2020[0]!, status: 'abrogat' }, ordin1of2020[1]!];
    byId.set(rows[0]!.actId, rows[0]!);
    const out = (await searchLegal(ordinDeps(rows), ask('ordinul 1/2020')))._unsafeUnwrap();
    expect(out.acts.map((hit) => [hit.act.actId, hit.act.status])).toEqual([
      ['103638', 'in-vigoare'],
      ['103577', 'abrogat'],
    ]);
    expect(out.actsTotal).toBe(2);
    byId.set(ordin1of2020[0]!.actId, ordin1of2020[0]!);
  });

  it('orders before it cuts: in force, then not known, then repealed', async () => {
    const statuses = ['abrogat', 'necunoscut', 'in-vigoare'] as const;
    const rows = statuses.map((status, i): LegalActCard => ({ ...ordin1of2020[i]!, status }));
    rows.forEach((row) => byId.set(row.actId, row));
    const shown = async (limit: number) => {
      const out = (
        await searchLegal(ordinDeps(rows), ask('ordinul 1/2020', limit))
      )._unsafeUnwrap();
      expect(out.actsTotal).toBe(3);
      return out.acts.map((hit) => hit.act.status);
    };
    expect(await shown(1)).toEqual(['in-vigoare']);
    expect(await shown(3)).toEqual(['in-vigoare', 'necunoscut', 'abrogat']);
    rows.forEach((row, i) => byId.set(row.actId, ordin1of2020[i]!));
  });

  it('a citation with a filter is a search by words, which leaves repealed acts out', async () => {
    const searchDocs = vi.fn(async () => ok([] as LegalDocHit[]));
    const query = { ...ask('ordinul 1/2020'), filter: { actType: { eq: 'ordin' } } };
    await searchLegal(ordinDeps(ordin1of2020, searchDocs), query);
    expect(searchDocs).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ includeHistorical: false })
    );
  });

  describe('a repealed act named by its number', () => {
    const law: LegalActCard = {
      ...card,
      actId: '50717',
      displayCitation: 'Legea nr. 50/1991',
      actNumber: '50',
      actYear: 1991,
      status: 'abrogat',
      amendedAfterPublication: 109,
    };
    // production: the code has a page of its own, whose act has no type, number or year
    const code: LegalActCard = {
      ...card,
      actId: '2861289',
      actType: 'doc',
      actNumber: '313329',
      actYear: null,
      displayCitation: 'Doc nr. 313329',
      canonical: {
        den: 'CODUL AMENAJĂRII TERITORIULUI, URBANISMULUI ȘI CONSTRUCȚIILOR din 5 august 2026',
      } as LegalActCard['canonical'],
    };
    const numbered: LegalActCard = {
      ...card,
      actId: '2861289',
      displayCitation: 'Legea nr. 9/2026',
    };
    const askLaw = async (
      statusEvidence: Record<string, unknown>,
      status = law.status,
      byAct = numbered
    ) => {
      const held = { ...law, status, statusEvidence };
      const searchDocs = vi.fn(async () => ok([] as LegalDocHit[]));
      const deps = makeDeps({
        getActCard: async (ref) => ok(ref.actId === byAct.actId ? byAct : held),
        findActsByCitationNumber: async () => ok([asAct(held)]),
        searchDocs,
      });
      const out = (await searchLegal(deps, ask('legea 50/1991')))._unsafeUnwrap();
      expect(out.acts.map((hit) => hit.act.actId)).toEqual(['50717']);
      expect(searchDocs).not.toHaveBeenCalled();
      return out.caveats[0];
    };

    it.each(['held_text', 'reviewed_text'])('says since when and by which act (%s)', async (s) => {
      const caveat = await askLaw({
        signal: s,
        effective_date: '2026-08-25',
        abrogated_by: [2861289],
      });
      expect(caveat).toBe(
        'Legea nr. 50/1991: status abrogat din 25 august 2026 prin Legea nr. 9/2026; ' +
          '109 referințe de modificare/completare.'
      );
    });

    it('names a repealing act without a citation by its title, not by its page number', async () => {
      const evidence = {
        signal: 'held_text',
        effective_date: '2026-08-25',
        abrogated_by: [2861289],
      };
      expect(await askLaw(evidence, 'abrogat', code)).toContain(
        'din 25 august 2026 prin CODUL AMENAJĂRII TERITORIULUI, URBANISMULUI ȘI CONSTRUCȚIILOR din 5 august 2026; '
      );
      const untitled = await askLaw(evidence, 'abrogat', { ...code, canonical: null });
      expect(untitled).toContain('status abrogat din 25 august 2026; 109');
    });

    it('does not name a repealing act that is not public', async () => {
      const caveat = await askLaw({
        signal: 'held_text',
        effective_date: '2026-06-01',
        abrogated_by: [],
      });
      expect(caveat).toContain('status abrogat din 1 iunie 2026; 109');
    });

    it('does not take the day or the act from old links', async () => {
      const caveat = await askLaw({
        signals: ['marker', 'edge'],
        effective_date: '2026-08-25',
        abrogated_by: [2861289, 7],
      });
      expect(caveat).toContain('status abrogat; 109');
    });

    it('says that an ordinance was rejected, and by which law', async () => {
      const caveat = await askLaw(
        { signal: 'reviewed_text', rejected_by: [2861289] },
        'iesit-din-vigoare'
      );
      expect(caveat).toContain('status iesit-din-vigoare, respinsă prin Legea nr. 9/2026; 109');
    });

    it('does not call a repeal that is still ahead a repeal', async () => {
      const caveat = await askLaw(
        { signal: 'reviewed_text', repealed_from: '2031-12-31', repealed_by: [2861289] },
        'modificat'
      );
      expect(caveat).toContain('status modificat; 109');
    });
  });

  it.each([
    'ordinul ministrului finanțelor nr. 1/2020',
    'legea 227/2015 și legea 95/2006',
    'legea 227/2015 art. 5',
  ])('"%s" is not one citation: no shortcut, the search path answers', async (q) => {
    const findActsByCitationNumber = vi.fn(async () => ok(ordin1of2020.map(asAct)));
    // Were the shortcut taken, the popular card would answer as exhaustive.
    const getActCard = vi.fn(async () => ok(ordin1of2020[0]!));
    const searchDocs = vi.fn(async () => ok([] as LegalDocHit[]));
    const deps = makeDeps({ findActsByCitationNumber, getActCard, searchDocs });
    const out = (await searchLegal(deps, ask(q)))._unsafeUnwrap();
    expect(findActsByCitationNumber).not.toHaveBeenCalled();
    expect(getActCard).not.toHaveBeenCalled();
    expect(searchDocs).toHaveBeenCalled();
    expect(out.totalsExhaustive).toBe(false);
  });
});

describe('searchLegal — semantic gating', () => {
  it('semantic OFF → null vector + caveat (lexical path)', async () => {
    const searchDocs = vi.fn(async () => ok([] as LegalDocHit[]));
    const deps = makeDeps({ semanticReady: false, searchDocs: searchDocs });
    const res = await searchLegal(deps, {
      q: 'cota de TVA',
      filter: {},
      channel: 'docs',
      includeHistorical: false,
      limit: 5,
    });
    expect(res.isOk()).toBe(true);
    expect(res._unsafeUnwrap().caveats).toContain('semantic search unavailable');
    // the repo was called with a null vector (lexical fallback)
    expect(searchDocs).toHaveBeenCalledWith(null, expect.anything());
  });

  it('semantic ON → embeds with the search_query: prefix and passes the vector', async () => {
    const embed = vi.fn(async () => ok([0.5, 0.6]));
    const searchSections = vi.fn(async () => ok([] as LegalSectionHit[]));
    const deps = makeDeps({
      semanticReady: true,
      embed: embed,
      searchSections: searchSections,
    });
    await searchLegal(deps, {
      q: 'cota de TVA',
      filter: {},
      channel: 'sections',
      includeHistorical: false,
      limit: 5,
    });
    expect(embed).toHaveBeenCalledWith('search_query: cota de TVA', 'nomic-embed-text-v1.5');
    expect(searchSections).toHaveBeenCalledWith([0.5, 0.6], expect.anything());
  });

  it('embed failure degrades to lexical + caveat (never errors)', async () => {
    const searchDocs = vi.fn(async () => ok([] as LegalDocHit[]));
    const deps = makeDeps({
      semanticReady: true,
      embed: async () => err(upstreamError('synthetic down', 'synthetic')),
      searchDocs: searchDocs,
    });
    const res = await searchLegal(deps, {
      q: 'cota de TVA',
      filter: {},
      channel: 'docs',
      includeHistorical: false,
      limit: 5,
    });
    expect(res.isOk()).toBe(true);
    expect(res._unsafeUnwrap().caveats).toContain('semantic search unavailable');
    // lexical fallback ran with a null vector
    expect(searchDocs).toHaveBeenCalledWith(null, expect.anything());
  });
});

describe('searchLegal — version provenance (§5.2-C honesty)', () => {
  const docHit: LegalDocHit = {
    act: {
      actId: '66150',
      actNaturalKey: 'lege:227:2015:',
      actType: 'lege',
      actNumber: '227',
      actYear: 2015,
      issuerSlug: 'parlamentul',
      canonicalDocumentId: '171282',
      displayCitation: 'Legea nr. 227/2015',
      status: 'in-vigoare',
      statusEvidence: {},
      entryIntoForce: '2015-09-10',
      inDegree: 2621,
    },
    summary: null,
    score: 0.8,
    provenance: null, // the repo leaves it null; the usecase fills it
  };

  it('attaches provenance to every hit and caveats the result set', async () => {
    const deps = makeDeps({ searchDocs: async () => ok([docHit]) });
    const res = await searchLegal(deps, {
      q: 'cota de TVA',
      filter: {},
      channel: 'docs',
      includeHistorical: false,
      limit: 5,
    });
    const out = res._unsafeUnwrap();
    expect(out.acts[0]?.provenance?.versionDate).toBe('2015-09-10');
    expect(out.acts[0]?.provenance?.amendedAfterPublication).toBe(295);
    expect(out.caveats).toContain(LEGAL_ORIGINAL_TEXT_CAVEAT);
  });

  it('resolves provenance for the whole result set in ONE batched call', async () => {
    const versionProvenanceForActs = vi.fn(async (actIds: readonly string[]) =>
      ok(new Map(actIds.map((id) => [id, provenance])))
    );
    const deps = makeDeps({
      searchDocs: async () => ok([docHit]),
      versionProvenanceForActs,
    });
    await searchLegal(deps, {
      q: 'cota de TVA',
      filter: {},
      channel: 'docs',
      includeHistorical: false,
      limit: 5,
    });
    expect(versionProvenanceForActs).toHaveBeenCalledTimes(1);
    expect(versionProvenanceForActs).toHaveBeenCalledWith(['66150']);
  });

  it('an empty result set carries no version caveat (no noise)', async () => {
    const deps = makeDeps({});
    const res = await searchLegal(deps, {
      q: 'nimic',
      filter: {},
      channel: 'auto',
      includeHistorical: false,
      limit: 5,
    });
    expect(res._unsafeUnwrap().caveats).not.toContain(LEGAL_ORIGINAL_TEXT_CAVEAT);
  });

  it('the citation short-circuit stamps the act card hit too', async () => {
    const deps = makeDeps({
      getActCard: async () => ok(card),
      findActsByCitationNumber: async () => ok([asAct(card)]),
    });
    const res = await searchLegal(deps, {
      q: 'legea 227/2015',
      filter: {},
      channel: 'auto',
      includeHistorical: false,
      limit: 5,
    });
    const out = res._unsafeUnwrap();
    expect(out.acts[0]?.provenance?.versionKind).toBe('corp');
    expect(out.caveats).toContain(LEGAL_ORIGINAL_TEXT_CAVEAT);
  });
});

describe('searchLegal — channel routing', () => {
  it('channel=sections only queries sections', async () => {
    const searchSections = vi.fn(async () => ok([] as LegalSectionHit[]));
    const searchDocs = vi.fn(async () => ok([] as LegalDocHit[]));
    const deps = makeDeps({
      searchSections: searchSections,
      searchDocs: searchDocs,
    });
    await searchLegal(deps, {
      q: 'tva',
      filter: {},
      channel: 'sections',
      includeHistorical: false,
      limit: 5,
    });
    expect(searchSections).toHaveBeenCalled();
    expect(searchDocs).not.toHaveBeenCalled();
  });
});
