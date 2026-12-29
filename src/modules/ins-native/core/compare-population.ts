/** Two exact January readings. Geographic scope is one source level and its published parent. */
import { Decimal } from 'decimal.js';
import { err, ok, type Result } from 'neverthrow';

import {
  BUCHAREST_COUNTY_CODE,
  BUCHAREST_MUNICIPALITY_SIRUTA,
  BUCHAREST_SECTOR_SIRUTAS,
  invalidInput,
  serviceUnavailable,
  type ApiError,
} from '@/modules/shared/index.js';

import { readAnnualPopulation, type AnnualPopulationAdmission } from './annual-population.js';

import type { InsRepo } from './ports.js';
import type { InsTerritoryNode } from './types.js';

export interface PopulationInput {
  readonly fromYear: number;
  readonly toYear: number;
  readonly countyCode?: string;
  readonly expectedRevision?: string;
}

interface PopulationPair {
  readonly code: string;
  readonly name: string;
  readonly before: string | null;
  readonly after: string | null;
  readonly changePct: string | null;
}

export interface PopulationComparison {
  readonly items: readonly PopulationPair[];
  readonly parent: PopulationPair;
  readonly revisionId: string;
  readonly datasetCode: string;
  readonly paired: number;
  readonly zeroBase: number;
}

// A map is a bounded cross-section, never the first page of a list.
// The largest current county has fewer than 128 localities.
const MAX_AREAS = 128;
const inconsistent = () =>
  serviceUnavailable('Population geography is incomplete or inconsistent.');

function matchesArea(node: InsTerritoryNode, parent: InsTerritoryNode): boolean {
  if (parent.level === 'NATIONAL') {
    return node.level === 'NUTS3' && /^[A-Z]{1,2}$/u.test(node.code) && node.code !== 'RO';
  }
  return (
    node.level === 'LAU' &&
    node.parentCode === parent.code &&
    node.parentId === parent.territoryId &&
    /^[1-9]\d{0,7}$/u.test(node.code) &&
    (node.sirutaCode === null || node.sirutaCode === node.code) &&
    (node.code === BUCHAREST_MUNICIPALITY_SIRUTA) === (parent.code === BUCHAREST_COUNTY_CODE) &&
    !BUCHAREST_SECTOR_SIRUTAS.some((code) => code === node.code)
  );
}

export const comparePopulation = (
  outer: InsRepo,
  admission: AnnualPopulationAdmission,
  input: PopulationInput
): Promise<Result<PopulationComparison, ApiError>> => {
  const { fromYear, toYear, countyCode, expectedRevision } = input;
  if (
    !Number.isInteger(fromYear) ||
    !Number.isInteger(toYear) ||
    fromYear < 1000 ||
    fromYear >= toYear ||
    toYear > 9999
  ) {
    return Promise.resolve(
      err(invalidInput('Two increasing four-digit years are required.', 'fromYear'))
    );
  }
  if (expectedRevision !== undefined && expectedRevision !== admission.revisionId) {
    return Promise.resolve(
      err(serviceUnavailable('The population publication changed. Refresh the comparison.'))
    );
  }
  const county = countyCode !== undefined;
  const code = countyCode ?? 'RO';
  const level = county ? 'NUTS3' : 'NATIONAL';
  return outer.withSnapshot(async (repo): Promise<Result<PopulationComparison, ApiError>> => {
    const parents = await repo.territoriesByCodes([code], [level]);
    if (parents.isErr()) return err(parents.error);
    const parent = parents.value[0];
    if (county && parent === undefined)
      return err(invalidInput('Unknown county code.', 'countyCode'));
    if (
      parent === undefined ||
      parents.value.length !== 1 ||
      parent.level !== level ||
      parent.code !== code
    ) {
      return err(inconsistent());
    }
    const areas = await repo.listTerritories(
      county ? { levels: ['LAU'], parentCode: code } : { levels: ['NUTS3'] },
      MAX_AREAS + 1,
      0
    );
    if (areas.isErr()) return err(areas.error);
    const { nodes, hasNextPage, hasPreviousPage, totalCount } = areas.value;
    if (
      nodes.length === 0 ||
      nodes.length > MAX_AREAS ||
      hasNextPage ||
      hasPreviousPage ||
      (totalCount !== null && totalCount !== nodes.length) ||
      new Set(nodes.map((n) => n.code)).size !== nodes.length ||
      !nodes.every((n) => matchesArea(n, parent))
    )
      return err(inconsistent());

    // Reuse the admitted unit, all-age and all-sex pins. No carry-forward, sector substitution,
    // map-wide sum, per-location calls or conversion to floating point.
    const read = await readAnnualPopulation(repo, admission, {
      years: [fromYear, toYear],
      territories: [parent, ...nodes].map((n) => ({ key: n.code, territoryId: n.territoryId })),
    });
    if (read.isErr()) return err(read.error);
    const values = new Map(
      read.value.cells.map((cell) => [
        `${cell.key}:${String(cell.year)}`,
        cell.population === null ? null : new Decimal(cell.population).toFixed(0),
      ])
    );
    const pair = (node: InsTerritoryNode): PopulationPair => {
      const before = values.get(`${node.code}:${String(fromYear)}`) ?? null;
      const after = values.get(`${node.code}:${String(toYear)}`) ?? null;
      // Text clients also need the rate. Keep small changes nonzero and the counts exact.
      const changePct =
        before === null || before === '0' || after === null
          ? null
          : new Decimal(after)
              .minus(before)
              .times(100)
              .div(before)
              .toSignificantDigits(8)
              .toFixed();
      return { code: node.code, name: node.nameRo, before, after, changePct };
    };
    const items = nodes.map(pair);
    const paired = items.filter((row) => row.before !== null && row.after !== null);
    return ok({
      parent: pair(parent),
      items,
      revisionId: read.value.provenance.revisionId,
      datasetCode: read.value.provenance.datasetCode,
      paired: paired.length,
      zeroBase: paired.filter((row) => row.before === '0').length,
    });
  });
};
