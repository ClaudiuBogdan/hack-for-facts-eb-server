import { esc, say } from './format.js';
import { httpLink } from './links.js';

const paths = {
  down: 'm6 9 6 6 6-6',
  up: 'm6 15 6-6 6 6',
  left: 'm15 6-6 6 6 6',
  right: 'm9 6 6 6-6 6',
  arrow: 'M4 12h16M14 6l6 6-6 6',
  back: 'M20 12H4M10 6l-6 6 6 6',
  external: 'M6 18 18 6M6.5 6H18v11.5',
  map: 'M2.5 5.5 9 3l6 2.5L21.5 3v15.5L15 21l-6-2.5L2.5 21zM9 3v15.5m6-13V21',
  table:
    'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM3 9h18M3 14.5h18M14 9v11',
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5',
  file: 'M13.5 3H6a1.5 1.5 0 0 0-1.5 1.5v15A1.5 1.5 0 0 0 6 21h12a1.5 1.5 0 0 0 1.5-1.5V9L13.5 3Zm0 0v5a1 1 0 0 0 1 1h5M8.5 12.5h7m-7 4h4.5',
  bars: 'M4 5h16M4 12h12M4 19h7',
  strip: 'M4 5h16v14H4zM11 5v14M16 5v14',
};

export function icon(name: keyof typeof paths, size = 16): string {
  return `<svg aria-hidden="true" class="i ${name}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
export const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
export const entries = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) && v.every(isRecord) ? v : [];
export const record = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});

type Fact = readonly [label: string, value: string | null | undefined];
type Action = readonly [label: string, url: unknown];

export function heading(
  title: string,
  scope: string,
  label?: string,
  glyph: keyof typeof paths = 'table',
  year?: number
): string {
  return `<header class="hrow"><div><h2>${esc(title)}${year !== undefined ? `<span class="year"> · ${esc(year)}</span>` : ''}</h2>${scope ? `<p class="sub">${esc(scope)}</p>` : ''}</div>${label ? `<button class="minor" data-mode>${icon(glyph)}${esc(label)}</button>` : ''}</header>`;
}

/** All entries are plain text. A missing or refused source link does not acquire a generic fallback. */
export function source(
  title: string,
  details: readonly Fact[],
  actions: readonly Action[] = [],
  note = ''
): string {
  const facts = details
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
    .join('');
  const links = actions
    .map(([label, raw]) => {
      const url = httpLink(raw);
      return url === undefined
        ? ''
        : `<a href="${esc(url)}" rel="noopener noreferrer">${esc(label)} ${icon('external', 14)}</a>`;
    })
    .join('');
  return `<details class="proof"><summary>${icon('file')}<span><b>${esc(title)}</b>${note ? ' · ' + esc(note) : ''}</span>${icon('down', 15)}</summary>
 <div class="facts">${facts ? '<dl>' + facts + '</dl>' : ''}${links ? '<div class="links">' + links + '</div>' : ''}</div></details>`;
}

export function pager(start: number, size: number, count: number): string {
  if (count <= size) return '';
  return `<nav class="pagination" aria-label="${say('Pagini locale', 'Local pages')}"><span aria-live="polite">${start + 1}–${Math.min(count, start + size)} ${say('din', 'of')} ${count}</span>
 <button aria-label="${say('Pagina anterioară', 'Previous page')}" data-page="-1" ${start === 0 ? 'disabled' : ''}>${icon('left')}</button>
 <button aria-label="${say('Pagina următoare', 'Next page')}" data-page="1" ${start + size >= count ? 'disabled' : ''}>${icon('right')}</button></nav>`;
}

export function paint(root: HTMLElement, body: string, focus?: string): void {
  const open = root.querySelector('details.proof[open]') !== null;
  root.innerHTML = `<section class="card">${body}</section>`;
  const proof = root.querySelector('details.proof');
  if (open && proof instanceof HTMLDetailsElement) proof.open = true;
  if (focus) root.querySelector<HTMLElement>(focus)?.focus({ preventScroll: true });
}

export function notice(message: string): string {
  return `<p class="notice" role="status">${esc(message)}</p>`;
}
