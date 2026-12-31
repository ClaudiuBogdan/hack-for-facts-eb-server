import { grantsAid, onSanctions, passageOf, type PassageAct } from './search-passages.js';
import { holdsPersonMarker, mastheadOf, mastheadTitle, mastheadText } from './seo.js';
import { maskCnpAcrossRuns } from '../mask-runs.js';
import { provenFold, tldfToPlainText } from '../tldf/fold.js';

import type { TldfBlock, TldfEnvelope } from '../tldf/types.js';
import type { LegalOutlineEntry } from '../types.js';

const MAX_ARTICLE_LENGTH = 2000;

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

/** One complete article in a public, validated v2 envelope. Internal hashes
 * are used only by the existing fold check and never leave the reader. */
export function articleText(
  entry: LegalOutlineEntry,
  body: TldfEnvelope,
  act: PassageAct
): string | null {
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
    b - a > MAX_ARTICLE_LENGTH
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
  return passageOf(safe, 'article', { ...act, open: false }, false, original.value.slice(0, a)) ===
    'shown'
    ? safe
    : null;
}
