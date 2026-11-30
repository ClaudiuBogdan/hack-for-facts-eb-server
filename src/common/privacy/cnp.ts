/**
 * The API's CNP mask (owner decision of 30 Nov 2026, "Mask CNPs at the API"; change set
 * api-cnp-mask). Stored data is unchanged: every response replaces a valid CNP with a placeholder of
 * the same length, and query inputs refuse one.
 *
 * A CNP is a run of exactly 13 digits that touches no other digit and passes the checks below: the
 * first digit (sex and century) 1–9, the month 01–12, the day 01–31 and the checksum (weights
 * 279146358279, mod 11, 10 → 1). No county check: a historical or special county code (Bucharest
 * sectors 7 and 8, the foreign-resident range, a future one) must not leave a real CNP unmasked.
 *
 * Known cost (accepted by the owner): about 0.37% of random 13-digit numbers pass the same checks
 * and are masked wrongly (12% month × 31% day × 10% checksum; pinned in the unit test). To keep
 * that cost off hashes, a run inside a hex token (`[0-9a-fA-F]`) of 16 or more characters that
 * holds a letter is left alone: a sha256, an asset digest. A CNP glued to such a token is missed;
 * none of the 683 CNPs measured in the legislation texts touches a letter.
 *
 * Pure: no I/O, no throws.
 */

/** 13 characters like a CNP, no digits (owner, 30 Nov). */
export const CNP_PLACEHOLDER = '[CNP********]';

/** Bumped whenever the rule changes, so a validator over masked text changes with it. */
export const CNP_MASK_VERSION = '1';

const CNP_LENGTH = 13;
const HEX_TOKEN_MIN = 16;
const WEIGHTS = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9] as const;

const ZERO = 48;
const NINE = 57;
const QUOTE = 34;
const BACKSLASH = 92;
const MINUS = 45;

const isDigit = (c: number): boolean => c >= ZERO && c <= NINE;
const isHexLetter = (c: number): boolean => (c >= 97 && c <= 102) || (c >= 65 && c <= 70);
const isHex = (c: number): boolean => isDigit(c) || isHexLetter(c);
/** A JSON number's characters: digits, sign, point, exponent. */
const isNumberChar = (c: number): boolean =>
  isDigit(c) || c === MINUS || c === 43 || c === 46 || c === 101 || c === 69;

const digitAt = (text: string, index: number): number => text.charCodeAt(index) - ZERO;
const twoDigits = (text: string, index: number): number =>
  digitAt(text, index) * 10 + digitAt(text, index + 1);

/** Whether `run` is a valid CNP: 13 digits, first 1–9, month 01–12, day 01–31, the checksum. */
export const isValidCnp = (run: string): boolean => {
  if (run.length !== CNP_LENGTH) return false;
  for (let i = 0; i < CNP_LENGTH; i += 1) if (!isDigit(run.charCodeAt(i))) return false;
  if (digitAt(run, 0) === 0) return false;
  const month = twoDigits(run, 3);
  const day = twoDigits(run, 5);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  let sum = 0;
  for (let i = 0; i < WEIGHTS.length; i += 1) sum += digitAt(run, i) * (WEIGHTS[i] ?? 0);
  const rest = sum % 11;
  return (rest === 10 ? 1 : rest) === digitAt(run, 12);
};

export interface CnpMaskResult {
  readonly text: string;
  /** How many runs were masked; never a value. */
  readonly count: number;
}

/** The valid CNP runs among the maximal digit runs of `text[from, to)`, as start offsets. */
const validRunsIn = (text: string, from: number, to: number): number[] => {
  const starts: number[] = [];
  let i = from;
  while (i < to) {
    if (!isDigit(text.charCodeAt(i))) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < to && isDigit(text.charCodeAt(j))) j += 1;
    if (j - i === CNP_LENGTH && isValidCnp(text.slice(i, j))) starts.push(i);
    i = j;
  }
  return starts;
};

/**
 * The runs to mask in one maximal hex token `text[from, to)`: none when the token is a hash (16 or
 * more characters with a letter), else its valid CNP runs.
 */
const runsInHexToken = (text: string, from: number, to: number): number[] => {
  if (to - from >= HEX_TOKEN_MIN) {
    for (let k = from; k < to; k += 1) if (isHexLetter(text.charCodeAt(k))) return [];
  }
  return validRunsIn(text, from, to);
};

/**
 * Masks free text (and the inside of a JSON string), placeholder for run: the length is unchanged,
 * so character offsets into the text stay valid. JSON escapes are skipped when `jsonString` is set
 * (a `1` never joins a digit run).
 */
const maskSpan = (
  text: string,
  from: number,
  to: number,
  jsonString: boolean,
  out: string[],
  state: { last: number; count: number }
): number => {
  let i = from;
  while (i < to) {
    const c = text.charCodeAt(i);
    if (jsonString && c === BACKSLASH) {
      i += text.charCodeAt(i + 1) === 117 ? 6 : 2;
      continue;
    }
    if (jsonString && c === QUOTE) return i;
    if (!isHex(c)) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < to && isHex(text.charCodeAt(j))) j += 1;
    for (const start of runsInHexToken(text, i, j)) {
      out.push(text.slice(state.last, start), CNP_PLACEHOLDER);
      state.last = start + CNP_LENGTH;
      state.count += 1;
    }
    i = j;
  }
  return to;
};

/** Masks every valid CNP run in free text, same length. */
export const maskCnpRuns = (text: string): CnpMaskResult => {
  const out: string[] = [];
  const state = { last: 0, count: 0 };
  maskSpan(text, 0, text.length, false, out, state);
  if (state.count === 0) return { text, count: 0 };
  out.push(text.slice(state.last));
  return { text: out.join(''), count: state.count };
};

/**
 * Masks every valid CNP run in serialized JSON. Inside a string a run becomes the placeholder (same
 * length); a bare number holding a run becomes the quoted placeholder, so the body stays valid JSON.
 * Text that is not well-formed JSON is still masked everywhere (only its quoting may differ).
 */
export const maskCnpJson = (text: string): CnpMaskResult => {
  const out: string[] = [];
  const state = { last: 0, count: 0 };
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === QUOTE) {
      // The string's closing quote (or the end of a truncated body).
      i = maskSpan(text, i + 1, n, true, out, state) + 1;
      continue;
    }
    if (isDigit(c) || c === MINUS) {
      let j = i;
      while (j < n && isNumberChar(text.charCodeAt(j))) j += 1;
      if (validRunsIn(text, i, j).length > 0) {
        out.push(text.slice(state.last, i), `"${CNP_PLACEHOLDER}"`);
        state.last = j;
        state.count += 1;
      }
      i = j;
      continue;
    }
    i += 1;
  }
  if (state.count === 0) return { text, count: 0 };
  out.push(text.slice(state.last));
  return { text: out.join(''), count: state.count };
};

/** A number's digits as written in JSON (an integer's sign aside). */
const numberHoldsCnp = (value: number | bigint): boolean =>
  validRunsIn(String(value), 0, String(value).length).length > 0;

const isPlainObject = (value: object): boolean => {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * Masks a JSON-shaped value before it is serialized: strings as free text (same length), and a
 * number holding a valid run becomes the placeholder string. Arrays and plain objects are copied;
 * anything else is returned as it is.
 */
export const maskCnpDeep = <T>(value: T): { readonly value: T; readonly count: number } => {
  let count = 0;
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const masked = maskCnpRuns(node);
      count += masked.count;
      return masked.text;
    }
    if (typeof node === 'number' || typeof node === 'bigint') {
      if (!numberHoldsCnp(node)) return node;
      count += 1;
      return CNP_PLACEHOLDER;
    }
    if (Array.isArray(node)) return node.map(walk);
    if (typeof node === 'object' && node !== null && isPlainObject(node)) {
      const copy: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(node)) copy[key] = walk(child);
      return copy;
    }
    return node;
  };
  const masked = walk(value) as T;
  return { value: count === 0 ? value : masked, count };
};

/**
 * Whether a caller's input holds a valid CNP anywhere: a string's 13-digit runs (no hash exception:
 * an input is refused, not served), a number's digits, any key or value of an array or object.
 * Iterative, so a deep body cannot overflow the stack.
 */
export const inputHoldsCnp = (value: unknown): boolean => {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const node = stack.pop();
    if (typeof node === 'string') {
      if (validRunsIn(node, 0, node.length).length > 0) return true;
    } else if (typeof node === 'number' || typeof node === 'bigint') {
      if (numberHoldsCnp(node)) return true;
    } else if (Array.isArray(node)) {
      for (const child of node) stack.push(child);
    } else if (typeof node === 'object' && node !== null) {
      for (const [key, child] of Object.entries(node)) stack.push(key, child);
    }
  }
  return false;
};
