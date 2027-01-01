/**
 * Word search on the legal-v2 test indexes: the query bodies, the index
 * contract guard, hit grouping into acts, hydration from legal_v2 and the
 * bridged post-filters.
 */

import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { searchLegal } from '@/modules/legal/core/usecases.js';
import { mergeBridgedAct } from '@/modules/legal/core/v2/bridge.js';
import {
  V2_BRIDGED_FILTER_CAVEAT,
  V2_FULL_NAME_WORDS,
  V2_NAME_WINDOW,
  buildV2ActsBody,
  buildV2UnitsBody,
  contentWords,
  passesBridgedFilters,
  rankV2Acts,
  searchLegalV2Engine,
  splitV2Filter,
  type LegalV2HitVerifier,
  type LegalV2SearchEngine,
  type V2EngineHit,
} from '@/modules/legal/core/v2/search.js';
import { makeLegalV2SearchEngine } from '@/modules/legal/shell/repo/v2/search-engine-v2.js';
import { sharedUses } from '@/modules/legal/shell/repo/v2/search-verify-v2.js';
import { type FilterInput, upstreamError } from '@/modules/shared/index.js';

import type { LegalActsRepo } from '@/modules/legal/core/ports.js';
import type { LegalActSummary } from '@/modules/legal/core/types.js';
import type { PassageAct } from '@/modules/legal/core/v2/search-passages.js';

const act = (id: string, status: string | null) =>
  mergeBridgedAct(
    {
      actId: id,
      actNaturalKey: `k${id}`,
      actType: 'lege',
      actNumber: id,
      actYear: 2020,
      issuerSlug: 'parlamentul',
      displayCitation: `Legea nr. ${id}/2020`,
      ended: false,
    },
    status === null
      ? null
      : {
          status: status as never,
          statusStated: true,
          statusEvidence: {},
          entryIntoForce: null,
          inDegree: 1,
        }
  );

const hit = (actId: string, citationPath: string | null = null, formId = '77'): V2EngineHit => ({
  actId,
  score: 1,
  citationPath,
  headingPath: null,
  snippet: citationPath === null ? null : `<em>${citationPath}</em>`,
  uses: [{ formId, unitId: '5', provisionSeq: 1, charStart: 0, charEnd: 10, contentKey: 'k1:a' }],
});

describe('query bodies', () => {
  it('filters public documents and the act facts the index holds', () => {
    const split = splitV2Filter(
      { actType: { in: ['lege'] }, issuerSlug: { eq: 'parlamentul' }, year: { eq: 2015 } },
      true
    );
    expect(split.unsupported).toEqual([]);
    const body = JSON.stringify(buildV2UnitsBody('impozit', split.engine, 100));
    expect(body).toContain('{"term":{"privacy_class":"public"}}');
    expect(body).toContain('{"terms":{"act_type":["lege"]}}');
    expect(body).toContain('{"terms":{"issuer_slug":["parlamentul"]}}');
    expect(body).toContain('{"term":{"act_year":2015}}');
    expect(body).toContain('"text.folded^0.5"');
    expect(body).not.toContain('knn');
    // a passage is shown only when its entry's text comes with it
    expect(buildV2UnitsBody('impozit', {}, 5)['_source']).toContain('text');
    expect(JSON.stringify(buildV2ActsBody('codul fiscal', {}, 20))).toContain('act_name^1.5');
  });

  it('keeps status, domain and category for the hydrated page, and refuses what it cannot express', () => {
    const split = splitV2Filter(
      { status: { in: ['abrogat'] }, domain: { in: ['fiscal-si-bugetar'] } },
      true
    );
    expect(split.status).toEqual(['abrogat']);
    expect(split.domain).toEqual(['fiscal-si-bugetar']);
    expect(JSON.stringify(split.engine)).toBe('{}');
    expect(splitV2Filter({ q: { eq: 'x' } }, true).unsupported).toEqual(['q']);
  });

  it('treats an act the old corpus lacks as status necunoscut for the historical gate', () => {
    const live = splitV2Filter({}, false);
    expect(passesBridgedFilters(act('1', null), null, live)).toBe(true);
    expect(passesBridgedFilters(act('2', 'abrogat'), null, live)).toBe(false);
    const domain = splitV2Filter({ domain: { in: ['sanatate'] } }, true);
    const summary = { domains: ['sanatate'], documentCategory: null } as unknown as LegalActSummary;
    expect(passesBridgedFilters(act('3', 'in-vigoare'), summary, domain)).toBe(true);
    expect(passesBridgedFilters(act('4', null), null, domain)).toBe(false);
  });
});

describe('contentWords', () => {
  it('leaves out the words that name no act', () => {
    expect(contentWords('legea privind Codul de procedură penală')).toBe(
      'legea Codul procedură penală'
    );
    expect(contentWords('Constituția României')).toBe('Constituția');
    expect(contentWords('OUG nr. 57/2019')).toBe('OUG 57 2019');
  });
  it('keeps a query of such words alone', () => {
    expect(contentWords('România')).toBe('România');
    expect(contentWords('de la')).toBe('de la');
    expect(contentWords('')).toBe('');
  });
  it('asks the names for any word, or for every content word', () => {
    const asked = (everyWord?: boolean) =>
      JSON.stringify(buildV2ActsBody('codul de procedură penală', { year: 2010 }, 20, everyWord));
    expect(asked()).toContain('"query":"codul de procedură penală"');
    expect(asked()).toContain('"operator":"or"');
    expect(asked(true)).toContain('"query":"codul procedură penală"');
    expect(asked(true)).toContain('"operator":"and"');
    for (const body of [asked(), asked(true)]) expect(body).toContain('{"act_year":2010}');
  });
});

describe('ranking', () => {
  const text = (id: string, path = 'art:1') => hit(id, path);
  const hits = (...ids: string[]) => ids.map((id) => hit(id));

  it('puts three names that hold every word first, then names and texts in turn', () => {
    const names = hits('1', '2', '3', '4', '5', '6');
    const texts = [text('7'), text('7', 'art:3'), text('5'), text('8')];
    // the passages of one act take one place of the text list
    expect(rankV2Acts(names, names, texts).order).toEqual(['1', '2', '3', '4', '7', '5', '6', '8']);
  });

  it('puts the best name first although only others hold every word', () => {
    const some = (id: string, score: number): V2EngineHit => ({ ...hit(id), score });
    const ranked = rankV2Acts(
      [some('1', 9), some('4', 5), some('2', 4)],
      [some('2', 3), some('3', 2), some('5', 2), some('6', 2)],
      [text('7'), text('8')]
    );
    // names that hold every word stand before those that hold some
    expect(ranked.order).toEqual(['1', '2', '3', '5', '6', '7', '4', '8']);
    // the score of the words, where the act has one
    expect(ranked.scores.get('2')).toBe(4);
    expect(ranked.scores.get('3')).toBe(2);
  });

  it('takes names that hold some of the words in turn with the texts when none holds them all', () => {
    const ranked = rankV2Acts(hits('1', '2', '3'), [], [text('7'), text('8')]);
    expect(ranked.order).toEqual(['1', '7', '2', '8', '3']);
  });

  it('puts the best text match on the page however many names match', () => {
    const names = hits(...Array.from({ length: 50 }, (_, n) => String(100 + n)));
    const place = (some: V2EngineHit[], full: V2EngineHit[]) =>
      rankV2Acts(some, full, [text('7')]).order.indexOf('7') + 1;
    expect(place(names, [])).toBe(2);
    expect(place(names, names)).toBe(5);
    expect(place([], [])).toBe(1);
  });
});

describe('sharedUses', () => {
  const uses = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ ...hit('1').uses[0]!, formId: String(i + 1) }));
  const taken = (max: number, ...counts: number[]) =>
    sharedUses(
      counts.map((n, key) => ({ key, actId: '1', uses: uses(n) })),
      max
    ).map((u) => `${String(u.key)}:${u.use.formId}`);

  it('takes the first use of every hit before any second one', () => {
    expect(taken(5, 3, 1, 2)).toEqual(['0:1', '1:1', '2:1', '0:2', '2:2']);
    expect(taken(99, 2, 1)).toEqual(['0:1', '1:1', '0:2']);
    // a wording that stands in 285 versions leaves every other hit its place
    expect(taken(100, 285, ...Array.from({ length: 99 }, () => 1))).toHaveLength(100);
    expect(taken(100, 285, ...Array.from({ length: 99 }, () => 1))).toContain('99:1');
  });
  it('leaves out a use without a whole range and answers nothing for none', () => {
    const [use] = uses(1);
    const bad = [
      { ...use!, charStart: null },
      { ...use!, charStart: 5, charEnd: 5 },
      { ...use!, charStart: -1 },
    ];
    expect(sharedUses([{ key: 0, actId: '1', uses: bad }], 9)).toEqual([]);
    expect(sharedUses([], 9)).toEqual([]);
  });
});

describe('the engine transport', () => {
  const answer = (hits: unknown[]) =>
    JSON.stringify({
      timed_out: false,
      _shards: { total: 1, successful: 1, failed: 0 },
      hits: { total: { value: hits.length, relation: 'eq' }, hits },
    });
  const mapping = (contract: string) =>
    JSON.stringify({
      idx: { mappings: { _meta: { index_contract: contract, built_at: '2026-11-18T10:00:00Z' } } },
    });

  it('reads the v2 indexes and refuses an index of another contract', async () => {
    const calls: string[] = [];
    const engine = makeLegalV2SearchEngine(
      { url: 'https://os', actsIndex: 'legal-v2-test-acts-20261118', unitsIndex: 'legal-sections' },
      (method, path) => {
        calls.push(`${method} ${path}`);
        if (path.endsWith('/_mapping')) {
          return Promise.resolve({
            status: 200,
            text: mapping(path.includes('acts') ? 'legal-v2-test/acts/1' : 'legal/sections/1'),
          });
        }
        return Promise.resolve({
          status: 200,
          text: answer([
            {
              _score: 2,
              _source: { act_id: 7, citation_path: 'art:1', level: 'article_part', text: 'a x' },
              highlight: { text: ['<em>x</em>'] },
            },
          ]),
        });
      }
    );
    const acts = await engine.searchActs('x', {}, 5);
    expect(acts._unsafeUnwrap()).toMatchObject({ total: 1, asOf: '2026-11-18T10:00:00Z' });
    expect(acts._unsafeUnwrap().hits[0]).toMatchObject({
      actId: '7',
      snippet: '<em>x</em>',
      before: 'a ',
      inArticle: true,
    });
    const units = await engine.searchUnits('x', {}, 5);
    expect(units._unsafeUnwrapErr().message).toContain('index is not legal-v2-test/units/1');
    expect(calls).toContain('GET /legal-v2-test-acts-20261118/_mapping');
  });

  it('asks again after a mapping read that failed, and keeps one that worked', async () => {
    let failing = true;
    let reads = 0;
    const engine = makeLegalV2SearchEngine(
      { url: 'https://os', actsIndex: 'legal-v2-test-acts-1', unitsIndex: 'u' },
      (_method, path) => {
        if (!path.endsWith('/_mapping')) return Promise.resolve({ status: 200, text: answer([]) });
        reads++;
        return Promise.resolve({
          status: failing ? 503 : 200,
          text: failing ? '' : mapping('legal-v2-test/acts/1'),
        });
      }
    );
    expect((await engine.searchActs('x', {}, 5)).isErr()).toBe(true);
    failing = false;
    for (let i = 0; i < 2; i++)
      expect((await engine.searchActs('x', {}, 5))._unsafeUnwrap().asOf).not.toBe('');
    expect(reads).toBe(2);
  });

  it('reads the text before a passage, and shows none that its text does not hold', async () => {
    const text = `${'x '.repeat(200)}unu doi trei patru cinci șase șapte\nopt impozitul pe teren`;
    const found = [
      { text, passage: 'impozitul pe <em>teren</em>' },
      { text, passage: 'unu <em>doi</em>' },
      { text, passage: 'alt <em>teren</em>' },
      { text: undefined, passage: '<em>teren</em>' },
    ];
    const engine = makeLegalV2SearchEngine(
      { url: 'https://os', actsIndex: 'legal-v2-test-acts-1', unitsIndex: 'legal-v2-test-units-1' },
      (_method, path) =>
        Promise.resolve({
          status: 200,
          text: path.endsWith('/_mapping')
            ? mapping('legal-v2-test/units/1')
            : answer(
                found.map((f) => ({
                  _score: 1,
                  _source: { act_id: 7, text: f.text },
                  highlight: { text: [f.passage] },
                }))
              ),
        })
    );
    const { hits } = (await engine.searchUnits('x', {}, 5))._unsafeUnwrap();
    // two hundred characters of it
    const read = text.slice(text.indexOf('impozitul') - 200, text.indexOf('impozitul'));
    expect(hits.map((h) => [h.snippet, h.before])).toEqual([
      ['impozitul pe <em>teren</em>', read],
      ['unu <em>doi</em>', 'x '.repeat(100)],
      [null, undefined],
      [null, undefined],
    ]);
  });

  it('takes a hit for an article by its level alone: an annex or a hit without a level is none', async () => {
    const levels = ['article', 'article_part', 'text_outside_articles', 'provision', undefined];
    const engine = makeLegalV2SearchEngine(
      { url: 'https://os', actsIndex: 'legal-v2-test-acts-1', unitsIndex: 'legal-v2-test-units-1' },
      (_method, path) =>
        Promise.resolve({
          status: 200,
          text: path.endsWith('/_mapping')
            ? mapping('legal-v2-test/units/1')
            : answer(levels.map((level) => ({ _score: 1, _source: { act_id: 7, level } }))),
        })
    );
    const { hits } = (await engine.searchUnits('x', {}, 5))._unsafeUnwrap();
    expect(hits.map((h) => h.inArticle === true)).toEqual([true, true, false, false, false]);
  });

  it('accepts an answer without a total when the leg did not count', async () => {
    const engine = makeLegalV2SearchEngine(
      { url: 'https://os', actsIndex: 'legal-v2-test-acts-1', unitsIndex: 'u' },
      (_method, path) =>
        Promise.resolve(
          path.endsWith('/_mapping')
            ? { status: 200, text: mapping('legal-v2-test/acts/1') }
            : {
                status: 200,
                text: JSON.stringify({
                  _shards: { total: 1, successful: 1, failed: 0 },
                  hits: { hits: [{ _score: 1, _source: { act_id: 3 } }] },
                }),
              }
        )
    );
    expect((await engine.searchActs('x', {}, 5))._unsafeUnwrap()).toMatchObject({
      total: null,
      totalExhaustive: false,
    });
    expect(JSON.stringify(buildV2ActsBody('x', {}, 5))).toContain('"track_total_hits":false');
    expect(JSON.stringify(buildV2UnitsBody('x', {}, 5, false))).toContain(
      '"track_total_hits":false'
    );
  });

  it.each(['POST', 'GET'])('keeps a %s transport exception private', async (failingMethod) => {
    const cause = new Error('private-network-fixture');
    const engine = makeLegalV2SearchEngine(
      { url: 'https://os', actsIndex: 'a', unitsIndex: 'u' },
      async (method) => {
        if (method === failingMethod) throw cause;
        return { status: 200, text: answer([]) };
      }
    );
    const failure = (await engine.searchActs('example', {}, 5))._unsafeUnwrapErr();
    expect(failure).toMatchObject({ type: 'Upstream', service: 'opensearch', cause });
    expect(failure.message).not.toContain(cause.message);
  });

  it('fails on a 403, never substituting an answer', async () => {
    const engine = makeLegalV2SearchEngine(
      { url: 'https://os', actsIndex: 'a', unitsIndex: 'u' },
      () => Promise.resolve({ status: 403, text: '{}' })
    );
    expect((await engine.searchActs('x', {}, 5))._unsafeUnwrapErr().message).toContain('http 403');
  });
});

describe('searchLegalV2Engine', () => {
  /** `full`: the names that hold every word. */
  const engine = (
    names: V2EngineHit[],
    unitHits: V2EngineHit[],
    full: V2EngineHit[] = []
  ): LegalV2SearchEngine => ({
    searchActs: (_q, _f, _size, everyWord) => {
      const hits = everyWord === true ? full : names;
      return Promise.resolve(
        ok({ hits, total: hits.length, totalExhaustive: true, asOf: '2026-11-18' })
      );
    },
    searchUnits: () =>
      Promise.resolve(ok({ hits: unitHits, total: 40, totalExhaustive: true, asOf: '2026-11-18' })),
  });
  const repo = (
    known: ReturnType<typeof act>[],
    summaries: ReadonlyMap<string, LegalActSummary> = new Map()
  ): LegalActsRepo =>
    ({
      findActsByIds: (ids: readonly string[]) =>
        Promise.resolve(ok(known.filter((a) => ids.includes(a.actId)))),
      versionProvenanceForActs: () => Promise.resolve(ok(new Map())),
      // Summaries are read by act; a path through the default form would trip these.
      canonicalDocumentsForActs: () => Promise.reject(new Error('read through the default form')),
      summariesForDocuments: () => Promise.reject(new Error('read through the default form')),
      summariesForActs: (ids: readonly string[]) =>
        Promise.resolve(ok(new Map([...summaries].filter(([id]) => ids.includes(id))))),
    }) as unknown as LegalActsRepo;

  /** Every act open, none on sanctions and none about single persons, unless named. */
  const passageActs =
    (not: Record<string, Partial<PassageAct>> = {}) =>
    (ids: readonly string[]) =>
      Promise.resolve(
        ok(
          new Map(
            ids.map(
              (id) =>
                [
                  id,
                  { open: true, sanctions: false, individual: false, aid: false, ...not[id] },
                ] as const
            )
          )
        )
      );

  /** Verifies the uses whose form id is in `servable`; drops the rest. Form 70's are points, not articles. */
  const verifier = (servable: readonly string[]): LegalV2HitVerifier => ({
    verifyUses: (candidates) =>
      Promise.resolve(
        ok(
          new Map(
            candidates.flatMap((c) => {
              const use = c.uses.find((u) => servable.includes(u.formId));
              return use === undefined
                ? []
                : [
                    [
                      c.key,
                      {
                        use,
                        path: use.provisionSeq === null ? null : `b${use.formId}`,
                        composed: false,
                        ordinal: 0,
                        compositionDigest: null,
                        charStart: 21,
                        charEnd: 24,
                        // The verified occurrence's own facts.
                        address: use.provisionSeq === null ? null : `art:v${use.formId}`,
                        label: use.provisionSeq === null ? null : 'Articolul verificat',
                        inArticle: use.provisionSeq !== null && use.formId !== '70',
                        sameWording: use.formId === '77' || use.formId === '70',
                        servedForm: {
                          versionKind: 'consolidare',
                          versionDate: '2024-03-01',
                          sourceUrl: null,
                          amendedAfterPublication: null,
                          latestConsolidationDate: null,
                          latestConsolidationLoaded: false,
                          documentId: `f${use.formId}`,
                          caveat: 'unofficial_consolidation',
                          portalLabelRaw: null,
                          portalLabelDate: '2024-03-01',
                        },
                      },
                    ] as const,
                  ];
            })
          )
        )
      ),
  });

  it('signals an additional public act only after filtering and deduplication', async () => {
    const check = async (extra: V2EngineHit[], channel: 'auto' | 'sections' = 'auto') => {
      const result = await searchLegalV2Engine(
        {
          engine: engine([hit('1'), ...extra], [hit('3', 'art:9', 'unverified')], [hit('1')]),
          acts: repo([act('1', 'in-vigoare'), act('2', 'abrogat'), act('3', 'in-vigoare')]),
          passageActs: passageActs(),
          verifier: verifier(['77']),
          clientBaseUrl: 'https://fixture.invalid',
        },
        { q: 'poduri', filter: {}, channel, includeHistorical: false, limit: 1 }
      );
      const value = result._unsafeUnwrap();
      expect(value.acts.map((h) => h.act.actId)).toEqual(['1']);
      expect(value.actsTotal).toBeNull();
      expect(value.totalsExhaustive).toBe(false);
      return value.moreVerifiedActs;
    };
    expect(await check([])).toBeUndefined();
    expect(await check([hit('1'), hit('2'), hit('9')])).toBeUndefined();
    expect(await check([hit('1'), hit('3')])).toBe(true);
    expect(await check([hit('3')], 'sections')).toBeUndefined();
  });

  it('hydrates acts from legal_v2 and post-filters bridged status, counting nothing it drops', async () => {
    const res = await searchLegalV2Engine(
      {
        engine: engine([hit('1'), hit('2')], [hit('3', 'art:4'), hit('9', 'art:1')]),
        acts: repo([act('1', 'in-vigoare'), act('2', 'abrogat'), act('3', null)]),
        verifier: verifier(['77']),
        passageActs: passageActs(),
        clientBaseUrl: 'https://t',
      },
      { q: 'x', filter: {}, channel: 'auto', includeHistorical: false, limit: 20 }
    );
    const value = res._unsafeUnwrap();
    expect(value.acts.map((h) => h.act.actId)).toEqual(['1', '3']);
    expect(value.unhydratedHits).toBe(0);
    // Displayed fields come from the verified occurrence, not the index doc.
    expect(
      value.sections.map((s) => [
        s.actId,
        s.sectionKey,
        s.nodePath,
        s.nodeLabel,
        s.documentId,
        s.snippet,
      ])
    ).toEqual([['3', 'art:v77', 'b77', 'Articolul verificat', 'f77', '<em>art:4</em>']]);
    expect(value.sections[0]).toMatchObject({ charStart: 21, charEnd: 24 });
    expect(value.sections[0]?.portalDeepLink).toBe(
      `https://t/legislation/acts/3?doc=${encodeURIComponent('"f77"')}`
    );
    expect(value.sections[0]?.servedForm).toMatchObject({
      documentId: 'f77',
      caveat: 'unofficial_consolidation',
      portalLabelDate: '2024-03-01',
    });
    expect(value).toMatchObject({
      engine: 'opensearch',
      actsTotal: null,
      sectionsTotal: null,
      totalsExhaustive: false,
      degraded: false,
    });
    expect(value.caveats).toContain('semantic search unavailable');
    // leaving repealed acts out by default is no filter of the caller's
    expect(value.caveats).not.toContain(V2_BRIDGED_FILTER_CAVEAT);
  });

  it('ranks after the filters: a repealed act neither takes a place nor decides which names count', async () => {
    const find = async (limit: number) =>
      (
        await searchLegalV2Engine(
          {
            engine: engine([hit('1'), hit('2'), hit('4')], [hit('3', 'art:4')], [hit('1')]),
            acts: repo([
              act('1', 'abrogat'),
              ...['2', '3', '4'].map((id) => act(id, 'in-vigoare')),
            ]),
            verifier: verifier(['77']),
            passageActs: passageActs(),
            clientBaseUrl: 'https://t',
          },
          { q: 'x', filter: {}, channel: 'auto', includeHistorical: false, limit }
        )
      )
        ._unsafeUnwrap()
        .acts.map((h) => h.act.actId);
    expect(await find(20)).toEqual(['2', '3', '4']);
    expect(await find(2)).toEqual(['2', '3']);
  });

  describe('a search that is the everyday name of a law', () => {
    const law = (citation: string, status = 'in-vigoare') => ({
      ...act('32323', status),
      displayCitation: citation,
    });
    const find = async (
      q: string,
      named: ReturnType<typeof law>,
      names: V2EngineHit[] = [hit('2')],
      over: Partial<Parameters<typeof searchLegalV2Engine>[1]> = {}
    ) =>
      (
        await searchLegalV2Engine(
          {
            engine: engine(names, [hit('3', 'art:4')]),
            acts: repo([named, act('2', 'in-vigoare'), act('3', 'in-vigoare')]),
            verifier: verifier(['77']),
            passageActs: passageActs(),
            clientBaseUrl: 'https://t',
          },
          { q, filter: {}, channel: 'auto', includeHistorical: false, limit: 20, ...over }
        )
      )
        ._unsafeUnwrap()
        .acts.map((h) => h.act.actId);
    const served = law('Legea nr. 53/2003');

    it('shows that law first, found by the index or not, and once', async () => {
      expect(await find('Codul Muncii', served)).toEqual(['32323', '2', '3']);
      expect(await find('codul muncii', served, [hit('2'), hit('32323')])).toEqual([
        '32323',
        '2',
        '3',
      ]);
      expect(await find('codul muncii', served, undefined, { limit: 2 })).toEqual(['32323', '2']);
    });

    it('changes no other search', async () => {
      expect(await find('codul muncii concediu', served)).toEqual(['2', '3']);
      // a filter of any kind, also one that the law itself would pass
      for (const filter of [{ year: { eq: 2020 } }, { status: { in: ['in-vigoare'] } }])
        expect(await find('codul muncii', served, undefined, { filter })).toEqual(['2', '3']);
      expect(await find('codul muncii', served, undefined, { channel: 'sections' })).toEqual([
        '2',
        '3',
      ]);
    });

    it('does not show an act that is served under another citation, or that is repealed', async () => {
      expect(await find('codul muncii', law('Legea nr. 1/2020'))).toEqual(['2', '3']);
      expect(await find('codul muncii', law('Legea nr. 53/2003', 'abrogat'))).toEqual(['2', '3']);
    });
  });

  it('serves no wording it cannot verify, and drops an act reached only through it', async () => {
    const res = await searchLegalV2Engine(
      {
        engine: engine([], [hit('3', 'art:4', '66'), hit('4', 'art:9', '77')]),
        acts: repo([act('3', 'in-vigoare'), act('4', 'in-vigoare')]),
        verifier: verifier(['77']),
        passageActs: passageActs(),
        clientBaseUrl: 'https://t',
      },
      { q: 'x', filter: {}, channel: 'auto', includeHistorical: true, limit: 20 }
    );
    const value = res._unsafeUnwrap();
    expect(value.acts.map((h) => h.act.actId)).toEqual(['4']);
    expect(value.sections.map((s) => s.snippet)).toEqual(['<em>art:9</em>']);
    expect(JSON.stringify(value)).not.toContain('art:4');
  });

  it('merges the act amendment facts into the section provenance, and withholds a snippet of other wording', async () => {
    const prov = {
      versionKind: 'consolidare',
      versionDate: '2024-03-01',
      sourceUrl: null,
      amendedAfterPublication: 5,
      latestConsolidationDate: '2025-01-01',
      latestConsolidationLoaded: true,
    };
    const res = await searchLegalV2Engine(
      {
        engine: engine([], [hit('3', 'art:4', '78')]),
        acts: {
          ...repo([act('3', 'in-vigoare')]),
          versionProvenanceForActs: () => Promise.resolve(ok(new Map([['3', prov]]))),
        },
        verifier: verifier(['78']),
        passageActs: passageActs(),
        clientBaseUrl: 'https://t',
      },
      { q: 'x', filter: {}, channel: 'auto', includeHistorical: true, limit: 20 }
    );
    const section = res._unsafeUnwrap().sections[0];
    expect(section?.servedForm).toMatchObject({
      documentId: 'f78',
      amendedAfterPublication: 5,
      latestConsolidationDate: '2025-01-01',
    });
    expect(section?.snippet).toBeNull();
  });

  it('keeps the bridged summary by act, so a domain filter keeps an act without a readable default form', async () => {
    // Act 10 has a readable older form only; act 12 has no v2 text. Both have a bridged summary.
    const fiscal = {
      domains: ['fiscal-si-bugetar'],
      documentCategory: 'cod',
    } as unknown as LegalActSummary;
    const res = await searchLegalV2Engine(
      {
        engine: engine([hit('12')], [hit('10', 'art:2', '110')]),
        acts: repo(
          [act('10', 'in-vigoare'), act('12', 'in-vigoare'), act('13', 'in-vigoare')],
          new Map([
            ['10', fiscal],
            ['12', fiscal],
          ])
        ),
        verifier: verifier(['110']),
        passageActs: passageActs(),
        clientBaseUrl: 'https://t',
      },
      {
        q: 'x',
        filter: { domain: { in: ['fiscal-si-bugetar'] } },
        channel: 'auto',
        includeHistorical: true,
        limit: 20,
      }
    );
    const value = res._unsafeUnwrap();
    expect(value.caveats).toContain(V2_BRIDGED_FILTER_CAVEAT);
    expect(value.acts.map((h) => [h.act.actId, h.summary?.domains])).toEqual([
      ['12', ['fiscal-si-bugetar']],
      ['10', ['fiscal-si-bugetar']],
    ]);
    expect(value.sections.map((s) => [s.actId, s.documentId])).toEqual([['10', 'f110']]);
  });

  it('fails closed on a repo without by-act summaries', async () => {
    const legacy: LegalActsRepo = { ...repo([act('1', 'in-vigoare')]) };
    delete legacy.summariesForActs;
    const res = await searchLegalV2Engine(
      {
        engine: engine([hit('1')], []),
        acts: legacy,
        verifier: verifier([]),
        passageActs: passageActs(),
        clientBaseUrl: 'https://t',
      },
      { q: 'x', filter: {}, channel: 'auto', includeHistorical: true, limit: 5 }
    );
    expect(res._unsafeUnwrapErr()).toMatchObject({ type: 'ServiceUnavailable' });
  });

  it('reads the outline for each returned section, at most four at a time, and keeps the order', async () => {
    let open = 0;
    let most = 0;
    const asked: string[] = [];
    const ids = Array.from({ length: 12 }, (_, n) => String(n + 1));
    const res = await searchLegalV2Engine(
      {
        engine: engine(
          [],
          ids.map((id) => hit(id, `art:${id}`))
        ),
        acts: repo(ids.map((id) => act(id, 'in-vigoare'))),
        verifier: {
          ...verifier(['77']),
          confirmPath: async (actId) => {
            asked.push(actId);
            open += 1;
            most = Math.max(most, open);
            await new Promise((resolve) => setTimeout(resolve, 12 - Number(actId)));
            open -= 1;
            return ok(actId === '3' ? null : `b${actId}`);
          },
        },
        passageActs: passageActs(),
        clientBaseUrl: 'https://t',
      },
      { q: 'x', filter: {}, channel: 'auto', includeHistorical: true, limit: 11 }
    );
    const value = res._unsafeUnwrap();
    expect(most).toBe(4);
    expect(asked).toHaveLength(11);
    // an act whose section the outline does not confirm stays, without that section
    expect(value.acts.map((h) => h.act.actId)).toEqual(ids.slice(0, 11));
    expect(value.sections.map((s) => s.nodePath)).toEqual(
      ids
        .slice(0, 11)
        .filter((id) => id !== '3')
        .map((id) => `b${id}`)
    );
  });

  describe('which passage is shown (owner, 2026-12-24)', () => {
    const inside = (id: string, snippet: string): V2EngineHit => ({
      ...hit(id, 'art:1'),
      snippet,
      inArticle: true,
    });
    /** An annex is a provision of its own, and no article. */
    const annex = (id: string, snippet: string): V2EngineHit => ({
      ...hit(id, 'anexa:1'),
      snippet,
    });
    const outside = (id: string, snippet: string): V2EngineHit => ({
      ...hit(id),
      snippet,
      uses: [
        {
          formId: '77',
          unitId: '5',
          provisionSeq: null,
          charStart: 3,
          charEnd: 9,
          contentKey: null,
        },
      ],
    });
    const search = async (
      hits: V2EngineHit[],
      facts: Parameters<typeof passageActs>[0] | 'fails' = {},
      q = 'impozit teren'
    ) =>
      (
        await searchLegalV2Engine(
          {
            engine: engine([], hits),
            acts: repo(['1', '2', '3', '4'].map((id) => act(id, 'in-vigoare'))),
            verifier: verifier(['77', '70']),
            passageActs:
              facts === 'fails'
                ? () => Promise.resolve(err(upstreamError('no facts', 'x')))
                : passageActs(facts),
            clientBaseUrl: 'https://t',
          },
          { q, filter: {}, channel: 'auto', includeHistorical: true, limit: 20 }
        )
      )._unsafeUnwrap();
    const shown = (r: Awaited<ReturnType<typeof search>>) => ({
      acts: r.acts.map((h) => h.act.actId),
      passages: r.sections.map((x) => [x.actId, x.snippet, x.nodePath, x.nodeLabel]),
    });

    it('shows text outside articles of an open act, without a path or a label', async () => {
      const r = await search([outside('1', 'impozitul pe <em>teren</em>')]);
      expect(shown(r)).toEqual({
        acts: ['1'],
        passages: [['1', 'impozitul pe <em>teren</em>', null, null]],
      });
      expect(r.sections[0]).toMatchObject({
        documentId: 'f77',
        sectionKey: 'unit:5:at:3',
        charStart: 21,
      });
    });

    it('is no hit through such text when the act is not open', async () => {
      const hits = [outside('1', 'impozit'), inside('2', 'impozit')];
      expect(shown(await search(hits, { 1: { open: false }, 2: { open: false } }))).toEqual({
        acts: ['2'],
        passages: [['2', 'impozit', 'b77', 'Articolul verificat']],
      });
    });

    it('takes a place for an article when the index and the provision agree', async () => {
      const point = (id: string, snippet: string): V2EngineHit => {
        const found = inside(id, snippet);
        return { ...found, uses: found.uses.map((use) => ({ ...use, formId: '70' })) };
      };
      const hits = [
        point('1', 'impozit'),
        point('2', 'impozit'),
        point('3', 'proprietar Xantor <em>Maria</em>'),
        inside('4', 'impozit'),
      ];
      expect(shown(await search(hits, { 1: { open: false }, 4: { open: false } }))).toEqual({
        acts: ['1', '2', '3', '4'],
        passages: [
          ['2', 'impozit', 'b70', 'Articolul verificat'],
          ['3', null, 'b70', 'Articolul verificat'],
          ['4', 'impozit', 'b77', 'Articolul verificat'],
        ],
      });
    });

    it('keeps the act of an article that has no provision, without its passage', async () => {
      const hits = [{ ...outside('1', 'impozit'), inArticle: true }];
      expect(shown(await search(hits, { 1: { open: false } }))).toEqual({
        acts: ['1'],
        passages: [],
      });
    });

    it('judges a passage with the words before it', async () => {
      const hits = [
        { ...inside('1', 'Xantor, impozit'), before: 'reprezentată de dl. ' },
        { ...inside('2', 'Xantor, impozit'), before: 'reprezentată de comisie. ' },
      ];
      const r = await search(hits, { 1: { open: false }, 2: { open: false } });
      expect(r.sections.map((x) => [x.actId, x.snippet])).toEqual([
        ['1', null],
        ['2', 'Xantor, impozit'],
      ]);
    });

    it('keeps the act and the place, not the passage that names a person', async () => {
      const named = 'proprietar Xantor <em>Maria</em>';
      const hits = [outside('1', named), inside('2', named), inside('3', named)];
      expect(shown(await search(hits, { 3: { open: false } }))).toEqual({
        acts: ['1', '2', '3'],
        passages: [
          ['1', null, null, null],
          ['2', named, 'b77', 'Articolul verificat'],
          ['3', null, 'b77', 'Articolul verificat'],
        ],
      });
    });

    it('takes an annex for text outside articles, with its path and label', async () => {
      const passages = async (...args: Parameters<typeof search>) =>
        shown(await search(...args)).passages;
      const path = ['b77', 'Articolul verificat'];
      expect(await passages([annex('1', 'impozitul')])).toEqual([['1', 'impozitul', ...path]]);
      expect(await passages([annex('1', 'Popescu Ion')])).toEqual([['1', null, ...path]]);
      expect(await passages([annex('1', 'impozitul')], {}, 'Popescu Ion')).toEqual([]);
      // an act that is not open: found as before, without the place
      const closed = shown(await search([annex('1', 'impozitul')], { 1: { open: false } }));
      expect(closed).toEqual({ acts: ['1'], passages: [] });
    });

    it('asks the outline for no path of text outside every provision, and keeps the passage', async () => {
      const asked: string[] = [];
      const value = (
        await searchLegalV2Engine(
          {
            engine: engine([], [outside('1', 'a'), annex('2', 'b')]),
            acts: repo(['1', '2'].map((id) => act(id, 'in-vigoare'))),
            verifier: {
              ...verifier(['77']),
              confirmPath: (actId) => {
                asked.push(actId);
                return Promise.resolve(ok(`p${actId}`));
              },
            },
            passageActs: passageActs(),
            clientBaseUrl: 'https://t',
          },
          { q: 'x', filter: {}, channel: 'auto', includeHistorical: true, limit: 5 }
        )
      )._unsafeUnwrap();
      expect(asked).toEqual(['2']);
      expect(value.sections.map((s) => [s.actId, s.nodePath, s.snippet])).toEqual([
        ['1', null, 'a'],
        ['2', 'p2', 'b'],
      ]);
    });

    it('gives the act alone when the search is a person', async () => {
      const hits = [outside('1', 'impozit'), inside('2', 'impozit')];
      expect(shown(await search(hits, {}, 'Popescu Ion'))).toEqual({
        acts: ['1', '2'],
        passages: [['2', 'impozit', 'b77', 'Articolul verificat']],
      });
    });

    it('takes the first three passages that can be shown, whatever stands before them', async () => {
      const hits = [
        ...['a', 'b', 'c'].map((t) => outside('1', t)),
        ...['d', 'e', 'f', 'g'].map((t) => inside('1', t)),
      ];
      const passages = shown(await search(hits, {}, 'Popescu Ion')).passages;
      expect(passages.map(([, text]) => text)).toEqual(['d', 'e', 'f']);
    });

    it('shows no passage of an act about single persons, and keeps the act and the place', async () => {
      const pardon = 'Xantor Qvelbec, condamnat la 2 ani închisoare';
      const hits = [inside('1', pardon), inside('2', pardon), outside('3', pardon)];
      const facts = {
        1: { open: false, individual: true },
        3: { open: false, individual: true },
      };
      expect(shown(await search(hits, facts))).toEqual({
        acts: ['1', '2'],
        passages: [
          ['1', null, 'b77', 'Articolul verificat'],
          ['2', pardon, 'b77', 'Articolul verificat'],
        ],
      });
    });

    it('shows no passage of an act on sanctions', async () => {
      const hits = [outside('1', 'impozit'), inside('2', 'impozit')];
      const both = { 1: { sanctions: true }, 2: { sanctions: true } };
      expect(shown(await search(hits, both)).passages.map(([id, text]) => [id, text])).toEqual([
        ['1', null],
        ['2', null],
      ]);
    });

    it('still answers when the facts cannot be read, without a passage', async () => {
      const hits = [outside('1', 'impozit'), inside('2', 'impozit')];
      expect(shown(await search(hits, 'fails'))).toEqual({
        acts: ['2'],
        passages: [['2', null, 'b77', 'Articolul verificat']],
      });
    });
  });

  it('reads fifty names whatever the page holds, serves at most fifty acts, and no ended one', async () => {
    const ids = Array.from({ length: 60 }, (_, n) => String(n + 1));
    const asked: unknown[] = [];
    const find = async (limit: number, q = 'x') =>
      (
        await searchLegalV2Engine(
          {
            engine: {
              ...engine([], []),
              searchActs: (_q, f, size, everyWord) => {
                asked.push([f, size, everyWord === true]);
                return Promise.resolve(
                  ok({
                    hits: ids.map((id) => hit(id)),
                    total: null,
                    totalExhaustive: false,
                    asOf: '2026-11-18',
                  })
                );
              },
            },
            acts: repo(
              ids.map((id) => ({ ...act(id, 'in-vigoare'), ...(id === '2' && { ended: true }) }))
            ),
            verifier: verifier([]),
            passageActs: passageActs(),
            clientBaseUrl: 'https://t',
          },
          { q, filter: { year: { eq: 2020 } }, channel: 'auto', includeHistorical: true, limit }
        )
      )
        ._unsafeUnwrap()
        .acts.map((h) => h.act.actId);
    expect(await find(2)).toEqual(['1', '3']);
    expect(asked).toEqual([
      [{ year: 2020 }, V2_NAME_WINDOW, false],
      [{ year: 2020 }, V2_NAME_WINDOW, true],
    ]);
    expect(await find(200)).toHaveLength(50);
    expect(await find(0)).toHaveLength(1);
    expect(V2_NAME_WINDOW).toBeGreaterThanOrEqual(50);
    // a pasted paragraph is no name: only its words are looked for (the engine allows 1,024 clauses)
    expect(V2_FULL_NAME_WORDS).toBeLessThanOrEqual(60);
    asked.length = 0;
    await find(
      2,
      Array.from({ length: V2_FULL_NAME_WORDS + 1 }, (_, n) => `w${String(n)}`).join(' ')
    );
    expect(asked).toEqual([[{ year: 2020 }, V2_NAME_WINDOW, false]]);
  });

  it('returns acts alone when documents are asked for', async () => {
    const value = (
      await searchLegalV2Engine(
        {
          engine: engine([], [hit('4', 'art:9')]),
          acts: repo([act('4', 'in-vigoare')]),
          verifier: verifier(['77']),
          passageActs: passageActs(),
          clientBaseUrl: 'https://t',
        },
        { q: 'x', filter: {}, channel: 'docs', includeHistorical: true, limit: 5 }
      )
    )._unsafeUnwrap();
    expect(value.acts.map((h) => h.act.actId)).toEqual(['4']);
    expect(value.sections).toEqual([]);
  });

  it('passes a failure of the second name query through', async () => {
    const res = await searchLegalV2Engine(
      {
        engine: {
          ...engine([hit('4')], []),
          searchActs: (_q, _f, _size, everyWord) =>
            Promise.resolve(
              everyWord === true
                ? err(upstreamError('boom', 'opensearch'))
                : ok({ hits: [hit('4')], total: null, totalExhaustive: false, asOf: '2026-11-18' })
            ),
        },
        acts: repo([act('4', 'in-vigoare')]),
        verifier: verifier([]),
        passageActs: passageActs(),
        clientBaseUrl: 'https://t',
      },
      { q: 'x', filter: {}, channel: 'auto', includeHistorical: true, limit: 5 }
    );
    expect(res._unsafeUnwrapErr().message).toContain('boom');
  });

  it('passes an engine failure through', async () => {
    const failing: LegalV2SearchEngine = {
      searchActs: () => Promise.resolve(err(upstreamError('boom', 'opensearch'))),
      searchUnits: () =>
        Promise.resolve(ok({ hits: [], total: 0, totalExhaustive: true, asOf: 'x' })),
    };
    const res = await searchLegalV2Engine(
      {
        engine: failing,
        acts: repo([]),
        verifier: verifier([]),
        passageActs: passageActs(),
        clientBaseUrl: 'https://t',
      },
      { q: 'x', filter: {}, channel: 'docs', includeHistorical: true, limit: 5 }
    );
    expect(res.isErr()).toBe(true);
  });
});

describe('fail closed without the v2 indexes', () => {
  it('answers ServiceUnavailable for words, never the legacy retrieval or the embedder', async () => {
    const touched: string[] = [];
    const trap = new Proxy(
      {},
      {
        get: (_t, prop) => {
          touched.push(String(prop));
          return () => Promise.reject(new Error(`touched ${String(prop)}`));
        },
      }
    );
    const res = await searchLegal(
      {
        retrieval: trap as never,
        acts: trap as never,
        synthetic: trap as never,
        capabilities: trap as never,
        embeddingModel: 'm',
        semanticReady: true,
        clientBaseUrl: 'https://t',
        v2Mode: true,
      },
      { q: 'impozit pe venit', filter: {}, channel: 'auto', includeHistorical: false, limit: 5 }
    );
    expect(res._unsafeUnwrapErr()).toMatchObject({ type: 'ServiceUnavailable' });
    expect(touched).toEqual([]);
  });
});

describe('searchLegal input bounds', () => {
  const search = async (q: string, filter: FilterInput = {}) => {
    let requests = 0;
    const engine = makeLegalV2SearchEngine(
      { url: 'https://engine.test', actsIndex: 'acts', unitsIndex: 'units' },
      () => {
        requests += 1;
        return Promise.resolve({ status: 500, text: '' });
      }
    );
    const res = await searchLegal(
      { v2Mode: true, v2Search: { engine }, acts: {}, clientBaseUrl: 'https://t' } as never,
      { q, filter, channel: 'auto', includeHistorical: false, limit: 5 }
    );
    return { error: res._unsafeUnwrapErr(), requests };
  };
  const list = (n: number) => Array.from({ length: n }, (_, i) => `v${String(i)}`);

  it.each<[string, string, FilterInput]>([
    ['a text of 4,096 bytes', 'a'.repeat(4096), {}],
    ['100 values', 'codul', { actType: { in: list(100) }, issuerSlug: { in: list(100) } }],
    ['a value of 1,024 characters', 'codul', { issuerSlug: { eq: 'i'.repeat(1024) } }],
  ])('sends %s to the engine', async (_name, q, filter) => {
    expect((await search(q, filter)).requests).toBeGreaterThan(0);
  });

  it.each<[string, string, string, FilterInput]>([
    ['a text of 4,097 bytes', 'q', 'a'.repeat(4097), {}],
    ['a text of 2,049 two-byte letters', 'q', 'ă'.repeat(2049), {}],
    ['a filter text of 4,097 bytes', 'q', 'codul', { q: { contains: 'a'.repeat(4097) } }],
    ['101 act types', 'actType', 'codul', { actType: { in: list(101) } }],
    ['101 issuers', 'issuerSlug', 'codul', { issuerSlug: { in: list(101) } }],
    ['a long issuer', 'issuerSlug', 'codul', { issuerSlug: { eq: 'i'.repeat(1025) } }],
    ['a long act type', 'actType', 'codul', { actType: { in: ['lege', 'i'.repeat(1025)] } }],
    ['101 excluded types', 'actType', 'codul', { exclude: { actType: { in: list(101) } } }],
    [
      '101 values beside a citation',
      'issuerSlug',
      'legea 31/1990',
      { issuerSlug: { in: list(101) } },
    ],
  ])('refuses %s, naming the field', async (_name, field, q, filter) => {
    expect(await search(q, filter)).toMatchObject({
      error: { type: 'InvalidInput', field },
      requests: 0,
    });
  });
});
