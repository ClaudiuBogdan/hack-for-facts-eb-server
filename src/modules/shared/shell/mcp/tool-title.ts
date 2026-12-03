/**
 * Shared Kernel — MCP tool display titles.
 *
 * MCP hosts show `title` to people (Claude's directory requires one on every tool). A tool may
 * declare a curated `title`; every other tool gets a default derived from its stable
 * `<verb>_<domain>_<noun>` name, so a new tool is never registered without one and the tool ID
 * itself never changes.
 *
 * Derivation: split the name on `_`, expand the documented abbreviations below, capitalize every
 * other word, and keep short connectives (`by`, `of`, …) lower-case after the first word.
 * Example: `count_mo_publications_by_issuer` → "Count Monitorul Oficial Publications by Issuer".
 */

import type { KernelMcpTool } from './types.js';

/**
 * Name segments that are abbreviations or Romanian domain terms, mapped to what a reader of the
 * title needs instead of the raw segment. A `Map`, so only these owned keys match: a segment such
 * as `constructor` never resolves an inherited object property.
 */
const TOOL_TITLE_WORDS: ReadonlyMap<string, string> = new Map([
  /** Direct acquisitions (achiziții directe), the SEAP/SICAP direct-purchase channel. */
  ['da', 'Direct Acquisition'],
  /** Institutul Național de Statistică — the national statistics institute. */
  ['ins', 'INS'],
  /** Monitorul Oficial — the official gazette. */
  ['mo', 'Monitorul Oficial'],
  /** Non-governmental organization. */
  ['ngo', 'NGO'],
  /** Planul Național de Redresare și Reziliență — the national recovery plan. */
  ['pnrr', 'PNRR'],
  /** Primării — city and commune halls. */
  ['primarii', 'City Hall'],
  /** Unitate administrativ-teritorială — a municipality, town or commune. */
  ['uat', 'UAT'],
  ['uats', 'UATs'],
]);

const LOWER_CASE_WORDS: ReadonlySet<string> = new Set(['a', 'and', 'by', 'for', 'in', 'of', 'or']);

const capitalize = (word: string): string =>
  word.length === 0 ? word : `${word.charAt(0).toUpperCase()}${word.slice(1)}`;

/** The default display title for a tool name, e.g. `get_pnrr_project` → "Get PNRR Project". */
export const defaultToolTitle = (name: string): string =>
  name
    .split('_')
    .filter((word) => word.length > 0)
    .map((word, index) => {
      const lower = word.toLowerCase();
      const known = TOOL_TITLE_WORDS.get(lower);
      if (known !== undefined) return known;
      if (index > 0 && LOWER_CASE_WORDS.has(lower)) return lower;
      return capitalize(lower);
    })
    .join(' ');

/** The tool's curated title when it declares a non-blank one, otherwise the derived default. */
export const toolTitle = (tool: Pick<KernelMcpTool, 'name' | 'title'>): string =>
  tool.title !== undefined && tool.title.trim() !== '' ? tool.title : defaultToolTitle(tool.name);
