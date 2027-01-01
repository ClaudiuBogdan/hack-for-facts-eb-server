/** Catalogue search, and the structure of one dataset. */
import { sql } from 'kysely';

import { foldDiacritics } from '@/modules/shared/index.js';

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
import { periodSpans } from '../../core/observations.js';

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
      available: row.available,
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
  const { rows: axes } = await sql<{ axis: string; count: number; sample: string[] }>`
    select a.axis, jsonb_array_length(p.members -> a.axis) as count,
           array(
             select m.code
             from jsonb_array_elements_text(p.members -> a.axis) with ordinality as m(code, position)
             where m.position <= ${SAMPLE}
             order by m.position
           ) as sample
    from eurostat.product p
    cross join lateral unnest(p.axes) with ordinality as a(axis, position)
    where p.publication_id = ${release.id} and p.code = ${dataset.code}
    order by a.position`.execute(trx);
  return {
    ...dataset,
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

/** The members of one axis. That a member exists does not mean it has a series with every other. */
export const members = async (
  trx: Trx,
  release: Release,
  input: Input
): Promise<Responses['members']> => {
  const { limit, after } = pageOf(input);
  const loaded = await loadDataset(trx, release, input);
  if (loaded.answer !== null) return loaded.answer;
  const { dataset, product } = loaded;
  const axis = input.axis ?? '';
  const pageFrom = (codes: readonly string[], total: number) => ({
    ...dataset,
    axis,
    total,
    items: codes.map((code) => ({ code })),
    next: after + limit < total ? after + limit : null,
  });
  if (axis === TIME)
    return pageFrom(product.periods.slice(after, after + limit), product.periods.length);
  if (!product.axes.includes(axis))
    throw new EurostatError(400, `axis must be one of: ${[...product.axes, TIME].join(', ')}.`);
  const { rows } = await sql<{ total: number; codes: string[] }>`
    select jsonb_array_length(p.members -> ${axis}::text) as total,
           array(
             select m.code
             from jsonb_array_elements_text(p.members -> ${axis}::text)
               with ordinality as m(code, position)
             order by m.position
             limit ${limit} offset ${after}
           ) as codes
    from eurostat.product p
    where p.publication_id = ${release.id} and p.code = ${dataset.code}`.execute(trx);
  const row = rows[0];
  return pageFrom(row?.codes ?? [], row?.total ?? 0);
};
