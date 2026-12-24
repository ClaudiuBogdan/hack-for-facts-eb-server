/** A small, ordered corpus. Exercise the real handlers, not OpenSearch relevance. */
import { err, ok } from 'neverthrow';

import { serveTrial } from './serve-trial.js';
import { searchUnavailable } from '../../src/modules/parliament/core/types.js';
import { makeParliamentMcpTools } from '../../src/modules/parliament/shell/mcp/tools.js';
import {
  makeFakeParliamentRepo,
  stenogramSegment,
  stenogramSession,
} from '../../tests/fixtures/parliament-stenogram.js';

import type {
  ParliamentSpeechSearchPort,
  SpeechSearchFilter,
} from '../../src/modules/parliament/core/ports.js';
import type { FilterInput } from '../../src/modules/shared/index.js';

const sitting = (id: string, sessionDate: string, count: number) => ({
  ...stenogramSession({
    sessionKey: 'cdep:' + id,
    sittingKey: 'sitting:' + id,
    title: 'Ședința din ' + sessionDate,
    sourceUrl: 'https://example.test/' + id,
    presidingText: null,
    segmentCount: count,
    speakerCount: count,
    speechCount: count,
  }),
  sessionDate,
});
const older = sitting('501', '2023-05-22', 4);
const newer = sitting('502', '2024-06-11', 2);
const turn = (session: typeof older, position: number, speakerName: string, text: string) => {
  const segment = stenogramSegment({
    sessionKey: session.sessionKey,
    position,
    speakerName,
    text,
    textChars: text.length,
    personId: String(710 + position + (session === newer ? 10 : 0)),
    mandateKey: '2:2020:' + String(10 + position + (session === newer ? 10 : 0)),
    speakerRef: String(10 + position + (session === newer ? 10 : 0)),
    sourceUrl: session.sourceUrl + '#' + String(position),
  });
  const { speechKey, mandateKey } = segment;
  if (speechKey === null || mandateKey === null) throw new Error('Missing fixture identity');
  return { session, textHash: 'synthetic', segment: { ...segment, speechKey, mandateKey } };
};
const rows = [
  turn(newer, 0, 'Vera Radu', 'Avem nevoie de energie solară.'),
  turn(newer, 1, 'Paul Vasile', 'Cer burse pentru studenți.'),
  turn(older, 0, 'Ada Miron', 'Propun energie nucleară.'),
  turn(older, 1, 'Tara Dan', 'Cer burse pentru elevi.'),
  turn(older, 2, 'Nora Dima', 'Propun biblioteci mobile.'),
  turn(older, 3, 'Radu Marin', 'Vom finanța trei autobuze.'),
];
const fold = (s: string) => s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
const rank = (q: string, filter: SpeechSearchFilter, target = 'speeches') => {
  if (fold(q).includes('irig')) return Promise.resolve(err(searchUnavailable('engine failed')));
  const words = fold(q).split(/\s+/u);
  const seen = new Set<string>();
  const hits = rows.flatMap(({ session, segment, textHash }) => {
    const date = session.sessionDate;
    if (
      !words.some((w) => fold(segment.text).includes(w)) ||
      (filter.sessionDate?.gte !== undefined && date < filter.sessionDate.gte) ||
      (filter.sessionDate?.lte !== undefined && date > filter.sessionDate.lte) ||
      (filter.year !== undefined && !filter.year.in.includes(Number(date.slice(0, 4)))) ||
      (filter.chamber !== undefined && !filter.chamber.in.includes(session.chamber)) ||
      (filter.mandateKey !== undefined && !filter.mandateKey.in.includes(segment.mandateKey)) ||
      (target === 'sittings' && seen.has(session.sessionKey))
    )
      return [];
    seen.add(session.sessionKey);
    return [{ speechKey: segment.speechKey, sessionKey: session.sessionKey, textHash }];
  });
  return Promise.resolve(ok({ hits, asOf: '2026-12-20T10:00:00Z', stale: false }));
};
const speechSearch: ParliamentSpeechSearchPort = {
  rank,
  fragments: (_q, keys) =>
    Promise.resolve(
      new Map(
        rows
          .filter((r) => keys.includes(r.segment.speechKey))
          .map(({ segment }) => [segment.speechKey, '\uE000' + segment.text + '\uE001'])
      )
    ),
};
const eq = (f: FilterInput, k: string) => (f[k] as { eq?: string } | undefined)?.eq;
const inWindow = (date: string, range: unknown) => {
  const bounds = range as { gte?: string; lte?: string } | undefined;
  return date >= (bounds?.gte ?? '') && date <= (bounds?.lte ?? '9999');
};
const repo = makeFakeParliamentRepo(
  {
    sessions: [{ session: older }, { session: newer }],
    segments: rows.map(({ segment }) => ({ segment })),
  },
  {
    // The shared fake only applies chamber. Filter before it orders and pages the sittings.
    listStenogramSessions: (page, filter) => {
      const year = (filter['year'] as { eq?: number } | undefined)?.eq;
      const key = eq(filter, 'mandateKey');
      const sessions = [older, newer].filter(
        (s) =>
          (year === undefined || year === Number(s.sessionDate.slice(0, 4))) &&
          inWindow(s.sessionDate, filter['sessionDate']) &&
          (eq(filter, 'availability') ?? s.availability) === s.availability &&
          (key === undefined || rows.some((r) => r.session === s && r.segment.mandateKey === key))
      );
      return makeFakeParliamentRepo({
        sessions: sessions.map((session) => ({ session })),
      }).listStenogramSessions(page, filter);
    },
    readSpeechSearchRows: (keys) =>
      Promise.resolve(ok(rows.filter((r) => keys.includes(r.segment.speechKey)))),
    listSpeeches: (page, filter, q, full) => {
      const items = rows
        .filter(
          ({ session, segment }) =>
            inWindow(session.sessionDate, filter['spokenAt']) &&
            (eq(filter, 'mandateKey') ?? segment.mandateKey) === segment.mandateKey &&
            (eq(filter, 'chamber') ?? session.chamber) === session.chamber &&
            (q === undefined || (full && segment.text.toLowerCase().includes(q)))
        )
        .map(({ session, segment: s }) => ({
          speechKey: s.speechKey,
          sessionKey: s.sessionKey,
          position: s.position,
          mandateKey: s.mandateKey,
          speakerName: s.speakerName,
          personId: s.personId,
          spokenAt: session.sessionDate,
          chamber: session.chamber,
          sourceUrl: s.sourceUrl,
          sourceUrlKind: s.sourceUrlKind,
          isCanonical: true,
          title: null,
          summary: null,
        }));
      const start =
        page.after === undefined ? 0 : items.findIndex((x) => x.speechKey === page.after) + 1;
      const slice = items.slice(start, start + page.first);
      return Promise.resolve(
        ok({
          items: slice,
          total: items.length,
          totalEstimated: false,
          next: start + slice.length < items.length ? (slice.at(-1)?.speechKey ?? null) : null,
          searchDepth:
            q === undefined ? null : full ? ('FULL_TEXT' as const) : ('TITLE_SUMMARY' as const),
          population: 'CANONICAL_PREFERRED' as const,
        })
      );
    },
  }
);
const tools = makeParliamentMcpTools({
  repo,
  speechSearch,
  meili: null,
  clientBaseUrl: 'https://example.test',
}).filter((t) =>
  ['speeches', 'stenogram_sessions', 'stenogram_session', 'speech_context'].some((s) =>
    t.name.endsWith('_' + s)
  )
);
await serveTrial(tools, (result, args) => {
  const data = (
    result as
      | undefined
      | {
          structuredContent?: {
            ok: boolean;
            errorCode?: string;
            items?: { speechKey?: string; sessionKey?: string }[];
            meta?: { sort?: string; searchDepth?: string };
            link?: string;
          };
        }
  )?.structuredContent;
  const keys = typeof args === 'object' && args !== null ? Object.keys(args) : [];
  const filters = args as Record<string, unknown> | undefined;
  return {
    keys,
    fullYear2023:
      filters?.['year'] === 2023 ||
      (filters?.['from'] === '2023-01-01' && filters['to'] === '2023-12-31'),
    code: data?.ok === true ? 'ok' : (data?.errorCode ?? 'rejected'),
    ids: data?.items?.map((x) => x.speechKey ?? x.sessionKey),
    link: data?.link,
    mode: data?.meta?.sort ?? data?.meta?.searchDepth,
  };
});
