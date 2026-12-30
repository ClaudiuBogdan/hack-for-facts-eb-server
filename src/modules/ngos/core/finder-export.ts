import { err, ok, type Result } from 'neverthrow';

import { serviceUnavailable, type ApiError, type FilterInput } from '@/modules/shared/index.js';

import { CATEGORY, editionDay, ngoFinderFile } from './finder-file.js';
import {
  finderQuestion,
  NGO_FINDER_WORDS,
  type NgoFinderQuestion,
  type NgoFinderRepository,
} from './finder.js';

export const MAX_EXPORT_ROWS = 50_000;

/** The record of one exported file (docs/USER-DATA-ANONYMIZATION.md). */
export interface NgoFinderExportRecord {
  readonly userId: string;
  readonly filters: Readonly<Record<string, unknown>>;
  readonly rowCount: number;
  readonly dataEdition: string;
}
export interface NgoFinderExportLog {
  add(record: NgoFinderExportRecord): Promise<Result<void, ApiError>>;
}
export interface TooManyRows {
  readonly type: 'TooManyRows';
  readonly rowCount: number;
}

/** The values a record may hold. Every other value or filter is recorded only as used. */
const RECORDED: Readonly<Record<string, readonly unknown[]>> = {
  category: Object.keys(CATEGORY),
  status: ['Inregistrat', 'In Lichidare', 'Radiat', 'Dizolvata'],
  publicUtility: [true, false],
  incomeTrend: NGO_FINDER_WORDS.NgoFinderTrend,
  activity: NGO_FINDER_WORDS.NgoFinderActivity,
};
const isRecorded = (field: string, value: unknown): boolean =>
  field === 'countyCode'
    ? /^[A-Z]{1,2}$/u.test(String(value))
    : RECORDED[field]?.includes(value) === true;
const recordedFilters = (filter: FilterInput, includeNeighbours: boolean) => ({
  ...Object.fromEntries(
    Object.entries(filter).map(([field, operators]) => {
      const values = Object.values(operators ?? {}).flat();
      return [field, values.every((value) => isRecorded(field, value)) ? operators : true];
    })
  ),
  ...(includeNeighbours && { includeNeighbours }),
});

/** Reads the whole list, records the export, and only then gives the file. */
export const exportNgoFinder = async (
  repo: NgoFinderRepository,
  exports: NgoFinderExportLog,
  request: NgoFinderQuestion & {
    readonly userId: string;
    readonly includeNotes: boolean;
    readonly exportedOn: string;
    /** One label for each group of `ownList`. */
    readonly ownListLabels?: readonly string[];
  }
): Promise<Result<{ readonly name: string; readonly text: string }, ApiError | TooManyRows>> => {
  const { includeNeighbours, ownList, userId, includeNotes, exportedOn } = request;
  const question = finderQuestion({
    filter: request.filter,
    includeNeighbours,
    ...(ownList !== undefined && { ownList }),
  });
  if (question.isErr()) return err(question.error);
  const read = await repo.all(question.value, MAX_EXPORT_ROWS);
  if (read.isErr()) return err(read.error);
  const list = read.value;
  if (list.totalCount > MAX_EXPORT_ROWS)
    return err({ type: 'TooManyRows', rowCount: list.totalCount });
  const recorded = await exports.add({
    userId,
    filters: recordedFilters(question.value.filter, includeNeighbours),
    rowCount: list.rows.length,
    dataEdition: list.snapshot.id,
  });
  if (recorded.isErr()) return err(serviceUnavailable('The export could not be recorded.'));
  return ok({
    name: `ong-registru-${editionDay(list.snapshot)}.csv`,
    text: ngoFinderFile(
      list,
      includeNotes ? { question: request, exportedOn } : null,
      request.ownListLabels
    ),
  });
};
