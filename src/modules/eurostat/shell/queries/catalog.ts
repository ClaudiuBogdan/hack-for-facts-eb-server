/** Catalogue search, and the structure of one dataset. */
import { sql } from 'kysely';

import { foldDiacritics } from '@/modules/shared/index.js';

import { isInstalled } from './cache.js';
import {
  EurostatError,
  fullPublicationOf,
  loadDataset,
  pageOf,
  servedMetadata,
  toMetadata,
  translationJoin,
  type Release,
  type Trx,
} from './release.js';
import {
  isProduct,
  memoKey,
  NO_SERIES,
  productTable,
  selectSeries,
  seriesTable,
  snapshotOf,
  targetOf,
  type Filters,
  type Target,
} from './selection.js';
import { periodSpans } from '../../core/observations.js';

import type { Memo } from './memo.js';
import type { Input, Responses } from '../../core/types.js';

/** Words that say nothing about a topic. The rest must all be in `search_text`. */
const STOP_WORDS = new Set(
  'a al ale and by care cu de din for from in la of on per pe pentru si the to'.split(' ')
);
const SAMPLE = 10;
/** The name `members` accepts for the periods, which are not a source axis. */
const TIME = 'time';

const wordsOf = (folded: string): readonly string[] => {
  const words = [...new Set(folded.split(/[\s,;:()"'?!]+/u).filter((word) => word !== ''))];
  const topical = words.filter((word) => !STOP_WORDS.has(word));
  return topical.length > 0 ? topical : words;
};

interface HitRow {
  readonly code: string;
  readonly title: string;
  readonly source_url: string;
  readonly updated: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly available: boolean;
}

/** The release's public datasets: exactly what an empty search pages through. */
const countDatasets = async (trx: Trx, release: Release): Promise<number | null> => {
  const { rows } = await sql<{ total: number }>`
    select count(*)::int as total
    from eurostat.dataset d
    where d.publication_id = ${release.id} and d.privacy_class = 'public'`.execute(trx);
  return rows[0]?.total ?? null;
};

/**
 * Order: the exact code, codes that start with the text, the whole phrase from the start of a
 * word ("rent" also matches "current", but lower), then the other matches; within each, datasets
 * with values first. The indexed search text starts with the folded product code.
 */
export const search = async (
  trx: Trx,
  release: Release,
  input: Input
): Promise<Responses['search']> => {
  const { limit, after } = pageOf(input);
  const typed = (input.q ?? '').trim();
  const codeText = typed.toUpperCase();
  const phrase = foldDiacritics(typed).replace(/\s+/gu, ' ');
  const words = wordsOf(phrase);
  // An overlay is published for all public codes at once. Choose one indexed
  // projection per release, including while the migration or grant is pending.
  let version = 'original';
  if (release.canReadRomanian && input.searchVersion !== 'original') {
    const { rows } = await sql<{ digest: string }>`
      select digest from eurostat.dataset_ro
      where publication_id=${release.id} and privacy_class='public' limit 1`.execute(trx);
    version = rows[0]?.digest ?? 'original';
  }
  if (input.searchVersion !== undefined && input.searchVersion !== version)
    throw new EurostatError(
      400,
      'That translation is unavailable for this release. Restart the search.'
    );
  const selected = { ...release, canReadRomanian: version !== 'original' };
  const text = selected.canReadRomanian ? sql`ro.search_text` : sql`d.search_text`;
  // Romanian "mediu" can mean either average or environment. "Venit mediu"
  // must not match environmental tax revenues, even when both words occur.
  const income =
    /\bvenit[a-z]*(?: (?:net|brut)[a-z]*)? (?:mediu|medie|medii)\b/u.test(phrase) ||
    /^(?:income (?:average|mean)|(?:average|mean) income)$/u.test(phrase);
  // A breakdown by income group does not make the indicator an income measure.
  const average = income
    ? sql`split_part(lower(d.title), ' by ', 1) ~ '(^|[^a-z])(mean|average)([^a-z]|$)'
          and split_part(lower(d.title), ' by ', 1) ~ '(^|[^a-z])incomes?([^a-z]|$)'`
    : sql`true`;
  const everyWord = sql.join(
    words.map((word) => {
      const literal = word.replace(/[!%_]/gu, '!$&');
      return sql`${text} like ${'%' + literal + '%'} escape '!'`;
    }),
    sql` and `
  );
  const matches =
    typed === ''
      ? sql`true`
      : words.length === 0
        ? sql`starts_with(d.code, ${codeText})`
        : everyWord;
  const preferred =
    phrase === 'pensii'
      ? 'SPR_EXP_PENS'
      : phrase === 'taxe'
        ? 'GOV_10A_TAXAG'
        : phrase === 'somaj'
          ? 'UNE_RT_A'
          : '';
  const { rows } = await sql<HitRow>`
    select d.code, d.title, d.source_url, d.updated, ${servedMetadata(selected)} as metadata,
           ${release.kind === 'full'}::boolean and exists (
             select 1 from eurostat.product p
             where p.publication_id = d.publication_id and p.code = d.code
               and p.privacy_class = 'public'
           ) as available
    from eurostat.dataset d ${translationJoin(selected)}
    where d.publication_id = ${release.id} and d.privacy_class = 'public' and ${matches} and ${average}
    order by d.code = ${codeText} desc, starts_with(d.code, ${codeText}) desc, d.code = ${preferred} desc,
             strpos(' ' || ${text}, ${` ${phrase}`}) > 0 desc, available desc,
             d.code collate "C"
    limit ${limit + 1} offset ${after}`.execute(trx);
  // The cache changes between reads. Never reorder a paged result by cache residency.
  const cached = new Set<string>();
  if (rows.length > 0 && (await isInstalled(trx))) {
    const held = await sql<{ code: string }>`select s.code from eurostat.cache_state s
       join eurostat.cached_product p using(publication_id,code,snapshot)
       where s.publication_id=${release.id} and s.code=any(${rows.map((r) => r.code)}::text[])
        and p.privacy_class='public' and not exists(select from eurostat.product original where original.publication_id=s.publication_id and original.code=s.code)`.execute(
      trx
    );
    for (const entry of held.rows) cached.add(entry.code);
  }
  return {
    publication: release.id,
    searchVersion: version,
    fullPublication: await fullPublicationOf(trx),
    total: typed === '' && after === 0 ? await countDatasets(trx, release) : null,
    items: rows.slice(0, limit).map((row) => ({
      code: row.code,
      title: row.title,
      sourceUrl: row.source_url,
      updated: row.updated,
      available: row.available || cached.has(row.code),
      metadata: toMetadata(row.metadata),
    })),
    next: rows.length > limit ? after + limit : null,
  };
};

/** The capture time of the catalogue file that lists the dataset; null when not in the manifest. */
const catalogueCapturedAtOf = async (
  trx: Trx,
  release: Release,
  code: string
): Promise<string | null> => {
  const { rows } = await sql<{ captured_at: unknown }>`
    select jsonb_path_query_first(
             p.manifest,
             '$[*] ? (@.key == $key).capturedAt',
             jsonb_build_object(
               'key', case d.family when 'main' then 'flows.xml' when 'comext' then 'ds.xml' end
             )
           ) as captured_at
    from eurostat.dataset d
    join eurostat.publication p on p.id = d.publication_id
    where d.publication_id = ${release.id} and d.code = ${code}`.execute(trx);
  const capturedAt = rows[0]?.captured_at;
  return typeof capturedAt === 'string' ? capturedAt : null;
};

export const describe = async (
  trx: Trx,
  release: Release,
  input: Input
): Promise<Responses['describe']> => {
  const loaded = await loadDataset(trx, release, input);
  const code = loaded.answer !== null ? loaded.answer.code : loaded.dataset.code;
  const catalogueCapturedAt = await catalogueCapturedAtOf(trx, release, code);
  if (loaded.answer !== null) return { ...loaded.answer, catalogueCapturedAt };
  const { dataset, family, metadata, product } = loaded;
  const target = targetOf(release, dataset.code, product, input);
  const { rows: axes } = await sql<{ axis: string; count: number; sample: string[] }>`
    select a.axis, jsonb_array_length(p.members -> a.axis) as count,
           array(
             select m.code
             from jsonb_array_elements_text(p.members -> a.axis) with ordinality as m(code, position)
             where m.position <= ${SAMPLE}
             order by m.position
           ) as sample
    from ${productTable(target)}
    cross join lateral unnest(p.axes) with ordinality as a(axis, position)
    where ${isProduct(target)}
    order by a.position`.execute(trx);
  return {
    ...dataset,
    ...snapshotOf(target),
    family,
    metadata,
    axes,
    periods: periodSpans(product.periods),
    counts: {
      series: product.series_count,
      numeric: product.numeric_count,
      flagged: product.flagged_count,
      missing: product.missing_count,
      flaggedMissing: product.flagged_missing_count,
    },
    catalogueCapturedAt,
  };
};

/** The members of an axis that the selected series really have, in the order of the full list. */
const membersWithin = async (
  trx: Trx,
  target: Target,
  filters: Filters,
  axis: string
): Promise<readonly string[]> => {
  const selection = await selectSeries(trx, target, filters);
  const { rows } = await sql<{ code: string }>`
    with found as materialized (
      select distinct s.dimensions ->> ${axis}::text as code
      from ${seriesTable(target)}
      where ${selection}
    )
    select m.code
    from ${productTable(target)}
    cross join lateral jsonb_array_elements_text(p.members -> ${axis}::text)
      with ordinality as m(code, position)
    join found on found.code = m.code
    where ${isProduct(target)}
    order by m.position`.execute(trx);
  return rows.map((row) => row.code);
};

/** The periods where a selected series has a value or a flag. A plain `:` says nothing. */
const periodsWithin = async (
  trx: Trx,
  target: Target,
  filters: Filters
): Promise<readonly string[]> => {
  const selection = await selectSeries(trx, target, filters);
  const { rows } = await sql<{ position: number }>`
    select distinct c.position::int as position
    from ${seriesTable(target)}
    cross join lateral unnest(s.cells) with ordinality as c(cell, position)
    where ${selection} and c.cell <> ':'`.execute(trx);
  const positions = new Set(rows.map((row) => row.position));
  return target.product.periods.filter((_period, index) => positions.has(index + 1));
};

/**
 * The members of one axis. Without filters, that a member exists does not mean it has a series
 * with every other; with filters, each one has a series that matches them.
 */
export const members = async (
  trx: Trx,
  release: Release,
  input: Input,
  memo: Memo
): Promise<Responses['members']> => {
  const { limit, after } = pageOf(input);
  const loaded = await loadDataset(trx, release, input);
  if (loaded.answer !== null) return loaded.answer;
  const { dataset, product } = loaded;
  const target = targetOf(release, dataset.code, product, input);
  const axis = input.axis ?? '';
  if (axis !== TIME && !product.axes.includes(axis))
    throw new EurostatError(400, `axis must be one of: ${[...product.axes, TIME].join(', ')}.`);
  const pageFrom = (codes: readonly string[], total: number) => ({
    ...dataset,
    ...snapshotOf(target),
    axis,
    total,
    items: codes.map((code) => ({ code })),
    next: after + limit < total ? after + limit : null,
  });
  const filters = input.filters ?? {};
  if (Object.keys(filters).length > 0) {
    // The whole list is kept, so a later page does not read the series again.
    const codes = await memo.through(memoKey('members', target, filters, [axis]), () =>
      axis === TIME
        ? periodsWithin(trx, target, filters)
        : membersWithin(trx, target, filters, axis)
    );
    const empty =
      axis === TIME
        ? 'Every filter is valid, but the source has no value or flag for this combination in any period.'
        : NO_SERIES;
    return {
      ...pageFrom(codes.slice(after, after + limit), codes.length),
      filters,
      note: codes.length === 0 ? empty : null,
    };
  }
  if (axis === TIME)
    return pageFrom(product.periods.slice(after, after + limit), product.periods.length);
  const { rows } = await sql<{ total: number; codes: string[] }>`
    select jsonb_array_length(p.members -> ${axis}::text) as total,
           array(
             select m.code
             from jsonb_array_elements_text(p.members -> ${axis}::text)
               with ordinality as m(code, position)
             order by m.position
             limit ${limit} offset ${after}
           ) as codes
    from ${productTable(target)}
    where ${isProduct(target)}`.execute(trx);
  const row = rows[0];
  return pageFrom(row?.codes ?? [], row?.total ?? 0);
};
