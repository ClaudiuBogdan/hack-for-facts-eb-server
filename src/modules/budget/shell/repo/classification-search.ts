import { sql, type RawBuilder } from 'kysely';

/** Search the dimension tables only. Preserve the published label and its code. */
export function classificationSearch(column: RawBuilder<unknown>, text: string) {
  const folded = sql`lower(translate(normalize(${column}, NFC), 'ăâîșşțţĂÂÎȘŞȚŢ', 'aaissttaaisstt'))`;
  const label = sql`trim(regexp_replace(${folded}, '[^a-z0-9]+', ' ', 'g'))`;
  const words =
    text
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .match(/[a-z0-9]+/gu) ?? [];
  const phrase = words.join(' ');
  return {
    match:
      words.length === 0
        ? sql`false`
        : sql`${label} like all(${[...new Set(words)].map((word) => `%${word}%`)}::text[])`,
    order: sql`(${label} = ${phrase}) desc nulls last, (strpos(${label}, ${phrase}) > 0) desc nulls last, length(${label}) asc`,
  };
}
