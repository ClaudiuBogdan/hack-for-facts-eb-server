/**
 * I-20: an act's timeline merges its status events with EVERY incoming
 * modifica/completeaza/abroga reference. It used to read one 199-edge page and
 * drop the cursor, so the Fiscal Code's 325 references became 199 amendment
 * entries with no sign that any were missing.
 */
import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import {
  LEGAL_STATUS_EVENTS_BOUND,
  LEGAL_TIMELINE_EDGE_BOUND,
  type LegalIncomingEdge,
  type LegalStatusEvent,
  type LegalRelation,
} from '@/modules/legal/core/types.js';
import { getActTimeline } from '@/modules/legal/core/usecases.js';
import { makeLegalResolvers } from '@/modules/legal/shell/graphql/resolvers.js';
import { makeLegalMcpTools } from '@/modules/legal/shell/mcp/tools.js';
import { databaseError } from '@/modules/shared/index.js';

import type { LegalGraphRepo } from '@/modules/legal/core/ports.js';
import type { LegalRepoBase } from '@/modules/legal/core/repo-base.js';

const edge = (i: number): LegalIncomingEdge =>
  ({
    edge: { relation: 'modifica', targetRaw: `ref ${String(i)}` },
    sourceAct: {
      actId: String(1000 + i),
      actType: 'lege',
      displayCitation: `Act ${String(i)}`,
      entryIntoForce: null,
      issuerSlug: 'parlamentul-romaniei',
    },
  }) as unknown as LegalIncomingEdge;

/** A graph whose incoming edges arrive in 199-row pages, as the repo serves them. */
const pagedGraph = (
  total: number,
  make: (i: number) => LegalIncomingEdge = edge
): { graph: LegalGraphRepo; calls: (string | undefined)[] } => {
  const calls: (string | undefined)[] = [];
  const graph = {
    incomingRefs: async (
      _actId: string,
      _rel: unknown,
      page: { first: number; after?: string }
    ) => {
      calls.push(page.after);
      const start = page.after === undefined ? 0 : Number(page.after);
      const end = Math.min(start + page.first, total);
      const items = Array.from({ length: end - start }, (_, k) => make(start + k));
      return ok({ items, next: end < total ? String(end) : null });
    },
  } as unknown as LegalGraphRepo;
  return { graph, calls };
};

const LAW = {
  actId: '66150',
  actType: 'lege',
  issuerSlug: 'parlamentul-romaniei',
  statusEvidence: {},
};

const baseWith = (events: number, target: Record<string, unknown> | null = LAW): LegalRepoBase =>
  ({
    findActById: async () => ok(target),
    getStatusEvents: async () =>
      ok(
        Array.from(
          { length: events },
          (_, k): LegalStatusEvent =>
            ({
              eventId: String(k),
              actId: '66150',
              eventKind: 'modificare',
              effectiveDate: null,
              sourceActId: null,
              evidence: {},
              eventSource: 'portal',
            }) as unknown as LegalStatusEvent
        )
      ),
  }) as unknown as LegalRepoBase;

describe('getActTimeline — completeness (I-20)', () => {
  it('walks every page: 325 references all become amendment entries', async () => {
    const { graph, calls } = pagedGraph(325);
    const res = await getActTimeline(baseWith(279), graph, '66150');
    const timeline = res._unsafeUnwrap();
    expect(timeline.entries.filter((e) => e.kind === 'amendment')).toHaveLength(325);
    expect(timeline.entries.filter((e) => e.kind === 'status_event')).toHaveLength(279);
    expect(timeline.complete).toBe(true);
    expect(calls).toEqual([undefined, '199']);
  });

  it('the largest live act (3,200 references) is read completely', async () => {
    const { graph } = pagedGraph(3_200);
    const timeline = (await getActTimeline(baseWith(0), graph, '213501'))._unsafeUnwrap();
    expect(timeline.entries).toHaveLength(3_200);
    expect(timeline.complete).toBe(true);
  });

  it('keeps every edge, once, in page order', async () => {
    const { graph } = pagedGraph(600);
    const timeline = (await getActTimeline(baseWith(0), graph, '66150'))._unsafeUnwrap();
    const ids = timeline.entries.map((e) => e.relatedActId);
    expect(ids).toEqual(Array.from({ length: 600 }, (_, k) => String(1000 + k)));
  });

  it('enforces the edge bound exactly: at the bound complete, one past it not', async () => {
    const atBound = (
      await getActTimeline(baseWith(0), pagedGraph(LEGAL_TIMELINE_EDGE_BOUND).graph, '1')
    )._unsafeUnwrap();
    expect(atBound.entries).toHaveLength(LEGAL_TIMELINE_EDGE_BOUND);
    expect(atBound.complete).toBe(true);
    const past = (
      await getActTimeline(baseWith(0), pagedGraph(LEGAL_TIMELINE_EDGE_BOUND + 1).graph, '1')
    )._unsafeUnwrap();
    expect(past.entries).toHaveLength(LEGAL_TIMELINE_EDGE_BOUND);
    expect(past.complete).toBe(false);
  });

  it('fails instead of serving a partial timeline when a later page fails', async () => {
    const { graph } = pagedGraph(400);
    const failing = {
      incomingRefs: async (actId: string, rel: unknown, page: { first: number; after?: string }) =>
        page.after === undefined
          ? graph.incomingRefs(actId, rel as never, page)
          : err(databaseError('incomingRefs failed', new Error('boom'))),
    } as unknown as LegalGraphRepo;
    const res = await getActTimeline(baseWith(0), failing, '1');
    expect(res.isErr()).toBe(true);
  });

  it('says so when the status-event read reaches its bound', async () => {
    const { graph } = pagedGraph(0);
    const timeline = (
      await getActTimeline(baseWith(LEGAL_STATUS_EVENTS_BOUND), graph, '1')
    )._unsafeUnwrap();
    expect(timeline.complete).toBe(false);
  });
});

describe('timeline surfaces — one read, completeness exposed', () => {
  it('GraphQL timeline and timelineComplete share one read per act', async () => {
    const { graph, calls } = pagedGraph(250);
    const resolvers = makeLegalResolvers({
      acts: baseWith(3) as never,
      graph,
      outline: {} as never,
      render: {} as never,
      searchDeps: {} as never,
      resolveDeps: {} as never,
    }) as { LegalAct: Record<string, (parent: object) => Promise<unknown>> };
    const parent = { actId: '66150' };
    const [entries, complete] = await Promise.all([
      resolvers.LegalAct['timeline']?.(parent),
      resolvers.LegalAct['timelineComplete']?.(parent),
    ]);
    expect(entries).toHaveLength(253);
    expect(complete).toBe(true);
    expect(calls).toEqual([undefined, '199']);
  });

  it('the MCP timeline tool reports completeness', async () => {
    const { graph } = pagedGraph(LEGAL_TIMELINE_EDGE_BOUND + 1);
    const acts = {
      ...baseWith(0),
      resolveActRef: async () => ok({ actId: '1', displayCitation: 'Act 1' }),
      findActById: async () => ok({ actId: '1', displayCitation: 'Act 1', statusEvidence: {} }),
      resolveActCandidates: async () => ok([{ actId: '1', displayCitation: 'Act 1' }]),
    };
    const tool = makeLegalMcpTools({
      acts: acts as never,
      graph,
      outline: {} as never,
      searchDeps: {} as never,
      resolveDeps: {} as never,
      clientBaseUrl: 'https://transparenta.eu',
    }).find((t) => t.name === 'get_legal_act_timeline');
    const out = (await tool?.handler({ actId: '1' })) as {
      meta?: Record<string, unknown>;
      summary?: string;
    };
    expect(out.meta?.['complete']).toBe(false);
    expect(out.summary).toContain('incomplete');
  });
});

describe('getActTimeline — court reports are not amendments (I-28)', () => {
  // Issuers as stored in production (the scrapper's I-28 fixtures).
  const ISSUERS = {
    accounts: ['curtea-de-conturi', 'decizie'],
    appeal: ['curtea-de-apel-bucuresti-sectia-a-ii-a-penala', 'decizie'],
    ccr: ['curtea-constitutionala', 'decizie'],
    ccrPlenary: ['curtea-constitutionala', 'hotarare'],
    cedo: ['curtea-europeana-a-drepturilor-omului', 'hotarare'],
    contencios: [
      'curtea-de-apel-bucuresti-sectia-a-viii-a-contencios-administrativ-si-fiscal',
      'sentinta',
    ],
    csj: ['curtea-suprema-de-justitie', 'decizie'],
    csm: ['consiliul-superior-al-magistraturii', 'hotarare'],
    government: ['guvernul-romaniei', 'oug'],
    iccjContencios: [
      'inalta-curte-de-casatie-si-justitie-sectia-de-contencios-administrativ-si-fiscal',
      'decizie',
    ],
    iccjPlenary: ['inalta-curte-de-casatie-si-justitie', 'hotarare'],
    iccjRil: [
      'inalta-curte-de-casatie-si-justitie-completul-competent-sa-judece-recursul-in-interesul-legii',
      'decizie',
    ],
    joint: [
      'ministerul-justitieinr-1-213-c-din-24-aprilie-2008consiliul-superior-al-magistraturiinr-12-920-1-154-din-23-aprilie-2008inalta-curte-de-casatie-si-justitienr-7',
      'ordin',
    ],
    judecatorie: ['judecatoria-sectorului-1-bucuresti', 'sentinta'],
    law: ['parlamentul-romaniei', 'lege'],
    tribunal: ['tribunalul-bucuresti', 'sentinta'],
  } as const;
  type Issuer = keyof typeof ISSUERS;
  const act = (name: Issuer, actId: string = name) => ({
    actId,
    actType: ISSUERS[name][1],
    displayCitation: name,
    entryIntoForce: '2021-01-01',
    issuerSlug: ISSUERS[name][0],
    statusEvidence: {},
  });
  const ref = (relation: string, source: Issuer | null) =>
    ({
      edge: { relation, targetRaw: 'Legea nr. 1/2000' },
      sourceAct: source === null ? null : act(source),
    }) as unknown as LegalIncomingEdge;
  const graphOf = (edges: LegalIncomingEdge[]): LegalGraphRepo =>
    ({ incomingRefs: async () => ok({ items: edges, next: null }) }) as unknown as LegalGraphRepo;
  const amendments = async (
    edges: LegalIncomingEdge[],
    target: Record<string, unknown> | null = act('law', '1')
  ) =>
    (await getActTimeline(baseWith(0, target), graphOf(edges), '1'))
      ._unsafeUnwrap()
      .entries.filter((e) => e.kind === 'amendment')
      .map((e) => e.label);

  const JUDICIAL: Issuer[] = ['appeal', 'ccr', 'cedo', 'csj', 'iccjRil', 'judecatorie', 'tribunal'];
  const NOT_JUDICIAL: Issuer[] = [
    'accounts',
    'ccrPlenary',
    'contencios',
    'csm',
    'government',
    'iccjContencios',
    'iccjPlenary',
    'joint',
    'law',
  ];

  it("omits a judicial court's modifica/completeaza reference to a non-court act", async () => {
    for (const source of JUDICIAL) {
      for (const relation of ['modifica', 'completeaza']) {
        expect(await amendments([ref(relation, source)]), `${source} ${relation}`).toEqual([]);
      }
    }
  });

  it('keeps repeals, other issuers, unknown sources and court targets', async () => {
    for (const source of JUDICIAL) {
      expect(await amendments([ref('abroga', source)]), source).toEqual([
        `abrogare, posibil parțială, prin ${source}`,
      ]);
    }
    for (const source of NOT_JUDICIAL) {
      expect(await amendments([ref('modifica', source)]), source).toEqual([
        `modificare prin ${source}`,
      ]);
    }
    // A citing act the join could not find: unclassifiable, kept.
    expect(await amendments([ref('modifica', null)])).toEqual(['modificare prin Legea nr. 1/2000']);
    // A court's effect on another court decision (appeals), an administrative
    // court's or the ECtHR's act as target.
    for (const target of ['ccr', 'contencios', 'cedo'] as const) {
      expect(await amendments([ref('modifica', 'ccr')], act(target, '1')), target).toEqual([
        'modificare prin ccr',
      ]);
    }
    // The act itself cannot be read: nothing is filtered.
    expect(await amendments([ref('modifica', 'ccr')], null)).toEqual(['modificare prin ccr']);
  });

  it('never filters stored status events, and still walks every page', async () => {
    const pages = [
      Array.from({ length: 199 }, () => ref('modifica', 'ccr')),
      [ref('modifica', 'law'), ref('completeaza', 'iccjRil')],
    ];
    const calls: (string | undefined)[] = [];
    const graph = {
      incomingRefs: async (_a: string, _r: unknown, page: { after?: string }) => {
        calls.push(page.after);
        const index = page.after === undefined ? 0 : 1;
        return ok({ items: pages[index] ?? [], next: index === 0 ? 'p2' : null });
      },
    } as unknown as LegalGraphRepo;
    const timeline = (
      await getActTimeline(baseWith(3, act('law', '1')), graph, '1')
    )._unsafeUnwrap();
    expect(calls).toEqual([undefined, 'p2']);
    expect(timeline.entries.filter((e) => e.kind === 'status_event')).toHaveLength(3);
    expect(timeline.entries.filter((e) => e.kind === 'amendment').map((e) => e.label)).toEqual([
      'modificare prin law',
    ]);
    expect(timeline.complete).toBe(true);
  });

  it('bounds the raw references walked, not the entries left after the filter', async () => {
    const court = () => ref('modifica', 'ccr');
    const target = act('law', '1');
    const atBound = (
      await getActTimeline(
        baseWith(0, target),
        pagedGraph(LEGAL_TIMELINE_EDGE_BOUND, court).graph,
        '1'
      )
    )._unsafeUnwrap();
    expect(atBound.entries).toEqual([]);
    expect(atBound.complete).toBe(true);
    const { graph, calls } = pagedGraph(LEGAL_TIMELINE_EDGE_BOUND + 1, court);
    const past = (await getActTimeline(baseWith(0, target), graph, '1'))._unsafeUnwrap();
    expect(past.entries).toEqual([]);
    expect(past.complete).toBe(false);
    // 50 pages of 199, then the last 50 rows: 51 reads, exactly the bound.
    expect(calls).toHaveLength(Math.ceil(LEGAL_TIMELINE_EDGE_BOUND / 199));
  });

  it('fails when the act itself cannot be read', async () => {
    const base = {
      ...baseWith(0),
      findActById: async () => err(databaseError('findActById failed', new Error('boom'))),
    } as unknown as LegalRepoBase;
    expect((await getActTimeline(base, graphOf([ref('modifica', 'law')]), '1')).isErr()).toBe(true);
  });

  it('GraphQL and MCP serve the same filtered entries', async () => {
    const edges = [ref('modifica', 'ccr'), ref('modifica', 'law'), ref('abroga', 'ccr')];
    const target = act('law', '1');
    const acts = {
      ...baseWith(1, target),
      resolveActRef: async () => ok(target),
      resolveActCandidates: async () => ok([target]),
    };
    const resolvers = makeLegalResolvers({
      acts: acts as never,
      graph: graphOf(edges),
      outline: {} as never,
      render: {} as never,
      searchDeps: {} as never,
      resolveDeps: {} as never,
    }) as { LegalAct: Record<string, (parent: object) => Promise<unknown>> };
    // A parent without issuer or type: the use case reads the act itself.
    const viaGraphql = (await resolvers.LegalAct['timeline']?.({ actId: '1' })) as {
      label: string;
    }[];
    const tool = makeLegalMcpTools({
      acts: acts as never,
      graph: graphOf(edges),
      outline: {} as never,
      searchDeps: {} as never,
      resolveDeps: {} as never,
      clientBaseUrl: 'https://transparenta.eu',
    }).find((t) => t.name === 'get_legal_act_timeline');
    const viaMcp = (await tool?.handler({ actId: '1' })) as unknown as {
      items?: { label: string }[];
    };
    const labels = (rows: { label: string }[] | undefined) => (rows ?? []).map((r) => r.label);
    // Dated entries first; the undated status event sorts last.
    expect(labels(viaGraphql)).toEqual([
      'modificare prin law',
      'abrogare, posibil parțială, prin ccr',
      'modificare',
    ]);
    expect(labels(viaMcp?.items)).toEqual(labels(viaGraphql));
  });
});

describe('getActTimeline — a repeal that only a link claims', () => {
  const SOURCES = {
    '126': ['oug', 'guvernul', 'OUG nr. 126/2024'],
    '7': ['lege', 'parlamentul-romaniei', 'Legea nr. 7/2025'],
    '5': ['decizie', 'curtea-constitutionala', 'Decizia nr. 5/2023'],
  } as const;
  type Source = keyof typeof SOURCES;
  /** The labels of an act's repeal references from these acts. */
  const labels = async (
    target: Record<string, unknown>,
    sources: readonly Source[] = ['126', '7'],
    events: Partial<LegalStatusEvent>[] = [],
    /** The fragment that the references of an act name, or `null` for an act not found. */
    of: Partial<Record<Source, string | null>> = {},
    /** The relation of each reference, a repeal where none is given. */
    relations: readonly LegalRelation[] = []
  ): Promise<string[]> => {
    const base = {
      findActById: async () => ok({ ...LAW, ...target }),
      getStatusEvents: async () => ok(events),
    } as unknown as LegalRepoBase;
    const { graph } = pagedGraph(sources.length, (i) => {
      const id = sources[i] ?? '7';
      const [actType, issuerSlug, displayCitation] = SOURCES[id];
      return {
        edge: {
          relation: relations[i] ?? 'abroga',
          targetRaw: displayCitation,
          targetFragment: of[id] ?? null,
        },
        sourceAct:
          of[id] === null
            ? null
            : { actId: id, actType, issuerSlug, displayCitation, entryIntoForce: null },
      } as unknown as LegalIncomingEdge;
    });
    return (await getActTimeline(base, graph, '66150'))
      ._unsafeUnwrap()
      .entries.filter((e) => e.kind === 'amendment')
      .map((e) => e.label);
  };
  const open = (id: Source): string => `abrogare, posibil parțială, prin ${SOURCES[id][2]}`;
  const whole = (id: Source): string => `abrogare prin ${SOURCES[id][2]}`;
  const marked = { status: 'abrogat', statusEvidence: { signals: ['edge', 'marker'] } };

  it('says that it may be partial', async () => {
    const linkOnly = { signals: ['edge'], abrogated_by: [126], reason: 'link_only' };
    for (const target of [
      { status: 'necunoscut', statusEvidence: linkOnly },
      // the act is in force, whatever its old evidence says
      { status: 'modificat', statusEvidence: { signals: ['marker'], abrogated_by: [126] } },
      // a text was read, and it names no whole repeal
      { status: 'abrogat-partial', statusEvidence: { signal: 'reviewed_text' } },
    ])
      expect(await labels(target, ['126'])).toEqual([open('126')]);
  });

  it('stays as it was for the act that a held text names, now or for a day ahead', async () => {
    const byText = { signal: 'held_text', effective_date: '2024-10-25', abrogated_by: [126] };
    expect(await labels({ status: 'abrogat', statusEvidence: byText })).toEqual([
      whole('126'),
      open('7'),
    ]);
    const ahead = { signal: 'reviewed_text', repealed_from: '2999-01-01', repealed_by: [7] };
    // the line of the whole repeal has its day, so it stands before the one without any
    expect(await labels({ status: 'modificat', statusEvidence: ahead })).toEqual([
      whole('7'),
      open('126'),
    ]);
  });

  it('calls the law that rejected an ordinance by that name', async () => {
    const rejected = { signal: 'reviewed_text', rejected_by: [126] };
    expect(
      await labels(
        { status: 'iesit-din-vigoare', statusEvidence: rejected },
        ['126', '7'],
        [],
        {},
        ['respinge', 'abroga']
      )
    ).toEqual([`respingere prin ${SOURCES['126'][2]}`, open('7')]);
  });

  it("takes the only act that is said to repeal an act with the Portal's mark", async () => {
    expect(await labels(marked, ['126'])).toEqual([whole('126')]);
    // a court decision is mostly a mention, and never the one
    expect(await labels(marked, ['126', '5', '126'])).toEqual([whole('126'), open('5')]);
    expect(await labels(marked, ['5'])).toEqual([open('5')]);
    // a reference to an article is no whole repeal, and leaves the other act the only one
    expect(await labels(marked, ['126'], [], { '126': 'art. 5' })).toEqual([open('126')]);
    expect(await labels(marked, ['126', '7'], [], { '126': 'art. 5' })).toEqual([
      open('126'),
      whole('7'),
    ]);
  });

  it('takes none of several: the mark does not say which', async () => {
    const evidence = { ...marked.statusEvidence, abrogated_by: [126, 7] };
    const events = [{ eventKind: 'abrogare-totala', sourceActId: '7' }];
    expect(
      await labels({ status: 'abrogat', statusEvidence: evidence }, ['126', '7'], events)
    ).toEqual([open('126'), open('7')]);
    // an act that is not found could be the one
    expect(await labels(marked, ['126', '7'], [], { '7': null })).toEqual([open('126'), open('7')]);
  });
});

describe('getActTimeline — each change once (LEG-BJN2, LEG-TCE6)', () => {
  type Edge = [relation: LegalRelation, actId: string | null, day: string | null, part?: string];
  type Event = [kind: string, actId: string | null, day: string | null, source?: string];
  const timeline = async (edges: Edge[], events: Event[], target: object = LAW) => {
    const base = {
      findActById: async () => ok(target),
      getStatusEvents: async () =>
        ok(
          events.map(([eventKind, sourceActId, effectiveDate, eventSource = 'portal'], k) => ({
            eventId: String(k),
            actId: '66150',
            eventKind,
            effectiveDate,
            sourceActId,
            evidence: { k },
            eventSource,
          }))
        ),
    } as unknown as LegalRepoBase;
    const { graph } = pagedGraph(edges.length, (i) => {
      const [relation, actId, day, targetFragment = null] = edges[i] ?? ['modifica', null, null];
      return {
        edge: { relation, targetRaw: 'Legea nr. 1/2000', targetFragment },
        sourceAct:
          actId === null
            ? null
            : {
                actId,
                actType: 'lege',
                issuerSlug: 'parlamentul-romaniei',
                displayCitation: `Legea nr. ${actId}/2006`,
                entryIntoForce: day,
              },
      } as unknown as LegalIncomingEdge;
    });
    return (await getActTimeline(base, graph, '66150'))._unsafeUnwrap().entries;
  };
  const lines = async (edges: Edge[], events: Event[], target?: object) =>
    (await timeline(edges, events, target)).map((e) => [e.effectiveDate, e.label, e.eventSource]);

  it("joins an act's references and the Portal's event of the same kind and day", async () => {
    const [entry, ...more] = await timeline(
      [
        ['modifica', '96', '2006-05-01'],
        ['modifica', '96', '2006-05-01'],
      ],
      [['modificare', '96', '2006-05-01']]
    );
    expect(more).toEqual([]);
    expect(entry).toEqual({
      kind: 'amendment',
      effectiveDate: '2006-05-01',
      label: 'modificare prin Legea nr. 96/2006',
      change: 'modificare',
      actCitation: 'Legea nr. 96/2006',
      parts: 0,
      eventSource: 'portal',
      relatedActId: '96',
      evidence: { k: 0 },
    });
  });

  it('shows a whole repeal on the day the text gives, not on the first day of its act', async () => {
    const repealed = {
      ...LAW,
      status: 'abrogat',
      statusEvidence: { signal: 'held_text', effective_date: '2026-06-19', abrogated_by: [18] },
    };
    const repeal: Edge = ['abroga', '18', '2026-03-26'];
    const change: Edge = ['modifica', '18', '2026-03-26'];
    const shown = ['2026-06-19', 'abrogare prin Legea nr. 18/2006'];
    // another change by the same act keeps that act's own day, and the lines stand in order
    expect(await lines([repeal, change], [], repealed)).toEqual([
      ['2026-03-26', 'modificare prin Legea nr. 18/2006', null],
      [...shown, null],
    ]);
    // the Portal's event of either day is the same repeal
    for (const day of ['2026-03-26', '2026-06-19'])
      expect(await lines([repeal], [['abrogare-totala', '18', day]], repealed)).toEqual([
        [...shown, 'portal'],
      ]);
  });

  it('shows the whole repeal that only a held text states, once', async () => {
    const repealed = {
      ...LAW,
      status: 'abrogat',
      statusEvidence: { signal: 'held_text', effective_date: '2026-08-25', abrogated_by: [18] },
    };
    const change: Edge = ['modifica', '7', '2024-05-10'];
    const [first, line, ...more] = await timeline([change], [], repealed);
    expect(first?.change).toBe('modificare');
    expect(line).toEqual({
      kind: 'status_event',
      effectiveDate: '2026-08-25',
      label: 'abrogare totală',
      change: 'abrogare-totala',
      actCitation: null,
      parts: 0,
      eventSource: null,
      relatedActId: '18',
      evidence: null,
    });
    expect(more).toEqual([]);
    // a reference or an event that says it already is the only line
    expect(await timeline([['abroga', '18', '2026-08-25']], [], repealed)).toHaveLength(1);
    expect(await timeline([], [['abrogare-totala', '18', '2026-08-25']], repealed)).toHaveLength(1);
    // the Portal's bare mark gets the day and the act that the text gives
    const [marked, ...others] = await timeline([], [['abrogare-totala', null, null]], repealed);
    expect([marked?.effectiveDate, marked?.relatedActId, marked?.eventSource]).toEqual([
      '2026-08-25',
      '18',
      'portal',
    ]);
    expect(others).toEqual([]);
    // a status from the previous corpus states no repeal of its own
    expect(await timeline([change], [], { ...LAW, status: 'abrogat' })).toHaveLength(1);
  });

  it('an act the old corpus lacks shows the repeal its text states, and nothing else as known', async () => {
    const repealed = {
      ...LAW,
      bridged: false,
      status: 'abrogat',
      statusEvidence: { signal: 'held_text', effective_date: '2007-07-26', abrogated_by: [234] },
    };
    const none = { ...LAW, bridged: false };
    const surfaces = async (act: Record<string, unknown>): Promise<unknown[]> => {
      const acts = {
        findActById: async () => ok(act),
        getStatusEvents: () => {
          throw new Error('the old record is not read');
        },
      };
      const graph = {
        incomingRefs: () => {
          throw new Error('the old record is not read');
        },
      };
      const resolvers = makeLegalResolvers({ acts, graph } as never) as unknown as Record<
        string,
        Record<string, (parent: unknown) => Promise<unknown>>
      >;
      const tool = makeLegalMcpTools({
        acts,
        graph,
        searchDeps: {} as never,
        resolveDeps: {} as never,
        clientBaseUrl: 'https://transparenta.eu',
      } as never).find((t) => t.name === 'get_legal_act_timeline');
      const out = (await tool?.handler({ actId: '1' })) as {
        items: readonly { effectiveDate: string }[];
        meta: unknown;
        summary: string;
      };
      return [
        await resolvers['LegalAct']?.['timeline']?.(act),
        await resolvers['LegalAct']?.['timelineComplete']?.(act),
        out.items.map((e) => e.effectiveDate),
        out.meta,
        out.summary,
      ];
    };
    expect(await surfaces(repealed)).toEqual([
      [expect.objectContaining({ change: 'abrogare-totala', relatedActId: '234' })],
      false,
      ['2007-07-26'],
      { complete: false, known: false },
      expect.stringContaining('repealed from 2007-07-26; the rest of its timeline is unknown'),
    ]);
    expect(await surfaces(none)).toEqual([
      null,
      null,
      [],
      { complete: null, known: false },
      expect.stringContaining('timeline unknown'),
    ]);
  });

  it('keeps another act, kind or day apart', async () => {
    expect(
      await lines(
        [
          ['modifica', '96', '2006-05-01'],
          ['completeaza', '96', '2006-05-01'],
          ['modifica', '97', '2006-05-01'],
        ],
        [
          ['modificare', '96', '2007-01-01'],
          ['completare', '96', '2006-05-01'],
        ]
      )
    ).toEqual([
      ['2006-05-01', 'modificare prin Legea nr. 96/2006', null],
      ['2006-05-01', 'completare prin Legea nr. 96/2006', 'portal'],
      ['2006-05-01', 'modificare prin Legea nr. 97/2006', null],
      ['2007-01-01', 'modificare', 'portal'],
    ]);
  });

  it("never joins the Gazette's events, suspensions, or what names no act", async () => {
    expect(
      await lines(
        [
          ['modifica', '96', null],
          ['modifica', null, null],
          ['modifica', null, null],
        ],
        [
          ['modificare', '96', null, 'monitorul-oficial'],
          ['modificare', null, null],
          ['incetare-suspendare', '96', null],
          ['abrogare-totala', null, null],
          ['un-fel-nou', null, null],
        ]
      )
    ).toEqual([
      [null, 'modificare prin Legea nr. 96/2006', null],
      [null, 'modificare prin Legea nr. 1/2000', null],
      [null, 'modificare prin Legea nr. 1/2000', null],
      [null, 'modificare', 'monitorul-oficial'],
      [null, 'modificare', 'portal'],
      [null, 'încetarea suspendării', 'portal'],
      [null, 'abrogare totală', 'portal'],
      [null, 'un fel nou', 'portal'],
    ]);
  });

  it("joins the Portal's bare mark only to a whole repeal whose act is known", async () => {
    const repealed = {
      ...LAW,
      status: 'abrogat',
      statusEvidence: { signal: 'held_text', effective_date: '2019-07-05', abrogated_by: ['57'] },
    };
    const mark: Event = ['abrogare-totala', null, null];
    const by57: Edge = ['abroga', '57', '2019-07-05'];
    const named = 'abrogare prin Legea nr. 57/2006';
    expect(await lines([by57], [mark], repealed)).toEqual([['2019-07-05', named, 'portal']]);
    // a day, the Gazette, or a repeal that may be partial: a line of its own
    expect(await lines([by57], [['abrogare-totala', null, '2020-01-01']], repealed)).toEqual([
      ['2019-07-05', named, null],
      ['2020-01-01', 'abrogare totală', 'portal'],
    ]);
    expect(
      await lines([by57], [['abrogare-totala', null, null, 'monitorul-oficial']], repealed)
    ).toEqual([
      ['2019-07-05', named, null],
      [null, 'abrogare totală', 'monitorul-oficial'],
    ]);
    // the only repeal is by an act we do not hold: the mark still says that the Portal knows it
    const marked = { ...LAW, status: 'abrogat', statusEvidence: { signals: ['marker'] } };
    expect(await lines([['abroga', null, null]], [mark], marked)).toHaveLength(2);
    expect(await lines([by57], [mark])).toEqual([
      ['2019-07-05', 'abrogare, posibil parțială, prin Legea nr. 57/2006', null],
      [null, 'abrogare totală', 'portal'],
    ]);
  });

  it('counts the different parts that one act changes', async () => {
    const parts = (n: number): Edge[] =>
      Array.from({ length: n }, (_, k) => ['abroga', '7', null, `art. ${String(k)}`]);
    const one = 'abrogare, posibil parțială, prin Legea nr. 7/2006';
    const several = (words: string) => `${one} (${words} la părți diferite ale actului)`;
    for (const [edges, count, label] of [
      [[...parts(1), ...parts(1)], 1, one],
      [parts(2), 2, several('2 trimiteri')],
      [parts(20), 20, several('20 de trimiteri')],
      [parts(101), 101, several('101 trimiteri')],
    ] as const) {
      expect(await timeline([...edges], [])).toMatchObject([{ label, parts: count }]);
    }
  });
});
