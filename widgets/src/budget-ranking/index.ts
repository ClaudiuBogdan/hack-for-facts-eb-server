/**
 * Budget-ranking widget — renders `rank_budget_entities` as a top-N table
 * with an inline magnitude bar (single validated hue).
 */

import { bootstrapWidget, type ToolEnvelope } from '../lib/bootstrap.js';
import {
  decimalAmount,
  formatBudgetAmount,
  magnitudeScale,
  magnitudeWidth,
} from '../lib/budget.js';
import { esc } from '../lib/format.js';
import { SITE_BASE, httpLink, siteOrigin } from '../lib/links.js';

interface RankedEntityView {
  readonly entityCui?: string;
  readonly entityName?: string | null;
  readonly year?: number;
  readonly amount?: string;
  readonly perCapita?: string | null;
  readonly population?: number | null;
  readonly countyCode?: string | null;
}

interface RankingQuery {
  readonly year?: number;
  readonly month?: number;
  readonly quarter?: number;
  readonly metric?: string;
  readonly normalization?: string;
  readonly reportType?: string;
}

const METRIC_LABELS: Record<string, string> = {
  INCOME: 'venituri',
  EXPENSE: 'cheltuieli',
  BALANCE: 'sold',
};

const render = (output: ToolEnvelope): void => {
  const root = document.getElementById('root');
  if (root === null) return;

  if (!output.ok) {
    root.innerHTML = `<div class="card"><div class="empty">Clasamentul a eșuat: ${esc(output.error ?? 'eroare necunoscută')}</div></div>`;
    return;
  }

  const rows = (output.items ?? []) as readonly RankedEntityView[];
  const query = (output.query ?? {}) as RankingQuery;
  const normalization = query.normalization ?? 'TOTAL';
  const metric = METRIC_LABELS[query.metric ?? 'EXPENSE'] ?? (query.metric ?? '').toLowerCase();
  const values = rows.map((row) =>
    normalization.startsWith('PER_CAPITA') ? row.perCapita : row.amount
  );
  const amounts = values.map(decimalAmount);
  const max = magnitudeScale(amounts);
  const rankingUrl = httpLink(output.link) ?? `${SITE_BASE}/public-institutions`;
  const site = siteOrigin(rankingUrl);
  const period = [
    query.year,
    query.month !== undefined
      ? `luna ${query.month}`
      : query.quarter !== undefined
        ? `trimestrul ${query.quarter}`
        : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(' · ');

  const header = `
    <div class="header">
      <h2 class="title">Clasament după ${esc(metric)}</h2>
      <span class="context muted">${esc(period)}</span>
    </div>`;

  const body =
    rows.length === 0
      ? '<div class="empty muted">Niciun rezultat.</div>'
      : `<table>
          <thead><tr><th>Loc</th><th>Entitate</th><th class="amount">Suma</th><th class="bar-cell" aria-hidden="true"></th></tr></thead>
          <tbody>
            ${rows
              .map((r, i) => {
                const label = esc(r.entityName ?? r.entityCui ?? '—');
                const url =
                  r.entityCui === undefined || r.entityCui === ''
                    ? undefined
                    : `${site}/entities/${encodeURIComponent(r.entityCui)}`;
                return `<tr>
                  <td class="rank">${String(i + 1)}</td>
                  <td>
                    <div class="entity">${url === undefined ? label : `<a href="${esc(url)}">${label}</a>`}</div>
                    <div class="sub">CUI ${esc(r.entityCui)}${r.countyCode !== null && r.countyCode !== undefined ? ` · ${esc(r.countyCode)}` : ''}</div>
                  </td>
                  <td class="amount">${esc(formatBudgetAmount(values[i], normalization))}</td>
                  <td class="bar-cell" aria-hidden="true"><div class="bar" style="width:${magnitudeWidth(amounts[i] ?? null, max)}%"></div></td>
                </tr>`;
              })
              .join('')}
          </tbody>
        </table>`;

  const footer = `
    <div class="footer">
      <span class="muted">transparenta.eu</span>
      <a href="${esc(rankingUrl)}">Consultă clasamentele pe site →</a>
    </div>`;

  root.innerHTML = `<div class="card">${header}${body}${footer}</div>`;
};

bootstrapWidget('transparenta-budget-ranking', render);
