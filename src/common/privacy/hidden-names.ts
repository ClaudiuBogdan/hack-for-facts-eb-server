/** The list of hidden names is compiled once per read. Only offsets into the original
 * text are used for edits, including in an already serialized body. */
export interface HiddenName {
  readonly name: string;
  readonly context: string | null;
  readonly requestNo: string;
}

export interface NameHits {
  readonly count: number;
  readonly requestNos: readonly string[];
}

interface Rule {
  readonly requestNo: string;
  readonly before: string[];
  readonly after: string[];
  readonly contextual: boolean;
  readonly span: RegExp;
}

// One long, letters-only term, far from ordinary spellings even with fuzzy matching.
export const HIDDEN_SEARCH_WORD = 'qxjzwvkqxjzw';

const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

// Build character classes once, so the common path can scan the original text
// without lowercasing or decomposing a whole response.
const variants = new Map<string, string>();
for (let code = 128; code <= 0xffff; code++) {
  const letter = String.fromCharCode(code);
  if (!/\p{L}/u.test(letter) || letter.normalize('NFD') === letter) continue;
  const base = fold(letter);
  if (base.length === 1) variants.set(base, (variants.get(base) ?? '') + letter);
}
const wordPattern = (word: string): string =>
  Array.from(word, (letter) => {
    const accented = variants.get(letter);
    return accented === undefined ? letter : '[' + letter + accented + ']';
  }).join('');

const WORD = /[\p{L}\p{N}]+/gu;
const words = (text: string): string[] => fold(text).match(WORD) ?? [];
// Up to eight signs, a run of white space counting as one (a line break and its indentation). A
// semicolon also ends the phrase in the matching cases.
const GAP = String.raw`(?:<\/?em>|\s+(?!\s)|(?!<\/?em>|\.\s)[^\p{L}\p{N}";\s]){1,8}`;
/** A hyphen joins a word to the next one; a dash does not. */
const HYPHEN = String.raw`[-\u2010\u2011]`;
const JOINED_BEFORE = new RegExp(String.raw`\p{L}${HYPHEN}$`, 'u');
const JOINED_AFTER = new RegExp(String.raw`^${HYPHEN}\p{L}`, 'u');
const SEARCH_GAP = new RegExp('^' + GAP + '$', 'iu');
const PREVIOUS = /(?<=([\p{L}\p{N}]+)(?:<\/?em>|[^\p{L}\p{N}"<>])*)/diuy;
const NEXT = /(?:<\/?em>|[^\p{L}\p{N}"<>])*([\p{L}\p{N}]+)/diuy;

const agrees = (rule: Rule, text: string, start: number, end: number): boolean => {
  if (!rule.contextual) return true;
  let seen = false;
  for (const [pattern, at, expected] of [
    [PREVIOUS, start, rule.before],
    [NEXT, end, rule.after],
  ] as const) {
    pattern.lastIndex = at;
    for (const word of expected) {
      const match = pattern.exec(text);
      if (match === null) break;
      if (fold(match[1] ?? '') !== word) return false;
      seen = true;
      if (pattern === PREVIOUS) pattern.lastIndex = match.indices?.[1]?.[0] ?? 0;
    }
  }
  return seen;
};

// A bare quote bounds a JSON value. An escaped quote inside it is punctuation.
// Keep encoded URL lengths and count JSON escapes as their decoded characters.
const SPECIAL =
  /\\+(?:u[\da-f]{4}|["nrtbf/])?|%[c-f][\da-f](?:%[89ab][\da-f]){1,3}|%[\da-f]{2}|\p{M}/giu;
const ESCAPE = /\\(?:u[\da-f]{4}|["\\/nrtbf])/giu;
const decode = (part: string, index: number, raw: string): string => {
  // Never throws: a sequence that is no letter becomes a sign.
  if (part.startsWith('%')) return fold(Buffer.from(part.replaceAll('%', ''), 'hex').toString());
  if (!part.startsWith('\\')) return '';
  const value = part.replace(/^\\+/u, '');
  // The quote after an even run closes the outer string. Adjacent quoted
  // fields of embedded JSON must also stay separate.
  if (
    value === '"' &&
    (part.length % 2 === 1 ||
      /^\s*[:,]\s*\\+"/u.test(raw.slice(index + part.length, index + part.length + 32)))
  )
    return '"';
  return value.startsWith('u')
    ? fold(String.fromCharCode(Number.parseInt(value.slice(1), 16)))
    : ' ';
};

const viewOf = (raw: string) => {
  const offsets: number[] = [];
  let removed = 0;
  const text = raw.replace(SPECIAL, (part: string, index: number) => {
    const value = decode(part, index, raw);
    const at = index - removed + value.length;
    removed += part.length - value.length;
    offsets.push(at, removed);
    return value;
  });
  let cursor = 0;
  const original = (at: number): number => {
    while (cursor > 0 && (offsets[cursor - 2] ?? 0) > at) cursor -= 2;
    while (cursor < offsets.length && (offsets[cursor] ?? Infinity) <= at) cursor += 2;
    return at + (offsets[cursor - 1] ?? 0);
  };
  return { text, original };
};

const placeholder = (raw: string): string => {
  const length = Array.from(raw.replace(ESCAPE, ' ')).length;
  return '[nume' + '*'.repeat(Math.max(0, length - 6)) + ']';
};

// Requests may contain prefixes. Compare entire typed words so that a longer,
// different word cannot match just because it starts with the same letters.
function searchSpans(text: string, orders: readonly string[][]) {
  const tokens: { word: string; start: number; end: number; adjacent: boolean }[] = [];
  for (const match of text.matchAll(/<\/?em>|[\p{L}\p{N}]+/giu)) {
    if (match[0].startsWith('<')) continue;
    const start = match.index;
    const end = start + match[0].length;
    const previous = tokens.at(-1);
    tokens.push({
      word: fold(match[0]),
      start,
      end,
      adjacent: previous !== undefined && SEARCH_GAP.test(text.slice(previous.end, start)),
    });
  }
  const spans = [];
  for (const [i, first] of tokens.entries()) {
    if (JOINED_BEFORE.test(text.slice(0, first.start))) continue;
    for (const order of orders) {
      const last = tokens[i + order.length - 1];
      if (last === undefined || JOINED_AFTER.test(text.slice(last.end))) continue;
      const typed = tokens.slice(i, i + order.length);
      const prefixes = typed.every(
        (token, j) => (j === 0 || token.adjacent) && order[j]?.startsWith(token.word) === true
      );
      if (!prefixes) continue;
      const complete = typed.some((token, j) => token.word === order[j]);
      if (complete || typed.every((token) => token.word.length >= 3))
        spans.push({ start: first.start, end: last.end });
    }
  }
  return spans;
}

export function makeHiddenNames(list: readonly HiddenName[]) {
  // Every order contains the longest word. Scan for it first, then check
  // just the words on its two sides, even in a very large JSON string.
  const searchOrders: string[][] = [];
  const byAnchor = new Map<string, Rule[]>();
  for (const { name, context, requestNo } of list) {
    const at = context?.indexOf(name) ?? 0;
    const before = words(context?.slice(0, at) ?? '').reverse();
    const after = words(context?.slice(at + name.length) ?? '');
    const parts = words(name);
    if (parts.length < 2) continue;
    const anchor = parts.reduce((a, b) => (a.length >= b.length ? a : b));
    const rules = byAnchor.get(anchor) ?? [];
    for (const offset of new Set([0, 1, parts.length - 1])) {
      const order = [...parts.slice(offset), ...parts.slice(0, offset)];
      if (context === null) searchOrders.push(order);
      const pivot = order.indexOf(anchor);
      const left = order
        .slice(0, pivot)
        .map((word) => wordPattern(word) + GAP)
        .join('');
      const right = order
        .slice(pivot + 1)
        .map((word) => GAP + wordPattern(word))
        .join('');
      const span = new RegExp(
        String.raw`(?<=(?<![\p{L}\p{N}]|\p{L}${HYPHEN})(${left}))${wordPattern(anchor)}${right}(?![\p{L}\p{N}]|${HYPHEN}\p{L})`,
        'iuy'
      );
      rules.push({ requestNo, before, after, contextual: context !== null, span });
    }
    byAnchor.set(anchor, rules);
  }
  const hasNames = byAnchor.size > 0;
  const hasSearchNames = searchOrders.length > 0;
  const anchors = [...byAnchor.keys()].sort((a, b) => b.length - a.length).map(wordPattern);
  const candidates = new RegExp([HIDDEN_SEARCH_WORD, ...anchors].join('|'), 'giu');

  const transform = (body: string | Buffer, encoding: BufferEncoding, search: boolean) => {
    if (!hasNames) return { value: body, count: 0, requestNos: [] };
    const requestNos = new Set<string>();
    const hits: { start: number; end: number; token: boolean }[] = [];
    const raw = typeof body === 'string' ? body : body.toString(encoding);
    // Most bodies need neither decoding nor an offset map.
    const { text, original } = /[\\%]|[\u0300-\uffff]/.test(raw)
      ? viewOf(raw)
      : { text: raw, original: (at: number) => at };
    if (search) {
      for (const span of searchSpans(text, searchOrders)) {
        hits.push({ start: original(span.start), end: original(span.end), token: false });
      }
    } else {
      for (const match of text.matchAll(candidates)) {
        const key = fold(match[0]);
        if (key === HIDDEN_SEARCH_WORD) {
          hits.push({
            start: original(match.index),
            end: original(match.index + key.length),
            token: true,
          });
        }
        for (const rule of byAnchor.get(key) ?? []) {
          rule.span.lastIndex = match.index;
          const span = rule.span.exec(text);
          if (span === null) continue;
          const start = match.index - (span[1]?.length ?? 0);
          const end = rule.span.lastIndex;
          if (!agrees(rule, text, start, end)) continue;
          requestNos.add(rule.requestNo);
          hits.push({ start: original(start), end: original(end), token: false });
        }
      }
    }
    if (hits.length === 0) return { value: body, count: 0, requestNos: [] };

    // Overlapping names are one edit. Keep all their request numbers.
    const edits: typeof hits = [];
    for (const hit of hits.sort((a, b) => a.start - b.start)) {
      const prev = edits.at(-1);
      if (prev !== undefined && prev.end > hit.start) prev.end = Math.max(prev.end, hit.end);
      else edits.push(hit);
    }
    let last = 0;
    let byte = 0;
    const strings: string[] = [];
    const buffers: Buffer[] = [];
    for (const { start, end, token } of edits) {
      const unchanged = raw.slice(last, start);
      const found = raw.slice(start, end);
      const replacement = search ? HIDDEN_SEARCH_WORD : token ? '[nume]' : placeholder(found);
      if (typeof body === 'string') strings.push(unchanged, replacement);
      else {
        const from = byte + Buffer.byteLength(unchanged, encoding);
        buffers.push(body.subarray(byte, from), Buffer.from(replacement));
        byte = from + Buffer.byteLength(found, encoding);
      }
      last = end;
    }
    const value =
      typeof body === 'string'
        ? [...strings, raw.slice(last)].join('')
        : Buffer.concat([...buffers, body.subarray(byte)]);
    return { value, count: edits.length, requestNos: [...requestNos] };
  };

  const maskBody = (body: string | Buffer, encoding: BufferEncoding = 'utf8') =>
    transform(body, encoding, false);
  const maskText = (text: string) => {
    const masked = maskBody(text);
    return { ...masked, value: masked.value as string };
  };

  const transformDeep = <T>(input: T, search: boolean): { value: T } & NameHits => {
    if (!hasNames) return { value: input, count: 0, requestNos: [] };
    const requestNos = new Set<string>();
    let count = 0;
    const mask = (text: string) => {
      const result = transform(text, 'utf8', search);
      count += result.count;
      for (const number of result.requestNos) requestNos.add(number);
      return result.value as string;
    };
    const walk = (node: unknown): unknown => {
      if (typeof node === 'string') return mask(node);
      if (Array.isArray(node)) return node.map(walk);
      if (typeof node !== 'object' || node === null) return node;
      return Object.fromEntries(
        Object.entries(node).map(([key, child]) => [search ? key : mask(key), walk(child)])
      );
    };
    const result = walk(input);
    return { value: count === 0 ? input : (result as T), count, requestNos: [...requestNos] };
  };
  return {
    maskText,
    maskBody,
    maskDeep: <T>(value: T) => transformDeep(value, false),
    rewriteSearch: <T>(value: T): T => (hasSearchNames ? transformDeep(value, true).value : value),
    hasNames,
    hasSearchNames,
  };
}

export type HiddenNames = ReturnType<typeof makeHiddenNames>;
