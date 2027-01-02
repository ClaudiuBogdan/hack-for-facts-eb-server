import { grantsAid, onSanctions, passageOf, type PassageAct } from './search-passages.js';
import { holdsPersonMarker, mastheadOf, mastheadTitle, mastheadText } from './seo.js';
import { maskCnpAcrossRuns } from '../mask-runs.js';
import { provenFold, tldfToPlainText } from '../tldf/fold.js';

import type { TldfBlock, TldfEnvelope } from '../tldf/types.js';
import type { LegalOutlineEntry } from '../types.js';

const MAX_ARTICLE_LENGTH = 2000;
// A paragraph may come from a longer article. Bound the surrounding safety
// checks independently of the unchanged limit on text returned to a caller.
const MAX_PARENT_LENGTH = 8000;

/** Reject a reading that depends on a graphic, a table or editorial marks. */
const blockHasApparatus = (block: TldfBlock): boolean =>
  block.struck !== undefined ||
  block.struck_repealed === true ||
  block.annotation_role !== undefined ||
  block.asset !== undefined ||
  block.kind === 'imagine' ||
  block.kind === 'tabel' ||
  block.kind === 'nota' ||
  block.origin === 'facsimil' ||
  block.content.some((run) => run.struck !== undefined);

const hasApparatus = (block: TldfBlock): boolean =>
  blockHasApparatus(block) || block.children?.some(hasApparatus) === true;

const readingMarks: ReadonlySet<string> = new Set([
  'reference',
  'legal_ref',
  'ref',
  'italic',
  'underline',
  'bold',
]);

// The parser may number several paragraphs inside a quotation. A quotation
// spanning two siblings or an unnumbered continuation needs more context.
function hasSeparateParagraphs(article: TldfBlock, text: string): boolean {
  const keys = new Set<string>();
  for (const child of article.children ?? []) {
    const key = child.number?.key;
    if (
      child.kind !== 'alineat' ||
      child.type !== 'ALN' ||
      key === undefined ||
      key === '' ||
      keys.has(key)
    )
      return false;
    keys.add(key);
    const words = text.slice(child.span[0], child.span[1]);
    const prefix = `(${key})`;
    if (!words.startsWith(prefix) || !/^\s+\S/u.test(words.slice(prefix.length))) return false;
    let depth = 0,
      straight = false;
    for (const c of words) {
      if (c === '"') straight = !straight;
      if (c === '„' || c === '“' || c === '«') depth++;
      if (c === '”' || c === '»') depth--;
      if (depth < 0) return false;
    }
    if (depth !== 0 || straight) return false;
  }
  return true;
}

function utf16Offsets(unit: string): boolean {
  return unit === 'utf16_code_unit';
}

type Span = TldfBlock['span'];
const within = ([a, b]: Span, lower: number, upper: number) =>
  Number.isSafeInteger(a) && Number.isSafeInteger(b) && a >= lower && b >= a && b <= upper;

/** An article of positive length overlaps every enclosing block only if
 * the complete tree respects containment. Reject malformed trees first. */
function checkedBlocks(blocks: readonly TldfBlock[], length: number): TldfBlock[] | null {
  const result: TldfBlock[] = [];
  const walk = (children: readonly TldfBlock[], lower: number, upper: number): boolean => {
    for (const node of children) {
      if (!within(node.span, lower, upper)) return false;
      const [a, b] = node.span;
      if (node.content.some((r) => !within(r.span, a, b))) return false;
      result.push(node);
      if (node.children !== undefined && !walk(node.children, a, b)) return false;
    }
    return true;
  };
  return walk(blocks, 0, length) ? result : null;
}

export interface ArticleReading {
  readonly text: string;
  readonly articleContext?: string;
}

/** One complete article or paragraph in a public, validated v2 envelope.
 * The surrounding article is already checked for a paragraph request. */
export function readArticle(
  entry: LegalOutlineEntry,
  body: TldfEnvelope,
  act: PassageAct,
  paragraph?: LegalOutlineEntry
): ArticleReading | null {
  const { charStart: a, charEnd: b } = entry;
  if (
    entry.nodeKind !== 'articol' ||
    entry.orderIndex < 0 ||
    entry.path.startsWith('prov:') ||
    entry.documentId !== body.document_id ||
    body.privacy_class !== 'public' ||
    !utf16Offsets(body.offset_unit) ||
    Object.keys(body.accounting.excluded_by_reason).length > 0 ||
    body.shape !== 'standard_articles' ||
    a === null ||
    b === null ||
    !Number.isSafeInteger(a) ||
    !Number.isSafeInteger(b) ||
    a < 0 ||
    b <= a ||
    b - a > (paragraph === undefined ? MAX_ARTICLE_LENGTH : MAX_PARENT_LENGTH)
  )
    return null;

  const length = body.accounting.emitted_chars + body.accounting.separator_chars;
  const all = checkedBlocks(body.blocks, length);
  if (all === null) return null;
  const head = mastheadOf(body.blocks);
  const title = `${mastheadTitle(head)} ${mastheadText(head)}`.trim();
  if (
    !act.open ||
    act.individual ||
    act.sanctions ||
    act.aid ||
    title === '' ||
    holdsPersonMarker(title) ||
    onSanctions(title) ||
    grantsAid(title)
  )
    return null;
  const matches = all.filter((n) => n.id === entry.path);
  const node = matches[0];
  if (
    node === undefined ||
    matches.length !== 1 ||
    node.kind !== entry.nodeKind ||
    node.span[0] !== a ||
    node.span[1] !== b ||
    hasApparatus(node) ||
    (entry.label !== null && node.label !== undefined && entry.label !== node.label) ||
    // An enclosing note, a facsimile or a table can have a perfectly
    // ordinary-looking article child. Check the enclosing blocks too.
    all.some((n) => n.span[0] < b && n.span[1] > a && blockHasApparatus(n)) ||
    body.marks.some(
      ({ kind, span }) =>
        !within(span, 0, length) ||
        (!readingMarks.has(kind) && span[0] < b && (span[1] > a || span[0] === a))
    )
  )
    return null;

  const original = provenFold(body);
  if (original.isErr() || original.value.length !== length || original.value.length < b)
    return null;
  const text = original.value.slice(a, b);
  // The separator preceding a node may be outside its own half-open span.
  const local = tldfToPlainText({ blocks: [node] });
  if (
    text.trim() === '' ||
    text.trim() === entry.label?.trim() ||
    text.trim() === node.label?.trim() ||
    /[\uD800-\uDFFF]/u.test(text) ||
    (local !== text && local !== '\n' + text && local !== ' ' + text)
  )
    return null;
  const masked = maskCnpAcrossRuns(body as unknown as Record<string, unknown>);
  // The render mask is length preserving. Never publish an unmasked slice
  // when the whole form or the excerpt's edge rules mark it for replacement.
  const safe = tldfToPlainText(masked as unknown as TldfEnvelope).slice(a, b);
  if (safe !== text) return null;
  // Also apply the stricter personal-name and court-sentence checks for
  // out-of-page excerpts, even in a generally open act.
  const eligible = (words: string, start: number) =>
    passageOf(words, 'article', { ...act, open: false }, false, original.value.slice(0, start)) ===
    'shown';
  if (!eligible(safe, a)) return null;
  if (paragraph === undefined) return { text: safe };

  // A leaf paragraph needs two independent bindings: the parser's address
  // under this provision (reader) and the displayed direct child (here).
  const children = node.children ?? [];
  const child = children.find((n) => n.number?.key === paragraph.numberKey);
  const { charStart: start, charEnd: end } = paragraph;
  if (
    entry.numberStatus !== 'parsed' ||
    entry.numberKey === null ||
    node.type !== 'ART' ||
    node.number?.key !== entry.numberKey ||
    node.label === undefined ||
    node.label.trim() === '' ||
    node.content
      .map((run) => run.text)
      .join('')
      .trim() !== node.label.trim() ||
    all.some((n) => n.span[0] < b && n.span[1] > a && n.placement !== undefined) ||
    node.content.some((run) => run.role !== 'ttl' && run.text.trim() !== '') ||
    !hasSeparateParagraphs(node, original.value) ||
    child?.number?.system !== 'arabic' ||
    (child.children?.length ?? 0) > 0 ||
    child.id === '' ||
    child.id !== paragraph.path ||
    child.id.startsWith('prov:') ||
    all.filter((block) => block.id === child.id).length !== 1 ||
    paragraph.documentId !== entry.documentId ||
    paragraph.nodeKind !== 'alineat' ||
    paragraph.numberStatus !== 'parsed' ||
    paragraph.numberKey === null ||
    !/^[1-9][0-9]{0,2}$/u.test(paragraph.numberKey) ||
    start === null ||
    end === null ||
    start !== child.span[0] ||
    children.some(
      (sibling) => sibling !== child && sibling.span[0] < end && sibling.span[1] > start
    ) ||
    end !== child.span[1] ||
    end - start > MAX_ARTICLE_LENGTH ||
    (paragraph.label !== null && child.label !== undefined && child.label !== paragraph.label)
  )
    return null;

  const excerpt = safe.slice(start - a, end - a);
  const rendered = tldfToPlainText({ blocks: [child] });
  if (
    excerpt.trimEnd().endsWith(':') ||
    (rendered !== excerpt && rendered !== '\n' + excerpt && rendered !== ' ' + excerpt) ||
    !eligible(excerpt, start)
  )
    return null;
  // Both readings cleared their own checks. Keep their combined wording
  // within the existing limit, including the repeated target paragraph.
  if (safe.length + excerpt.length > MAX_ARTICLE_LENGTH) return { text: excerpt };
  // A mention elsewhere in the article can merit context. Skip common
  // qualified citations like "art. 9 alin. (2)". This is only a selection
  // heuristic, never a resolution of the reference or its legal effect.
  const qualified = /\bart(?:\.|icolul(?:ui)?)\s*(?:\d+(?:\^\d+)?|[ivxlcdm]+)\s*,?\s*$/iu;
  const mentioned = children.some((other) => {
    if (other === child) return false;
    const words = safe.slice(other.span[0] - a, other.span[1] - a);
    for (const match of words.matchAll(/\balin\.\s*\((\d{1,3})\)/giu)) {
      if (match[1] === paragraph.numberKey && !qualified.test(words.slice(0, match.index)))
        return true;
    }
    return false;
  });
  return { text: excerpt, ...(mentioned && { articleContext: safe }) };
}

export function articleText(...args: Parameters<typeof readArticle>): string | null {
  return readArticle(...args)?.text ?? null;
}
