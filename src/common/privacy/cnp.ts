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
 * none of the 683 CNPs measured in the legislation texts touches a letter. A decimal written whole
 * (a bare JSON number with a fraction, or a JSON string whose whole value is one, as money is served)
 * is not a CNP; a run inside longer text is masked, decimal or not (root, 30 Nov).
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
const HEX4 = /^[0-9a-fA-F]{4}$/u;

const ZERO = 48;
const NINE = 57;
const QUOTE = 34;
const POINT = 46;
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
/**
 * A decimal number written whole: a bare JSON number with a fraction, or a JSON string whose whole
 * value is one (`"1800101401237.45"`, how this API serves money). It is not a CNP (root, 30 Nov:
 * only these; a run inside longer text masks, decimal or not).
 */
const WHOLE_DECIMAL = /^-?[0-9]+\.[0-9]+$/u;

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
 * Whether a number literal in `text` that is not a plain digit run (a fraction, an exponent) has
 * a valid CNP's value as JavaScript reads it (a JSON number, a GraphQL Float): `1.800101401237e12`,
 * `1800101401236.99999` (rounds to an integer). One linear pass, no regex backtracking.
 */
const literalHoldsCnp = (text: string): boolean => {
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (!isDigit(c) && c !== POINT) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < n && (isDigit(text.charCodeAt(j)) || text.charCodeAt(j) === POINT)) j += 1;
    let end = j;
    const e = text.charCodeAt(j);
    if (e === 101 || e === 69) {
      let k = j + 1;
      const sign = text.charCodeAt(k);
      if (sign === 43 || sign === MINUS) k += 1;
      let m = k;
      while (m < n && isDigit(text.charCodeAt(m))) m += 1;
      if (m > k) end = m;
    }
    if (end > j || text.slice(i, j).includes('.')) {
      const parsed = Number(text.slice(i, end));
      if (Number.isInteger(parsed) && parsed > 0 && parsed < 1e14 && isValidCnp(String(parsed)))
        return true;
    }
    i = end;
  }
  return false;
};

/**
 * A whole decimal that is a money figure, never a CNP: it matches WHOLE_DECIMAL, its value is not
 * an integer that is a CNP once JavaScript reads it ("1800101401237.0", ".00001"), and its fraction
 * holds no CNP run ("1800101401237.1800101401237", "0.1800101401237").
 */
const isMoneyDecimal = (text: string): boolean => {
  if (!WHOLE_DECIMAL.test(text) || literalHoldsCnp(text)) return false;
  const point = text.indexOf('.');
  return validRunsIn(text, point + 1, text.length).length === 0;
};

/**
 * The runs to mask in one maximal hex token `text[from, to)`: none when the token is a hash (16 or
 * more characters with a letter), else its valid CNP runs.
 */
const runsInHexToken = (text: string, from: number, to: number, keepHashes: boolean): number[] => {
  if (keepHashes && to - from >= HEX_TOKEN_MIN) {
    for (let k = from; k < to; k += 1) if (isHexLetter(text.charCodeAt(k))) return [];
  }
  return validRunsIn(text, from, to);
};

/**
 * Masks free text (and the inside of a JSON string), placeholder for run: the length is unchanged,
 * so character offsets into the text stay valid. When `jsonString` is set, an escape is a boundary
 * and is skipped whole (a backslash-u escape with its four hex digits; a malformed one as two
 * characters, so no digit after it is skipped). JSON.stringify never escapes a digit, so a run
 * written through an escape does not come from this API's serializers.
 */
const maskSpan = (
  text: string,
  from: number,
  to: number,
  jsonString: boolean,
  keepHashes: boolean,
  out: string[],
  state: { last: number; count: number }
): number => {
  let i = from;
  while (i < to) {
    const c = text.charCodeAt(i);
    if (jsonString && c === BACKSLASH) {
      i += text.charCodeAt(i + 1) === 117 && HEX4.test(text.slice(i + 2, i + 6)) ? 6 : 2;
      continue;
    }
    if (jsonString && c === QUOTE) return i;
    if (!isHex(c)) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < to && isHex(text.charCodeAt(j))) j += 1;
    for (const start of runsInHexToken(text, i, j, keepHashes)) {
      out.push(text.slice(state.last, start), CNP_PLACEHOLDER);
      state.last = start + CNP_LENGTH;
      state.count += 1;
    }
    i = j;
  }
  return to;
};

const maskText = (text: string, keepHashes: boolean): CnpMaskResult => {
  const out: string[] = [];
  const state = { last: 0, count: 0 };
  maskSpan(text, 0, text.length, false, keepHashes, out, state);
  if (state.count === 0) return { text, count: 0 };
  out.push(text.slice(state.last));
  return { text: out.join(''), count: state.count };
};

/** Masks every valid CNP run in free text, same length (a run inside a hash is left alone). */
export const maskCnpRuns = (text: string): CnpMaskResult => maskText(text, true);

/**
 * Masks every valid CNP run in text written to a log, hashes included: a log is never a hash's
 * consumer, and a path the guard refused may hold a run glued to hex letters.
 */
export const maskCnpForLog = (text: string): string => maskText(text, false).text;

/** The index of the quote closing a JSON string whose content starts at `from` (n if none). */
const closingQuote = (text: string, from: number): number => {
  let i = from;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === BACKSLASH) i += 2;
    else if (c === QUOTE) return i;
    else i += 1;
  }
  return text.length;
};

/**
 * Masks every valid CNP run in serialized JSON. Inside a string a run becomes the placeholder (same
 * length); a bare number holding a run becomes the quoted placeholder, so the body stays valid JSON.
 * Text that is not well-formed JSON is still masked everywhere (only its quoting may differ).
 */
export const maskCnpJson = (text: string): CnpMaskResult => {
  // Both string and number masking require a contiguous run in the serialized text.
  if (!/[0-9]{13}/u.test(text)) return { text, count: 0 };
  const out: string[] = [];
  const state = { last: 0, count: 0 };
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === QUOTE) {
      // A string whose whole value is one decimal number (money) is not read; any other is masked
      // up to its closing quote (or the end of a truncated body).
      const close = closingQuote(text, i + 1);
      if (close < n && isMoneyDecimal(text.slice(i + 1, close))) {
        i = close + 1;
        continue;
      }
      i = maskSpan(text, i + 1, n, true, true, out, state) + 1;
      continue;
    }
    if (isDigit(c) || c === MINUS) {
      let j = i;
      while (j < n && isNumberChar(text.charCodeAt(j))) j += 1;
      // A bare number with a fraction is a decimal, not a CNP.
      if (!isMoneyDecimal(text.slice(i, j)) && validRunsIn(text, i, j).length > 0) {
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
/** A number holding a valid run, as JavaScript writes it; a money decimal is not one. */
export const numberHoldsCnp = (value: number | bigint): boolean => {
  const written = String(value);
  return !isMoneyDecimal(written) && validRunsIn(written, 0, written.length).length > 0;
};

export interface CnpDeepOptions {
  /** Keys whose values are kept as they are (correlation ids: masking one could merge two). */
  readonly keepKeys?: ReadonlySet<string>;
  /**
   * The deepest object (0 = the value itself) whose `keepKeys` are kept; deeper ones, such as a
   * tool's input or output, are masked whole. Required with `keepKeys`.
   */
  readonly keepKeysMaxDepth?: number;
}

/**
 * Masks a JSON-shaped value before it is serialized, as JSON.stringify would see it: strings and
 * object keys as free text (same length), a number holding a valid run becomes the placeholder
 * string, an object with `toJSON` is masked through it (called with its key), and any other object
 * is copied by its own enumerable entries (a class instance included). A caller that needs the
 * exact serialized shape masks `JSON.parse(JSON.stringify(value))` instead.
 */
export const maskCnpDeep = <T>(
  value: T,
  options: CnpDeepOptions = {}
): { readonly value: T; readonly count: number } => {
  let count = 0;
  const keep = options.keepKeys;
  const keepDepth = options.keepKeysMaxDepth ?? -1;
  const text = (node: string): string => {
    const masked = maskCnpRuns(node);
    count += masked.count;
    return masked.text;
  };
  const walk = (node: unknown, key: string, depth: number): unknown => {
    if (typeof node === 'string') return isMoneyDecimal(node) ? node : text(node);
    if (typeof node === 'number' || typeof node === 'bigint') {
      if (!numberHoldsCnp(node)) return node;
      count += 1;
      return CNP_PLACEHOLDER;
    }
    if (typeof node !== 'object' || node === null) return node;
    const toJson = (node as { toJSON?: unknown }).toJSON;
    if (typeof toJson === 'function') {
      const json: unknown = (toJson as (key: string) => unknown).call(node, key);
      if (json !== node) return walk(json, key, depth);
    }
    if (Array.isArray(node))
      return node.map((child, index) => walk(child, String(index), depth + 1));
    const copy: Record<string, unknown> = {};
    for (const [name, child] of Object.entries(node))
      copy[text(name)] =
        depth <= keepDepth && keep?.has(name) === true ? child : walk(child, name, depth + 1);
    return copy;
  };
  const masked = walk(value, '', 0) as T;
  return { value: count === 0 ? value : masked, count };
};

/** A GraphQL or JSON unicode escape (`\\u0031`, `\\u{31}`: GraphQL allows up to 8 hex digits). */
const UNICODE_ESCAPE = /\\u(?:\{([0-9a-fA-F]{1,8})\}|([0-9a-fA-F]{4}))/gu;

const decodeEscapes = (text: string): string =>
  text.replace(UNICODE_ESCAPE, (escape, braced: string | undefined, four: string | undefined) => {
    const code = Number.parseInt(braced ?? four ?? '', 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : escape;
  });

const stringHoldsCnp = (text: string): boolean => {
  // A whole decimal is a decimal unless JavaScript would round it to a CNP (a GraphQL Float).
  if (isMoneyDecimal(text)) return false;
  if (validRunsIn(text, 0, text.length).length > 0) return true;
  const decoded = text.includes('\\') ? decodeEscapes(text) : text;
  if (decoded !== text && validRunsIn(decoded, 0, decoded.length).length > 0) return true;
  return literalHoldsCnp(decoded);
};

/**
 * Whether a caller's input holds a valid CNP anywhere: a string's 13-digit runs (no hash exception:
 * an input is refused, not served), also after decoding unicode escapes and as a number written
 * with an exponent (a GraphQL literal), a number's digits, any key or value of an array or object.
 * Iterative, so a deep body cannot overflow the stack.
 */
export const inputHoldsCnp = (value: unknown): boolean => {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const node = stack.pop();
    if (typeof node === 'string') {
      if (stringHoldsCnp(node)) return true;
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

/** A purchase id as this API serves it: 64 lower-case hex characters, a key compared whole. */
const PURCHASE_ID = /^[0-9a-f]{64}$/u;
/** The one tool whose `purchaseId` argument is a purchase id. */
const PURCHASE_TOOL = 'get_procurement_da_purchase';

/**
 * `inputHoldsCnp` for one object of named inputs that may name a purchase by its id. The id is a
 * hash, so its digits mean nothing: the value of the object's own `purchaseId` is not read when it
 * is exactly an id. The caller answers for where that value goes: only a reader that compares it
 * whole with stored ids may use this. Every other key and value
 * is read as any input, and so is a `purchaseId` of any other form (a list, capitals, another
 * length, an escape) and anything that is not a plain object.
 */
export const purchaseInputHoldsCnp = (input: unknown): boolean => {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    return inputHoldsCnp(input);
  const { purchaseId, ...rest } = input as Record<string, unknown>;
  return inputHoldsCnp(
    typeof purchaseId === 'string' && PURCHASE_ID.test(purchaseId) ? rest : input
  );
};

/** `inputHoldsCnp` for one tool's arguments: the purchase tool's by `purchaseInputHoldsCnp`. */
export const toolInputHoldsCnp = (tool: unknown, args: unknown): boolean =>
  tool === PURCHASE_TOOL ? purchaseInputHoldsCnp(args) : inputHoldsCnp(args);
