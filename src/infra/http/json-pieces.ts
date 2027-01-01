/**
 * A JSON answer written in pieces, for a list of tens of thousands of rows: made as one text it
 * keeps the thread, and every other answer waits. The bytes are those of `JSON.stringify`.
 *
 * Every cut lies between two values, never inside a string or a number, so whoever reads the
 * pieces for a word or a run of digits (the privacy hook, `app/cnp-mask`) finds in them all it
 * would find in the whole.
 */

import { Readable } from 'node:stream';

/** Rows in one piece. */
const PIECE_ROWS = 500;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;

/** The text of a value: a long list in pieces, wherever it stands under plain objects. */
function* textOf(value: unknown): Generator<string, void, undefined> {
  if (Array.isArray(value) && value.length > PIECE_ROWS) {
    for (let start = 0; start < value.length; start += PIECE_ROWS) {
      const rows = JSON.stringify(value.slice(start, start + PIECE_ROWS)).slice(1, -1);
      yield `${start === 0 ? '[' : ','}${rows}`;
    }
    yield ']';
    return;
  }
  if (!isPlainObject(value) || typeof value['toJSON'] === 'function') {
    yield JSON.stringify(value);
    return;
  }
  let before = '{';
  for (const [key, field] of Object.entries(value)) {
    // As JSON.stringify: a field without a JSON value is left out.
    if (field === undefined || typeof field === 'function' || typeof field === 'symbol') continue;
    yield `${before}${JSON.stringify(key)}:`;
    yield* textOf(field);
    before = ',';
  }
  yield before === '{' ? '{}' : '}';
}

export class JsonPieces extends Readable {
  private readonly pieces: Generator<string, void, undefined>;

  constructor(value: Readonly<Record<string, unknown>>) {
    // One piece made ahead, not the whole answer.
    super({ objectMode: true, highWaterMark: 1 });
    this.pieces = textOf(value);
  }

  override _read(): void {
    try {
      const next = this.pieces.next();
      this.push(next.done === true ? null : next.value);
    } catch (error) {
      this.destroy(error instanceof Error ? error : new Error('the answer could not be written'));
    }
  }
}
