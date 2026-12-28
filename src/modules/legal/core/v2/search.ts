/**
 * Word search on the legal-v2 test indexes (search-design.md §5; the query of
 * the data repo's search-test/ask.ts). Pure: the bodies, the hit grouping and
 * the usecase over ports.
 *
 * Two BM25 legs, no vector leg (the units index's vectors are 2,560-d Qwen3;
 * no embedder is configured for them, so meaning search reports unavailable):
 *  - acts index: the act's name, title and Portal listing label, asked twice: for any word
 *    of the query and for every content word;
 *  - units index: the provisions' text (`text`, `text.folded`), heading path,
 *    act name and title, with the fields and weights of ask.ts WORD_FIELDS.
 * Both filter `privacy_class = public` and the act facts the index holds
 * (type, issuer, year). Status, domain, category and penalties are not in the
 * index: they are BRIDGED facts and filter the acts the legs found, before the
 * order, which makes totals non-exhaustive.
 *
 * Hits are ACTS, found by name and by text (owner, 2026-12-24). Names and texts take turns,
 * the best name first. When names hold every content word of the query, the first three of
 * them stand before the first text, and the others before names that hold only some of the
 * words. An act found both ways
 * stands at the better place. Measured against rank fusion on the same queries: more acts
 * found by their text, and no act that a name search puts first loses its place. Each act
 * carries its passages,
 * shown by the rule of search-passages.ts. Acts are hydrated from legal_v2 by act_id
 * (never by the index's form or unit ids: the 2026-11-18 index predates generation 4
 * and option B replaces units).
 */

import { err, ok, type Result } from 'neverthrow';

import {
  invalidInput,
  serviceUnavailable,
  type ApiError,
  type FilterInput,
} from '@/modules/shared/index.js';

import { lawNamed } from './law-names.js';
import { asksForPerson, passageOf, type Passage, type PassageAct } from './search-passages.js';
import { foldDiacritics } from './seo.js';
import { LEGAL_LIVE_STATUSES, toEngineFilter } from '../legal-engine-filter.js';

import type { PassageActs } from './passage-acts.js';
import type { LegalActsRepo } from '../ports.js';
import type {
  LegalAct,
  LegalActSummary,
  LegalVersionProvenance,
  LegalDocHit,
  LegalSearchResult,
  LegalSectionHit,
} from '../types.js';

export const V2_INDEX_CONTRACT_ACTS = 'legal-v2-test/acts/1';
export const V2_INDEX_CONTRACT_UNITS = 'legal-v2-test/units/1';

/** ask.ts WORD_FIELDS: "a first guess, not measured". */
export const V2_UNIT_WORD_FIELDS = [
  'text',
  'text.folded^0.5',
  'heading_path^0.5',
  'act_name^1.5',
  'act_title',
] as const;
/** The acts index's searched names (mappings.ts actsIndexBody). Not measured. */
export const V2_ACT_WORD_FIELDS = [
  'act_name^1.5',
  'act_name.folded',
  'act_title',
  'act_title.folded^0.5',
  'listing_label',
  'listing_label.folded^0.5',
] as const;
/** Unit hits read per request; the acts they reach fill the page. Not measured. */
export const V2_UNIT_WINDOW = 100;
/**
 * Name hits read per request, whatever the page size: acts the filters drop (repealed ones, by
 * default) leave no gap on the page.
 */
export const V2_NAME_WINDOW = 50;
/** Names holding every word that lead the page, beside the best name, before the texts take turns. */
export const V2_LEADING_NAMES = 3;
/** A query of more content words is no name: only its words are looked for. */
export const V2_FULL_NAME_WORDS = 30;
/** Characters before a passage that are judged with it: it may begin between a title and its name. */
export const V2_CHARACTERS_BEFORE = 200;
/** Outline reads of one search at the same time (the pool of a process holds ten). */
const OUTLINE_READS = 4;
/** Passages kept per act. */
export const V2_SECTIONS_PER_ACT = 3;

/** Words that tell no act from another by its name, diacritics folded; the country's name is one. */
const NO_CONTENT: ReadonlySet<string> = new Set(
  (
    'a al ale ai alor ca care cu de din dintre dupa este in inainte intre la lui nr o ori pe pentru prin ' +
    'privind privitoare privitor referitoare referitor romania romaniei sau se si spre sub sunt un unei unor unui'
  ).split(' ')
);

/** The words of a query that a full name match has to hold; the query itself when it has none. */
export const contentWords = (q: string): string => {
  const words = (q.match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (w) => !NO_CONTENT.has(foldDiacritics(w))
  );
  return words.length === 0 ? q : words.join(' ');
};

export const V2_SEMANTIC_CAVEAT = 'semantic search unavailable';
export const V2_BRIDGED_FILTER_CAVEAT =
  'Filtrele de stare, domeniu și categorie se aplică actelor găsite de căutare, nu întregii colecții. Domeniul, categoria și, în lipsa unei citiri din texte, starea provin din corpusul anterior.';
export const V2_CONSOLIDATION_CAVEAT =
  'Formele consolidate sunt neoficiale, cu caracter informativ; textul unui act nu este „textul în vigoare la o dată”.';

export interface V2EngineFilter {
  readonly actType?: readonly string[];
  readonly issuerSlug?: readonly string[];
  readonly year?: number;
  readonly yearFrom?: number;
  readonly yearTo?: number;
}

const filterClauses = (f: V2EngineFilter): unknown[] => {
  const clauses: unknown[] = [
    { term: { privacy_class: 'public' } },
    { exists: { field: 'act_id' } },
  ];
  if (f.actType !== undefined) clauses.push({ terms: { act_type: [...f.actType] } });
  if (f.issuerSlug !== undefined) clauses.push({ terms: { issuer_slug: [...f.issuerSlug] } });
  if (f.year !== undefined) clauses.push({ term: { act_year: f.year } });
  if (f.yearFrom !== undefined || f.yearTo !== undefined) {
    clauses.push({
      range: {
        act_year: {
          ...(f.yearFrom !== undefined && { gte: f.yearFrom }),
          ...(f.yearTo !== undefined && { lte: f.yearTo }),
        },
      },
    });
  }
  return clauses;
};

/**
 * The names that hold a word of the query, or with `everyWord` those that hold every content word.
 * Two queries, not one with a bonus: more names than are read can hold every word ("codul civil
 * 2025"), and the best name by its words alone must still arrive.
 */
export const buildV2ActsBody = (
  q: string,
  f: V2EngineFilter,
  size: number,
  everyWord = false
): Record<string, unknown> => ({
  size,
  // The act list merges its legs and serves no acts total, so none is counted.
  track_total_hits: false,
  _source: ['act_id'],
  query: {
    bool: {
      must: [
        {
          multi_match: {
            query: everyWord ? contentWords(q) : q,
            type: 'best_fields',
            operator: everyWord ? 'and' : 'or',
            fields: [...V2_ACT_WORD_FIELDS],
          },
        },
      ],
      filter: filterClauses(f),
    },
  },
});

export const buildV2UnitsBody = (
  q: string,
  f: V2EngineFilter,
  size: number,
  countTotal = true
): Record<string, unknown> => ({
  size,
  // Counting every OR match costs the cluster; only a served total pays it.
  track_total_hits: countTotal,
  _source: [
    'act_id',
    'citation_path',
    'heading_path',
    'level',
    'uses.form_id',
    'uses.text_unit_id',
    'uses.provision_seq',
    'uses.char_start',
    'uses.char_end',
    'uses.provision_content_key',
    'text',
  ],
  query: {
    bool: {
      must: [
        {
          multi_match: {
            query: q,
            type: 'best_fields',
            operator: 'or',
            fields: [...V2_UNIT_WORD_FIELDS],
          },
        },
      ],
      filter: filterClauses(f),
    },
  },
  highlight: {
    fields: {
      text: { number_of_fragments: 1, fragment_size: 200 },
      'text.folded': { number_of_fragments: 1, fragment_size: 200 },
    },
  },
});

/** One place the index says a unit's wording is used (the exporter's `uses`). */
export interface V2HitUse {
  readonly formId: string;
  readonly unitId: string;
  readonly provisionSeq: number | null;
  readonly charStart: number | null;
  readonly charEnd: number | null;
  /** The provision's content key the wording was filed under (`k1:…`). */
  readonly contentKey: string | null;
}

export interface V2EngineHit {
  readonly actId: string;
  readonly score: number;
  readonly citationPath: string | null;
  readonly headingPath: string | null;
  readonly snippet: string | null;
  /** The text before the snippet, up to `V2_CHARACTERS_BEFORE`. */
  readonly before?: string;
  /**
   * Units index only: the index filed the wording as an article's; an annex or a preamble is none.
   * `VerifiedUse.inArticle` decides with it.
   */
  readonly inArticle?: boolean;
  /** Units index only: where the wording is used, as the index recorded it. */
  readonly uses: readonly V2HitUse[];
}

/**
 * Verifies unit hits against legal_v2 BEFORE any of their text is served: a
 * use counts only when its form is public and servable (the render's rule,
 * consolidation label included), the unit is that form's current public
 * component, the provision is public, and the chunks over the hit's range are
 * public. The 2026-11-18 index predates generation 4, so a hit whose unit was
 * replaced fails this check and is dropped. Returns, per candidate key, the
 * verified use of the newest version. Text outside every provision is checked by
 * its unit and range alone.
 */
export interface LegalV2HitVerifier {
  verifyUses(
    candidates: readonly {
      readonly key: number;
      readonly actId: string;
      readonly uses: readonly V2HitUse[];
    }[]
  ): Promise<Result<ReadonlyMap<number, VerifiedUse>, ApiError>>;
  /**
   * The provision's outline path in the served form (its render block id, namespaced in a
   * composed form), read for one RETURNED section only, so a section and the outline name one
   * node by one path. Null, and the section is dropped, unless the outline reads the same act,
   * form, composition and serving unit as the verification did.
   */
  confirmPath?(actId: string, use: VerifiedUse): Promise<Result<string | null, ApiError>>;
}

/**
 * The occurrence that answers, as legal_v2 holds it NOW, in one snapshot:
 * everything a section hit displays comes from here, never from the index's
 * first use (heading, citation path and range), and the index's snippet is
 * shown only when the occurrence carries the very wording the index filed.
 */
export interface VerifiedUse {
  readonly use: V2HitUse;
  /**
   * The section's node path when the verifier has no outline to confirm it with: the parser's
   * address. With an outline (`confirmPath`), the path comes from there, per returned section.
   */
  readonly path: string | null;
  readonly composed: boolean;
  /** The served component's ordinal and the composition the verification read. */
  readonly ordinal: number;
  readonly compositionDigest: string | null;
  /** Verified UTF-16 range in the served form. The index use is unit-local. */
  readonly charStart: number;
  readonly charEnd: number;
  readonly servedForm: LegalVersionProvenance;
  /** The parser's address of the provision (null when withheld). */
  readonly address: string | null;
  /** The provision's label as the page wrote it. */
  readonly label: string | null;
  /** The provision is an article or stands inside one, as legal_v2 holds it. */
  readonly inArticle: boolean;
  /** True when the provision's content key equals the indexed wording's key. */
  readonly sameWording: boolean;
}

export interface V2EnginePage {
  readonly hits: readonly V2EngineHit[];
  /** Null when the leg did not count (`track_total_hits: false`). */
  readonly total: number | null;
  readonly totalExhaustive: boolean;
  readonly asOf: string;
}

export interface LegalV2SearchEngine {
  /** `everyWord`: only names that hold every content word. */
  searchActs(
    q: string,
    f: V2EngineFilter,
    size: number,
    everyWord?: boolean
  ): Promise<Result<V2EnginePage, ApiError>>;
  searchUnits(
    q: string,
    f: V2EngineFilter,
    size: number,
    countTotal?: boolean
  ): Promise<Result<V2EnginePage, ApiError>>;
}

/** The legacy filter translation, split into engine clauses and bridged post-filters. */
export interface V2FilterSplit {
  readonly engine: V2EngineFilter;
  readonly status?: readonly string[];
  readonly domain?: readonly string[];
  readonly category?: readonly string[];
  readonly penaltiesMentioned?: boolean;
  readonly unsupported: readonly string[];
}

export const splitV2Filter = (input: FilterInput, includeHistorical: boolean): V2FilterSplit => {
  const t = toEngineFilter(input, includeHistorical);
  const f = t.filter;
  return {
    engine: {
      ...(f.actType !== undefined && { actType: f.actType }),
      ...(f.issuerSlug !== undefined && { issuerSlug: f.issuerSlug }),
      ...(f.year !== undefined && { year: f.year }),
      ...(f.yearFrom !== undefined && { yearFrom: f.yearFrom }),
      ...(f.yearTo !== undefined && { yearTo: f.yearTo }),
    },
    ...(f.status !== undefined && { status: f.status }),
    ...(f.domain !== undefined && { domain: f.domain }),
    ...(f.category !== undefined && { category: f.category }),
    ...(f.penaltiesMentioned !== undefined && { penaltiesMentioned: f.penaltiesMentioned }),
    unsupported: t.unsupported,
  };
};

/** True when only the historical gate (not the caller) set the status filter. */
const isDefaultLiveGate = (status: readonly string[] | undefined): boolean =>
  status?.length === LEGAL_LIVE_STATUSES.length &&
  status.every((s) => LEGAL_LIVE_STATUSES.includes(s));

/** Does a hydrated act pass the bridged post-filters? */
export const passesBridgedFilters = (
  act: LegalAct,
  summary: LegalActSummary | null,
  split: V2FilterSplit
): boolean => {
  if (split.status !== undefined) {
    // An act nothing states a status for is `necunoscut`, which the historical
    // gate keeps; one repealed by a held text is `abrogat`, bridged or not.
    if (!split.status.includes(act.status)) return false;
  }
  const domains = split.domain;
  if (domains !== undefined) {
    const held = summary?.domains.some((d) => domains.includes(d)) ?? false;
    if (!held) return false;
  }
  if (split.category !== undefined) {
    if (summary?.documentCategory == null || !split.category.includes(summary.documentCategory)) {
      return false;
    }
  }
  if (split.penaltiesMentioned !== undefined) {
    if (summary?.penaltiesMentioned !== split.penaltiesMentioned) return false;
  }
  return true;
};

/**
 * Act ids in result order (see the head of this file), each act once. `fullNameHits`: the names that
 * hold every content word.
 */
export const rankV2Acts = (
  nameHits: readonly V2EngineHit[],
  fullNameHits: readonly V2EngineHit[],
  unitHits: readonly V2EngineHit[]
): { order: string[]; scores: Map<string, number> } => {
  const idsOf = (hits: readonly V2EngineHit[]) => [...new Set(hits.map((h) => h.actId))];
  const full = idsOf(fullNameHits);
  const order = new Set(
    full.length === 0 ? [] : [...idsOf(nameHits).slice(0, 1), ...full.slice(0, V2_LEADING_NAMES)]
  );
  const names = idsOf([...fullNameHits, ...nameHits]).filter((id) => !order.has(id));
  const texts = idsOf(unitHits);
  for (let place = 0; place < Math.max(names.length, texts.length); place += 1) {
    for (const actId of [names[place], texts[place]]) if (actId !== undefined) order.add(actId);
  }
  const scores = new Map<string, number>();
  for (const h of [...nameHits, ...fullNameHits, ...unitHits]) {
    if (!scores.has(h.actId)) scores.set(h.actId, h.score);
  }
  return { order: [...order], scores };
};

export interface V2SearchQuery {
  readonly q: string;
  readonly filter: FilterInput;
  readonly channel: 'auto' | 'sections' | 'docs';
  readonly includeHistorical: boolean;
  readonly limit: number;
}

export interface V2SearchDeps {
  readonly engine: LegalV2SearchEngine;
  readonly acts: LegalActsRepo;
  readonly verifier: LegalV2HitVerifier;
  readonly passageActs: PassageActs;
  readonly clientBaseUrl: string;
}

interface SectionHit {
  readonly h: V2EngineHit;
  readonly use: VerifiedUse;
  readonly passage: Passage;
}

/** An act whose facts could not be read: no passage of it is shown. */
const UNKNOWN_ACT: PassageAct = { open: false, sanctions: true, individual: true, strict: true };

export const V2_VERIFIED_CAVEAT =
  'Fragmentele sunt verificate pe textul public servit acum; potrivirile care nu pot fi verificate sunt omise și nu sunt numărate.';

/** From the verified occurrence, never from the index's first use. */
const sectionKeyOf = (v: VerifiedUse): string => {
  if (v.use.provisionSeq === null) return `unit:${v.use.unitId}:at:${String(v.use.charStart)}`;
  return v.composed
    ? `unit:${v.use.unitId}:seq:${String(v.use.provisionSeq)}`
    : (v.address ?? `seq:${String(v.use.provisionSeq)}`);
};

/**
 * The engine part of `legalSearch` on the v2 source. The identifier router
 * (an exact citation) runs before this in `searchLegal`, unchanged, over the
 * v2 acts repo.
 */
export const searchLegalV2Engine = async (
  deps: V2SearchDeps,
  query: V2SearchQuery
): Promise<Result<LegalSearchResult, ApiError>> => {
  const split = splitV2Filter(query.filter, query.includeHistorical);
  if (split.unsupported.length > 0) {
    return err(
      invalidInput(
        `legal search: the engine cannot express ${split.unsupported.join(', ')}`,
        'filter'
      )
    );
  }
  const limit = Math.min(Math.max(query.limit, 1), 50);
  const mayBeName = contentWords(query.q).split(' ').length <= V2_FULL_NAME_WORDS;
  const [actsRes, fullRes, unitsRes] = await Promise.all([
    deps.engine.searchActs(query.q, split.engine, V2_NAME_WINDOW),
    mayBeName ? deps.engine.searchActs(query.q, split.engine, V2_NAME_WINDOW, true) : null,
    // Totals are never served on v2 (unverifiable hits are dropped), so none is counted.
    deps.engine.searchUnits(query.q, split.engine, V2_UNIT_WINDOW, false),
  ]);
  if (actsRes.isErr()) return err(actsRes.error);
  if (fullRes?.isErr() === true) return err(fullRes.error);
  if (unitsRes.isErr()) return err(unitsRes.error);

  // Verify every unit hit against public, servable legal_v2 rows first.
  const unitHits = unitsRes.value.hits;
  const [verified, facts] = await Promise.all([
    deps.verifier.verifyUses(unitHits.map((h, key) => ({ key, actId: h.actId, uses: h.uses }))),
    deps.passageActs([...new Set(unitHits.map((h) => h.actId))]),
  ]);
  if (verified.isErr()) return err(verified.error);
  const person = asksForPerson(query.q);
  const kept = new Map<V2EngineHit, Omit<SectionHit, 'h'>>();
  for (const [key, h] of unitHits.entries()) {
    const use = verified.value.get(key);
    if (use === undefined) continue;
    const act = (facts.isOk() ? facts.value.get(h.actId) : undefined) ?? UNKNOWN_ACT;
    const where =
      h.inArticle === true && use.inArticle
        ? 'article'
        : h.inArticle !== true && use.use.provisionSeq === null
          ? 'text'
          : 'provision';
    const passage = passageOf(use.sameWording ? h.snippet : null, where, act, person, h.before);
    if (passage !== 'none') kept.set(h, { use, passage });
  }

  // The law that the whole search names. A search with a filter, or for places alone, stays as it is.
  const plain =
    query.channel !== 'sections' && Object.values(query.filter).every((v) => v === undefined);
  const named = plain ? lawNamed(query.q) : undefined;
  const nameHits = actsRes.value.hits;
  const fullNameHits = fullRes?.isOk() === true ? fullRes.value.hits : [];
  const wanted = [
    ...new Set([
      ...(named === undefined ? [] : [named.actId]),
      ...[...nameHits, ...fullNameHits, ...kept.keys()].map((h) => h.actId),
    ]),
  ];
  const [found, provRes] = await Promise.all([
    deps.acts.findActsByIds(wanted),
    deps.acts.versionProvenanceForActs(wanted),
  ]);
  if (found.isErr()) return err(found.error);
  if (provRes.isErr()) return err(provRes.error);
  const byId = new Map(found.value.map((a) => [a.actId, a]));
  // Bridged facts are keyed by ACT, never through the default form: an act whose latest form has
  // no text, or that has no v2 text at all, keeps its summary and so its domain/category filters.
  if (deps.acts.summariesForActs === undefined) {
    return err(serviceUnavailable('legal search: the acts repo has no by-act summaries'));
  }
  const sums = await deps.acts.summariesForActs(wanted);
  if (sums.isErr()) return err(sums.error);
  const summaryOf = (actId: string): LegalActSummary | null => sums.value.get(actId) ?? null;

  // The filters before the order: an act they drop takes no place and decides nothing.
  const eligible = new Map<string, LegalAct>();
  for (const actId of wanted) {
    const act = byId.get(actId);
    // Not a public current legal_v2 act: dropped, and (privacy) not counted.
    if (act === undefined || act.ended === true) continue;
    if (passesBridgedFilters(act, summaryOf(actId), split)) eligible.set(actId, act);
  }
  const isEligible = (h: V2EngineHit): boolean => eligible.has(h.actId);
  const ranked = rankV2Acts(
    nameHits.filter(isEligible),
    fullNameHits.filter(isEligible),
    [...kept.keys()].filter(isEligible)
  );

  const leads =
    named !== undefined && eligible.get(named.actId)?.displayCitation === named.servedAs;
  const order = leads
    ? [named.actId, ...ranked.order.filter((actId) => actId !== named.actId)]
    : ranked.order;

  const wantSections = query.channel !== 'docs';
  const page = order.slice(0, limit).flatMap((actId) => {
    const act = eligible.get(actId);
    return act === undefined ? [] : [act];
  });
  const acts: LegalDocHit[] = page.map((act) => ({
    act,
    summary: summaryOf(act.actId),
    score: ranked.scores.get(act.actId) ?? 0,
    provenance: provRes.value.get(act.actId) ?? null,
  }));
  // An act's first passages, in the engine's order; an `act` hit has none to give.
  const passagesOf = new Map<string, SectionHit[]>();
  for (const [h, { use, passage }] of wantSections ? kept : []) {
    const list = passagesOf.get(h.actId) ?? [];
    if (passage !== 'act' && list.length < V2_SECTIONS_PER_ACT) list.push({ h, use, passage });
    passagesOf.set(h.actId, list);
  }
  const wantedSections = page.flatMap((act) =>
    (passagesOf.get(act.actId) ?? []).map((found) => ({ act, ...found }))
  );
  // The outline is read only for a section that is returned (never for docs-only results), and only
  // for one it can name; a few at a time, so one search never takes the whole pool.
  const sections: LegalSectionHit[] = [];
  for (let at = 0; at < wantedSections.length; at += OUTLINE_READS) {
    const batch = wantedSections.slice(at, at + OUTLINE_READS);
    const paths = await Promise.all(
      batch.map(async ({ act, use }) =>
        use.use.provisionSeq !== null && deps.verifier.confirmPath !== undefined
          ? deps.verifier.confirmPath(act.actId, use)
          : ok(use.path)
      )
    );
    for (const [n, { act, h, use, passage }] of batch.entries()) {
      const path = paths[n];
      if (path === undefined) continue;
      if (path.isErr()) return err(path.error);
      if (
        path.value === null &&
        use.use.provisionSeq !== null &&
        deps.verifier.confirmPath !== undefined
      )
        continue;
      const provenance = provRes.value.get(act.actId) ?? null;
      // The served form's own facts, with the act's amendment facts merged in.
      const served: LegalVersionProvenance = {
        ...use.servedForm,
        amendedAfterPublication: provenance?.amendedAfterPublication ?? null,
        latestConsolidationDate: provenance?.latestConsolidationDate ?? null,
        latestConsolidationLoaded: provenance?.latestConsolidationLoaded ?? false,
      };
      const documentId = use.servedForm.documentId ?? '';
      sections.push({
        actId: act.actId,
        displayCitation: act.displayCitation,
        status: act.status,
        documentId,
        sectionKey: sectionKeyOf(use),
        articleNumber: null,
        nodeLabel: use.label,
        nodePath: path.value,
        charStart: use.charStart,
        charEnd: use.charEnd,
        snippet: passage === 'shown' ? h.snippet : null,
        portalDeepLink: `${deps.clientBaseUrl}/legislation/acts/${act.actId}?doc=${encodeURIComponent(JSON.stringify(documentId))}`,
        score: h.score,
        // The text is this form's, so its provenance is this form's.
        provenance: served,
        servedForm: served,
      });
    }
  }

  const caveats = [V2_SEMANTIC_CAVEAT, V2_VERIFIED_CAVEAT];
  if (acts.length > 0) caveats.push(V2_CONSOLIDATION_CAVEAT);
  const callerFilteredBridged =
    (split.status !== undefined && !isDefaultLiveGate(split.status)) ||
    split.domain !== undefined ||
    split.category !== undefined ||
    split.penaltiesMentioned !== undefined;
  if (callerFilteredBridged) caveats.push(V2_BRIDGED_FILTER_CAVEAT);

  return ok({
    acts,
    sections,
    caveats,
    engine: 'opensearch',
    // Merged legs, dropped unverifiable hits, bridged post-filters: no total
    // is exact, and the dropped hits are deliberately not counted (privacy).
    actsTotal: null,
    // Counting raw hits would reveal rejected candidates and double count provisions.
    // The ordered IDs are distinct, hydrated, public, and pass the requested filters.
    ...(query.channel !== 'sections' &&
      order.length > page.length && { moreVerifiedActs: true as const }),
    sectionsTotal: null,
    totalsExhaustive: false,
    degraded: false,
    asOf: unitsRes.value.asOf < actsRes.value.asOf ? unitsRes.value.asOf : actsRes.value.asOf,
    unhydratedHits: 0,
  });
};
