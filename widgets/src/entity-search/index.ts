/**
 * Entity-search widget — renders `search_entities` results as the client's
 * entity palette does: type badge, title, subtitle, CUI, county, inactive chip.
 */

import { renderRow, type SearchHitView } from './row.js';
import { bootstrapWidget, type ToolEnvelope } from '../lib/bootstrap.js';
import { esc, formatNumber } from '../lib/format.js';
import { SITE_BASE, httpLink, siteOrigin } from '../lib/links.js';

const render = (output: ToolEnvelope): void => {
  const root = document.getElementById('root');
  if (root === null) return;

  if (!output.ok) {
    root.innerHTML = `<div class="card"><div class="empty">Căutarea a eșuat: ${esc(output.error ?? 'eroare necunoscută')}</div></div>`;
    return;
  }

  const hits = (output.items ?? []) as readonly SearchHitView[];
  const meta = output.meta ?? {};
  const degraded = meta['degraded'] === true;
  const total = meta['estimatedTotalHits'];
  const query = typeof output.query === 'string' ? output.query : '';
  const searchUrl =
    httpLink(output.link) ?? `${SITE_BASE}/experimental/search?q=${encodeURIComponent(query)}`;
  const companyCoverage = meta['companyContribution'];
  const coverageNotice =
    companyCoverage === 'unavailable'
      ? 'Rezultatele pentru companii sunt momentan indisponibile.'
      : companyCoverage === 'partial'
        ? 'Rezultatele pentru companii pot fi incomplete.'
        : '';
  const continuation = meta['continuation'] as { nextOffset?: number | null } | undefined;
  const count =
    typeof total === 'number'
      ? `${hits.length} din aproximativ ${formatNumber(total)}`
      : `${hits.length} afișate`;

  const header = `
    <div class="header">
      <h2 class="title">Rezultate pentru „${esc(query)}”</h2>
      ${degraded ? '' : `<span class="count muted">${esc(count)}</span>`}
    </div>`;

  const notice = degraded
    ? 'Căutarea este momentan indisponibilă. Reîncercați mai târziu.'
    : coverageNotice;
  const body =
    hits.length > 0
      ? `<ul class="results">${hits.map((h) => renderRow(h, siteOrigin(searchUrl))).join('')}</ul>`
      : degraded
        ? ''
        : '<div class="empty muted">Niciun rezultat afișat pe această pagină.</div>';
  const more =
    typeof continuation?.nextOffset === 'number'
      ? '<p class="notice">Căutarea poate continua pe pagina următoare.</p>'
      : '';

  const footer = `
    <div class="footer">
      <span class="muted">transparenta.eu</span>
      <a href="${esc(searchUrl)}">Deschide căutarea pe site →</a>
    </div>`;

  root.innerHTML = `<div class="card">${header}${notice === '' ? '' : `<div class="notice degraded">${esc(notice)}</div>`}${body}${more}${footer}</div>`;
};

bootstrapWidget('transparenta-entity-search', render);
