/**
 * Budget module — discovery / name-resolution repo (plan §7.4/§7.5).
 *
 * Resolves Romanian names → filter values (the Entity Resolution Gate):
 *  - `entity`     → public institution by CUI or Romanian name.
 *  - `territory`  → SIRUTA/uat, via core.territories (the kernel territory hub).
 *  - functional / economic → prefix or Romanian label on the two small
 *    classification catalogs. A catalog match is not evidence of spending.
 */

import { sql, type Kysely } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  databaseError,
  invalidInput,
  FOLDED_PATTERN_MAX,
  foldDiacritics,
  foldedPattern,
  makeNaturalPersonFormRepo,
  taxCodeOf,
  withMaskedNames,
  type NaturalPersonFormRepo,
  type ApiError,
  type ProdDatabase,
} from '@/modules/shared/index.js';

import { classificationSearch } from './classification-search.js';
import { publicEntityIdentitySql } from './legacy-entity-predicates.js';

import type { BudgetDiscoveryRepo } from '../../core/ports.js';
import type { BudgetResolveDim, ResolveMatch } from '../../core/types.js';

type Db = Kysely<ProdDatabase>;

// Keep ordinary broad name searches to one small registry read. This is a
// probe, never a ceiling on the number of hidden names a search can cross.
const NAME_PROBE = 256;

const clampLimit = (n: number): number => Math.min(Math.max(Math.floor(n), 1), 25);

const likePattern = (q: string): string => `%${q.trim().replace(/[\\%_]/gu, (m) => `\\${m}`)}%`;

const looksLikeCode = (q: string): boolean => /^[0-9][0-9.]*$/u.test(q.trim());

export const makeBudgetDiscoveryRepo = (
  db: Db,
  forms: NaturalPersonFormRepo = makeNaturalPersonFormRepo(db)
): BudgetDiscoveryRepo => {
  const resolveEntity = async (
    q: string,
    limit: number
  ): Promise<Result<readonly ResolveMatch[], ApiError>> => {
    const code = taxCodeOf(q);
    // Match a whole identifier only. A number inside a school name is still text.
    const pattern = code ?? foldedPattern(q);
    if (pattern === '') return ok([]);
    // The shared matcher caps long patterns. Preserve the full text in that case.
    const match =
      code !== undefined
        ? sql<boolean>`e.cui = ${code}`
        : foldDiacritics(q).length > FOLDED_PATTERN_MAX
          ? sql<boolean>`e.name ilike ${likePattern(q)} escape '\\'`
          : sql<boolean>`(case when e.name is nfc normalized then e.name else normalize(e.name, NFC) end) ~ ${pattern}`;
    // Filter restricted identities before taking the page or checking ambiguity.
    const candidates = db
      .selectFrom('core.public_entities as e')
      .leftJoin('core.organizations as o', 'o.cui', 'e.cui')
      .select(['e.cui', 'e.name', 'e.entity_type', 'e.is_uat'])
      .where(publicEntityIdentitySql('e.cui'))
      .where(match)
      .orderBy(sql`length(e.name)`)
      .orderBy('e.cui', 'asc');
    // A public identifier may return a masked label. Name search must behave as if
    // those rows were absent, including when deciding whether there is a second hit.
    const rows = await candidates.limit(code === undefined ? NAME_PROBE : 1).execute();
    const matches = (visible: typeof rows): ResolveMatch[] =>
      visible.slice(0, limit).map((r) => ({
        dim: 'entity' as const,
        value: r.cui,
        label: r.name,
        hint: r.is_uat === true ? 'UAT' : (r.entity_type ?? null),
        score: null,
        ambiguous: visible.length > 1,
      }));
    if (code !== undefined)
      return withMaskedNames(
        forms,
        matches(rows),
        (row) => [row.value],
        (row, isPerson, mask) =>
          isPerson(row.value) ? { ...row, label: mask(row.label) ?? row.value } : row
      );
    const check = async (hits: typeof rows) => {
      // A formatted code in stored data would miss both the exact identity join
      // and the kernel's by-code mask. Normalize user input only, never guess a row.
      const canonical = hits.filter(({ cui }) => taxCodeOf(cui) === cui);
      const hidden = await forms.naturalPersonCodes(
        canonical.map((r) => r.cui),
        { checkOnEmpty: true }
      );
      return hidden.map((codes) => canonical.filter((r) => !codes.has(r.cui)));
    };
    const visible = await check(rows);
    if (visible.isErr()) return err(visible.error);
    // Two visible hits settle ambiguity even at limit one. If masked names
    // displaced a required hit, recheck the complete selection as one batch.
    if (rows.length < NAME_PROBE || visible.value.length >= Math.max(2, limit))
      return ok(matches(visible.value));
    return (await check(await candidates.execute())).map(matches);
  };

  const resolveTerritory = async (q: string, limit: number): Promise<readonly ResolveMatch[]> => {
    const pattern = likePattern(q);
    const rows = await db
      .selectFrom('core.territories as t')
      .select(['t.territorial_siruta_code', 't.name', 't.county_name', 't.county_code'])
      .where(
        sql<boolean>`(t.name ilike ${pattern} escape '\\' or t.county_name ilike ${pattern} escape '\\')`
      )
      .where('t.territorial_siruta_code', 'is not', null)
      .where('t.level', 'in', ['county', 'uat', 'locality'])
      .where(
        sql<boolean>`exists (select 1 from core.public_entities pe where pe.territory_id = t.id)`
      )
      .orderBy(sql`length(t.name)`)
      .limit(limit + 1)
      .execute();
    const ambiguous = rows.length > limit;
    return rows
      .slice(0, limit)
      .filter(
        (r): r is typeof r & { territorial_siruta_code: string } =>
          r.territorial_siruta_code !== null
      )
      .map((r) => ({
        dim: 'territory' as const,
        value: r.territorial_siruta_code,
        label: r.name,
        hint: r.county_name ?? r.county_code ?? null,
        score: null,
        ambiguous,
      }));
  };

  const resolveClassification = async (
    dim: 'functional' | 'economic',
    q: string,
    limit: number
  ): Promise<readonly ResolveMatch[]> => {
    const table =
      dim === 'functional'
        ? 'budget.functional_classifications'
        : 'budget.economic_classifications';
    const codeCol = dim === 'functional' ? 'functional_code' : 'economic_code';
    const nameCol = dim === 'functional' ? 'functional_name' : 'economic_name';
    const code = sql.ref(`d.${codeCol}`);
    const name = sql.ref(`d.${nameCol}`);
    const tableRef = sql.ref(table);
    const search = classificationSearch(name, q);
    const byCode = looksLikeCode(q);
    const cond = byCode ? sql`${code} like ${`${q.trim()}%`}` : search.match;
    const stmt = sql<{ code: string; name: string | null }>`
      select ${code} as code, ${name} as name
      from ${tableRef} as d
      where ${cond}
      order by ${byCode ? sql`` : sql`${search.order},`} ${code} asc
      limit ${limit + 1}
    `;
    const result = await stmt.execute(db);
    return result.rows.slice(0, limit).map((r) => ({
      dim,
      value: r.code,
      label: r.name ?? r.code,
      hint: null,
      score: null,
      // A label can describe several codes even when all fit on the page.
      ambiguous: result.rows.length > 1,
    }));
  };

  const resolve = async (
    dim: BudgetResolveDim,
    q: string,
    rawLimit: number
  ): Promise<Result<readonly ResolveMatch[], ApiError>> => {
    if (q.trim().length < 2) return err(invalidInput('query must be at least 2 characters', 'q'));
    const limit = clampLimit(rawLimit);
    try {
      switch (dim) {
        case 'entity':
          return await resolveEntity(q, limit);
        case 'territory':
          return ok(await resolveTerritory(q, limit));
        case 'functional':
        case 'economic':
          return ok(await resolveClassification(dim, q, limit));
        default:
          return err(invalidInput(`unknown resolve dimension '${String(dim)}'`, 'dim'));
      }
    } catch (error) {
      return err(databaseError('resolve failed', error));
    }
  };

  return { resolve };
};
