import { err, ok, type Result } from 'neverthrow';

import {
  databaseError,
  type AnnualPopulationCell,
  type AnnualPopulationSnapshot,
  type ApiError,
} from '@/modules/shared/index.js';

import type { AppliedPopulation, BudgetSeriesPoint, TimeseriesQuery } from '../../core/types.js';

// An explicit projection prevents publication locators, source hashes and
// internal release information from entering the tool result.
function observation(cell: AnnualPopulationCell): AppliedPopulation | null {
  const { metadata: m, year, population } = cell;
  if (m == null || typeof population !== 'string' || !/^[1-9][0-9]{0,8}$/u.test(population))
    return null;
  const {
    sourceYearMin,
    sourceYearMax,
    calculation,
    carriedCount,
    provisionalCount,
    constituentCount,
  } = m;
  const someCarried = sourceYearMin < year;
  const allCarried = sourceYearMax < year;
  if (
    ![sourceYearMin, sourceYearMax, carriedCount, provisionalCount, constituentCount].every(
      Number.isSafeInteger
    ) ||
    sourceYearMin < 1 ||
    sourceYearMax > year ||
    sourceYearMin > sourceYearMax ||
    m.maxCarryAge !== year - sourceYearMin ||
    constituentCount < 1 ||
    carriedCount < 0 ||
    carriedCount > constituentCount ||
    provisionalCount < 0 ||
    provisionalCount > constituentCount ||
    !['SOURCE', 'TERRITORY_SUM'].includes(calculation) ||
    (calculation === 'SOURCE' && constituentCount !== 1) ||
    (sourceYearMin !== sourceYearMax && constituentCount < 2) ||
    someCarried !== (carriedCount !== 0) ||
    allCarried !== (carriedCount === constituentCount)
  )
    return null;
  return {
    persons: population,
    sourceYearMin,
    sourceYearMax,
    calculation,
    carriedCount,
    provisionalCount,
  };
}

export async function attachChangePopulation(
  snapshot: AnnualPopulationSnapshot,
  query: TimeseriesQuery,
  rows: readonly BudgetSeriesPoint[]
): Promise<Result<readonly BudgetSeriesPoint[], ApiError>> {
  const { yearFrom: from, yearTo: to } = query;
  if (
    from === undefined ||
    to === undefined ||
    rows[0]?.period.year !== from ||
    rows.at(-1)?.period.year !== to
  )
    return ok(rows);
  try {
    // Amounts have already passed the entity disclosure gate. Select at most
    // one public territorial executive inside the very same read snapshot.
    const anchors = await snapshot.trx
      .selectFrom('core.public_entities as e')
      .innerJoin('core.territories as t', 't.id', 'e.territory_id')
      .select('t.id')
      .where('e.cui', '=', query.entityCui)
      .where('e.is_territorial_executive', '=', true)
      .where('t.privacy_class', '=', 'public')
      .limit(2)
      .execute();
    const id = anchors[0]?.id;
    if (id === undefined || !Number.isSafeInteger(id) || id < 1 || anchors.length !== 1)
      return ok(rows);
    const cells = await snapshot.cells([id], [from, to]);
    if (cells.isErr()) return err(cells.error);
    return ok(
      rows.map((point) => {
        const year = point.period.year;
        if (year !== from && year !== to) return point;
        const matching = cells.value.filter((c) => c.year === year && c.territoryId === id);
        return {
          ...point,
          appliedPopulation:
            matching.length === 1 && matching[0] !== undefined ? observation(matching[0]) : null,
        };
      })
    );
  } catch (cause) {
    return err(databaseError('Comparison population unavailable', cause));
  }
}
