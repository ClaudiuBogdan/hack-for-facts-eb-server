/**
 * Names that are not shown (`core.text_removals`). Pure: the list in, a text in, the text with `[nume]` out.
 *
 * How names stand in our answers was counted on 38 MB of them (25 Dec 2026, 1,710 names): one space in 98 of 100, else a
 * hyphen, a comma, a line break or the marks of a search. Nothing else is read here: no percent codes, no letters taken
 * apart, no name whose words stand in two JSON strings.
 */
export interface HiddenName {
  readonly requestNo: string;
  readonly name: string;
  /** Null: hidden everywhere. Else only where the words around it agree. */
  readonly context: string | null;
}

export interface NameHits {
  readonly count: number;
  readonly requestNos: readonly string[];
}

/** Stands in no text and is far from every word: it takes the place of a hidden name in a search. */
export const HIDDEN_SEARCH_WORD = 'qxjzwvkqxjzw';
const SEARCHED = new RegExp(HIDDEN_SEARCH_WORD, 'gi');

const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
/** The words of a text, also of one inside a JSON string, without accents, case and marks. */
const words = (text: string): string[] =>
  fold(text.replace(/<\/?em>|\\[nrt]/gu, ' ')).match(/[\p{L}\p{N}]+/gu) ?? [];

/** Every letter that folds to this one, both cases: faster over a large answer than a case-insensitive pattern. */
const forms = new Map<string, string>();
for (let code = 65; code < 0x250; code += 1) {
  const letter = String.fromCharCode(code);
  const base = fold(letter);
  if (/^\p{L}$/u.test(base)) forms.set(base, (forms.get(base) ?? '') + letter);
}
const pattern = (word: string): string =>
  Array.from(word, (letter) => `[${forms.get(letter) ?? letter}]`).join('');

/**
 * Between two words: signs, a run of white space, the marks of a search. A bare quote ends a JSON string, a semicolon
 * a phrase, a full stop before white space a sentence.
 */
const GAP = String.raw`(?:<\/?em>|\\[nrt]|\s+(?!\s)|\.(?!\s|\\)|[^\p{L}\p{N}";.\\\s]){1,20}`;
const HYPHEN = String.raw`[-\u2010\u2011]`;
/**
 * What stands before a name: no letter or digit, no word with a hyphen. The letter of an escaped line break is neither
 * a word nor the beginning of one.
 */
const START = String.raw`(?:^|\\[nrt]|[^\p{L}\p{N}\\\-\u2010\u2011]|(?:^|\P{L})${HYPHEN})`;
const ENDS = String.raw`(?![\p{L}\p{N}]|${HYPHEN}\p{L})`;

/** How far around a name its context is read. */
const AROUND = 400;

/**
 * The words beside the name agree with the context as far as the text goes: a search cuts its passages. At least one
 * word of the context must be there.
 */
const agrees = (
  context: string,
  name: string,
  text: string,
  start: number,
  end: number
): boolean => {
  const at = context.indexOf(name);
  const pairs = [
    [
      words(context.slice(0, at)).reverse(),
      words(text.slice(Math.max(0, start - AROUND), start).replace(/^.*(?<!\\)"/su, '')).reverse(),
    ],
    [
      words(context.slice(at + name.length)),
      words(text.slice(end, end + AROUND).replace(/(?<!\\)".*$/su, '')),
    ],
  ] as const;
  const seen = pairs.map(([wanted, found]) => wanted.slice(0, found.length));
  return (
    seen.some((wanted) => wanted.length > 0) &&
    seen.every((wanted, side) => wanted.every((word, i) => word === pairs[side]?.[1][i]))
  );
};

/**
 * `[nume]` in the length of the text it replaces: positions in a law page stay right. The marks of a search go, but for
 * the one whose other half stands outside.
 */
const placeholder = (found: string): string => {
  const marks = found.match(/<\/?em>/gu) ?? [];
  const opened = marks.filter((mark) => mark === '<em>').length * 2 - marks.length;
  const { length } = found.replace(/<\/?em>/gu, '').replace(/\\[nrt]/gu, ' ');
  return `${opened > 0 ? '<em>' : ''}[nume${'*'.repeat(Math.max(0, length - 6))}]${opened < 0 ? '</em>' : ''}`;
};

// eslint-disable-next-line no-restricted-syntax -- parses what JSON.stringify wrote a moment before
const parseMasked = (text: string): unknown => JSON.parse(text);

/** Every string of a request, keys left alone. */
const mapStrings = (node: unknown, change: (text: string) => string): unknown => {
  if (typeof node === 'string') return change(node);
  if (Array.isArray(node)) return node.map((child) => mapStrings(child, change));
  if (typeof node !== 'object' || node === null) return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, child]) => [key, mapStrings(child, change)])
  );
};

/** One pass over a text for a whole list; what is found says which names it can be. */
const finder = (list: readonly HiddenName[]) => {
  const byWords = new Map<string, HiddenName[]>();
  for (const entry of list) {
    const parts = words(entry.name);
    if (parts.length < 2) continue;
    // As listed, the first word last, the last word first: the surname stands before or after the first names.
    for (const from of new Set([0, 1, parts.length - 1])) {
      const order = [...parts.slice(from), ...parts.slice(0, from)].join(' ');
      byWords.set(order, [...(byWords.get(order) ?? []), entry]);
    }
  }
  // The longer name first, so that a shorter one does not leave its rest.
  const orders = [...byWords.keys()].sort((a, b) => b.length - a.length);
  const spans = orders.map((order) => order.split(' ').map(pattern).join(GAP));
  const span = new RegExp(`(?<=${START})(?:${spans.join('|')})${ENDS}`, 'uy');
  // A plain search for the first words first: the exact test runs only where one of them stands.
  const firstWords = [...new Set(orders.map((order) => order.replace(/ .*$/u, '')))];
  const first = new RegExp(firstWords.map(pattern).join('|'), 'gu');

  return (text: string, replace: (found: string, entry: HiddenName) => string): string => {
    if (orders.length === 0) return text;
    const parts: string[] = [];
    let done = 0;
    first.lastIndex = 0;
    for (let at = first.exec(text)?.index; at !== undefined; at = first.exec(text)?.index) {
      // One letter further, also when no name stands here: in "\nIna" the start of "Nina" would swallow "Ina".
      first.lastIndex = at + 1;
      span.lastIndex = at;
      const found = span.exec(text)?.[0];
      if (found === undefined) continue;
      const end = at + found.length;
      const entry = byWords
        .get(words(found).join(' '))
        ?.find(({ context, name }) => context === null || agrees(context, name, text, at, end));
      if (entry === undefined) continue;
      parts.push(text.slice(done, at), replace(found, entry));
      done = end;
      first.lastIndex = end;
    }
    return parts.length === 0 ? text : parts.join('') + text.slice(done);
  };
};

export function makeHiddenNames(list: readonly HiddenName[]) {
  const hide = finder(list);
  const searched = list.filter(({ context }) => context === null);
  const rewrite = finder(searched);

  /** One text, or one serialized JSON body. The same string when nothing is hidden. */
  const mask = (text: string): { value: string } & NameHits => {
    const requestNos = new Set<string>();
    let count = 0;
    const value = hide(text, (found, { requestNo }) => {
      requestNos.add(requestNo);
      count += 1;
      return placeholder(found);
    }).replace(SEARCHED, '[nume]');
    return { value, count, requestNos: [...requestNos] };
  };

  return {
    hasNames: list.length > 0,
    hasSearchNames: searched.length > 0,
    mask,
    /** A value as it will be serialized: the same rule over the same text. */
    maskDeep: <T>(input: T): { value: T } & NameHits => {
      const text = JSON.stringify(input);
      const { value, ...hits } = mask(text);
      return { value: value === text ? input : (parseMasked(value) as T), ...hits };
    },
    /** A request: a name that is hidden everywhere becomes a word that finds nothing. */
    rewriteSearch: <T>(input: T): T =>
      mapStrings(input, (text) => rewrite(text, () => HIDDEN_SEARCH_WORD)) as T,
  };
}

export type HiddenNames = ReturnType<typeof makeHiddenNames>;
