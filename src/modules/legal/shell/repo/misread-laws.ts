/**
 * Citations of a law that the old corpus links to an ordinance (I-15): "Legea nr. 87/2006
 * pentru aprobarea OUG nr. 75/2005" goes to OUG 87/2006, the kind of the ordinance named in
 * the title with the number of the law. 2,795 references on production (2026-12-29). The old
 * corpus is not written any more, so the link is put right where it is read: for the 2,753 whose
 * title is clear. The others keep the stored link.
 *
 * Such a reference is read as a mention of the law, or as an unresolved one when the law is
 * not held. What it is stored to do (amend, repeal, approve) was read for the ordinance, or
 * for the act named in the title.
 */

import { sql, type RawBuilder, type SqlBool } from 'kysely';

/** A space, also a hard one. The database compares in the C locale: no `\m`, `\M` or `[[:alpha:]]` here. */
const S = '[\\s\\u00a0]';
/**
 * A law whose title names an ordinance by number and year, and no other number: "Legea nr. 87/2006
 * pentru aprobarea OUG nr. 75/2005", "Legea nr. 5/2020 (de aprobare a Ordonanței Guvernului nr. 3/2019)".
 */
const NAMES_AN_ORDINANCE =
  '^Legea nr[.] [0-9]+/[0-9]{4},? +[(]?(pentru|privind|prin|care|de|aprobare)[^0-9]*[^a-z]' +
  `(o[.]?u?[.]?g[.]?|ordonan[^0-9](a|ei|e|[^0-9]|elor|ele))(${S}+(de|urgen[^0-9]{1,3}|a|ale|guvernului|rom[^0-9]niei))*` +
  `${S}*(nr[.]?${S}*)?[0-9]+${S}*/${S}*[0-9]{4}[^0-9]*$`;

/** A second ordinance, with or without a number: one of the two may be the one of the law's own number. */
const ORDINANCE = '(ordonan|[^a-z]o[.\\s\\u00a0]*u?[.\\s\\u00a0]*g)';
const NAMES_TWO = `${ORDINANCE}.*${ORDINANCE}`;

/**
 * Everywhere: `r` is the alias of `legal.act_references`. The citation opens with the law whose number
 * and year the linked ordinance has, and its title names one ordinance, another one. Everything less certain
 * stays as stored: a law also approves the ordinance of its own number, and what changes that ordinance
 * is stored with it. So does a title with several numbers, a range or a date, and a number of two laws.
 */
const misread = (r: string): RawBuilder<SqlBool> => {
  const raw = sql.ref(`${r}.target_raw`);
  const target = sql.ref(`${r}.target_act_id`);
  return sql<SqlBool>`(case when ${sql.ref(`${r}.target_class`)} in ('og', 'oug') and ${target} is not null
      and ${raw} ~ '^Legea nr[.] [0-9]+/[0-9]{4}([ ,]|$)' and ${raw} ~* ${sql.lit(NAMES_AN_ORDINANCE)}
      and ${raw} !~* ${sql.lit(NAMES_TWO)}
    then exists (
      select 1 from legal.acts named, lateral (select split_part(named.act_natural_key, ':', 2) as number,
               split_part(named.act_natural_key, ':', 3) as year) n
       where named.act_id = ${target} and named.act_natural_key ~ '^(og|oug):[0-9]+:[0-9]{4}:$'
         and ${raw} ~ ('^Legea nr[.] 0*' || n.number || '/' || n.year || '[ ,]')
         and ${raw} !~ ('[^0-9]0*' || n.number || ${sql.lit(`${S}*/${S}*`)} || n.year || '[^0-9]*$')
         and (select count(distinct k.act_id) from legal_v2.act_citation_keys k
                join legal_v2.acts l on l.act_id = k.act_id and not l.ended and l.privacy_class = 'public'
               where k.privacy_class = 'public' and k.act_type = 'lege' and k.act_number = n.number
                 and k.act_year = n.year::smallint) < 2)
    else false end)`;
};

/** The reference is linked to the act it names. */
export const linkedRight = (r: string): RawBuilder<SqlBool> =>
  sql<SqlBool>`${misread(r)} is not true`;

/** ":87:2006:" of "lege:87:2006:": the same for the law and the ordinances of one number. */
const numberOf = (act: string): RawBuilder<string> =>
  sql<string>`substring(${sql.ref(`${act}.act_natural_key`)} from ':.*')`;

/** The ordinances with the number of the law `l`, by their unique key. */
const sameNumber = (l: string): RawBuilder<unknown> => sql`
  select o.act_id from legal.acts o
   where o.act_natural_key in ('og' || ${numberOf(l)}, 'oug' || ${numberOf(l)})`;

/**
 * The act a reference goes to; null when it names a law that is not held. The law is looked up
 * in legal_v2, which also holds the laws that the old corpus lacks (LEG-7TA6: 31 laws with 169 of
 * these references); an act has one id in both.
 */
export const targetAct = (r: string): RawBuilder<string | null> => {
  const stored = sql.ref(`${r}.target_act_id`);
  return sql<string | null>`case when ${misread(r)} then (
      select min(l.act_id) from legal.acts o
        join legal_v2.acts l on l.act_natural_key = 'lege' || ${numberOf('o')} and not l.ended
       where o.act_id = ${stored})
    else ${stored} end`;
};

/**
 * The reference goes to the act: the two sides of `targetAct` as conditions an index serves.
 * Without `mentions` only what is linked right, which keeps the index on act and relation for
 * the changes of an act with tens of thousands of references.
 */
export const goesTo = (r: string, actId: string, mentions: boolean): RawBuilder<SqlBool> => {
  const stored = sql.ref(`${r}.target_act_id`);
  const right = sql<SqlBool>`(${stored} = ${actId}::bigint and ${linkedRight(r)})`;
  if (!mentions) return right;
  return sql<SqlBool>`(${right}
    or (${stored} = any (array(
          select o.act_id from legal.acts l, lateral (${sameNumber('l')}) o
           where l.act_id = ${actId}::bigint and l.act_type = 'lege')) and ${misread(r)}))`;
};

/** A stored column of a reference, or what stands in its place when it is a mention of a law. */
export const readAs = <T>(r: string, stored: RawBuilder<T>, ofLaw: RawBuilder<T>): RawBuilder<T> =>
  sql<T>`case when ${misread(r)} then ${ofLaw} else ${stored} end`;

/**
 * Above this the number stands as stored: the 15 ordinances with more hold 2 of the wrong links
 * in 33,232 (production, 2026-12-29), and reading all of theirs would cost more than the card.
 */
const COUNTED_AGAIN = 1000;

/** The stored number of references to an act (`l`, of `legal.acts`), with these put right. */
export const inDegree = (l: string): RawBuilder<number | null> => {
  const type = sql.ref(`${l}.act_type`);
  return sql<number | null>`(${sql.ref(`${l}.in_degree`)} + case
    when ${type} = 'lege' then (
      select count(*) from legal.act_references r
       where r.target_act_id in (${sameNumber(l)} and o.in_degree <= ${sql.lit(COUNTED_AGAIN)})
         and ${misread('r')})
    when ${type} in ('og', 'oug') and ${sql.ref(`${l}.in_degree`)} <= ${sql.lit(COUNTED_AGAIN)} then -(
      select count(*) from legal.act_references r
       where r.target_act_id = ${sql.ref(`${l}.act_id`)} and ${misread('r')})
    else 0 end)::int`;
};

/**
 * The event `e` (`legal.act_status_events`) was read from such a reference. For the history of
 * one act: over the whole feed of changes it would double the time to hide 10 lines of 82,522.
 */
export const eventMisread = (e: string): RawBuilder<SqlBool> => {
  const evidence = sql.ref(`${e}.evidence`);
  return sql<SqlBool>`exists (
    select 1 from legal.act_references r
     where r.source_document_id = ${evidence} ->> 'source_document_id'
       and r.ref_index::text = ${evidence} ->> 'ref_index' and ${misread('r')})`;
};
