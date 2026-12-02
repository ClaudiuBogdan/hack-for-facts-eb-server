/** Budget execution over time, with a table for exact amounts and unavailable periods. */
import { Decimal } from 'decimal.js';

import { bootstrapWidget, type ToolEnvelope } from '../lib/bootstrap.js';
import { decimalAmount, formatBudgetAmount } from '../lib/budget.js';
import { esc } from '../lib/format.js';
import { SITE_BASE, httpLink } from '../lib/links.js';

interface SeriesPointView {
  readonly periodLabel: string;
  readonly amount?: string | null;
}

interface TimeseriesQuery {
  readonly cui?: string;
  readonly metric?: string;
  readonly frequency?: string;
  readonly normalization?: string;
}

const METRIC_LABELS: Record<string, string> = {
  INCOME: 'Venituri',
  EXPENSE: 'Cheltuieli',
  BALANCE: 'Sold',
};

/** Keep the time axis proportional and leave gaps where a period has no observations. */
const periodNumber = (label: string, frequency: string): number | null => {
  if (frequency === 'YEAR' && /^\d{4}$/u.test(label)) return Number(label);
  const parts =
    frequency === 'MONTH'
      ? /^(\d{4})-(0[1-9]|1[0-2])$/u.exec(label)
      : frequency === 'QUARTER'
        ? /^(\d{4})-Q([1-4])$/u.exec(label)
        : null;
  return parts === null
    ? null
    : Number(parts[1]) * (frequency === 'MONTH' ? 12 : 4) + Number(parts[2]);
};

const render = (output: ToolEnvelope): void => {
  const root = document.getElementById('root');
  if (root === null) return;
  if (!output.ok) {
    root.innerHTML = `<div class="card"><div class="empty">Seria a eșuat: ${esc(output.error ?? 'eroare necunoscută')}</div></div>`;
    return;
  }

  const points = (output.items ?? []) as readonly SeriesPointView[];
  const query = (output.query ?? {}) as TimeseriesQuery;
  const normalization = query.normalization ?? 'TOTAL';
  const frequency = query.frequency ?? 'YEAR';
  const metric = METRIC_LABELS[query.metric ?? 'EXPENSE'] ?? 'Valori';
  const values = points.map((p) => decimalAmount(p.amount));
  const periods = points.map((p) => periodNumber(p.periodLabel, frequency));
  const first = periods[0];
  const last = periods[periods.length - 1];
  const known = values.filter((v) => v !== null);
  const header = `<div class="header"><h2 class="title">${esc(metric)} — CUI ${esc(query.cui)}</h2></div>`;
  if (points.length === 0) {
    root.innerHTML = `<div class="card">${header}<div class="empty muted">Nicio valoare disponibilă.</div></div>`;
    return;
  }

  // Arithmetic on amounts stays decimal. Pixel positions are rounded only after scaling.
  let chart = '';
  if (known.length > 0 && first != null && last != null && last >= first) {
    const min = Decimal.min(0, ...known);
    const max = Decimal.max(0, ...known);
    const range = max.minus(min);
    const y = (v: Decimal): string =>
      range.isZero() ? '96' : max.minus(v).div(range).mul(144).plus(24).toFixed(1);
    const x = (period: number): string =>
      last === first ? '280' : String(Math.round(16 + ((period - first) / (last - first)) * 480));
    const path: string[] = [];
    const dots: string[] = [];
    let previous: number | null = null;
    for (const [i, value] of values.entries()) {
      const period = periods[i];
      if (value === null || period == null) {
        previous = null;
        continue;
      }
      const px = x(period);
      const py = y(value);
      path.push(`${previous !== null && period === previous + 1 ? 'L' : 'M'}${px},${py}`);
      const point = points[i];
      dots.push(
        `<circle class="dot" data-index="${i}" cx="${px}" cy="${py}" r="3.5"><title>${esc(point?.periodLabel)} · ${esc(formatBudgetAmount(point?.amount, normalization))}</title></circle>`
      );
      previous = period;
    }
    const ticks = range.isZero() ? [min] : [max, min.plus(range.div(2)), min];
    const grid = ticks
      .map(
        (v) => `<line class="grid-line" x1="16" x2="496" y1="${y(v)}" y2="${y(v)}"></line>
      <text class="axis-label" x="505" y="${y(v)}" dominant-baseline="middle">${esc(formatBudgetAmount(v.toString(), normalization, true))}</text>`
      )
      .join('');
    const start = points[0]?.periodLabel;
    const end = points[points.length - 1]?.periodLabel;
    chart = `<div class="chart-wrap"><svg viewBox="0 0 640 202" role="img" aria-label="${esc(metric)} din ${esc(start)} până în ${esc(end)}. Valorile sunt disponibile în tabel.">
      ${grid}<path class="series" d="${path.join(' ')}"></path>${dots.join('')}
      <text class="axis-label" x="${x(first)}" y="196">${esc(start)}</text>
      ${first !== last ? `<text class="axis-label" text-anchor="end" x="${x(last)}" y="196">${esc(end)}</text>` : ''}
      </svg><div class="tooltip" hidden></div></div>`;
  }
  const tableRows = points
    .map(
      (p) =>
        `<tr><th scope="row">${esc(p.periodLabel)}</th><td class="amount">${esc(formatBudgetAmount(p.amount, normalization))}</td></tr>`
    )
    .join('');
  const url =
    httpLink(output.link) ?? `${SITE_BASE}/entities/${encodeURIComponent(query.cui ?? '')}`;
  root.innerHTML = `<div class="card">${header}${chart}
    <details ${chart === '' ? 'open' : ''}><summary>Valori pe perioade</summary><table>
      <thead><tr><th scope="col">Perioada</th><th scope="col" class="amount">Valoare</th></tr></thead>
      <tbody>${tableRows}</tbody></table></details>
    <div class="footer"><span class="muted">transparenta.eu</span><a href="${esc(url)}">Deschide profilul pe site →</a></div></div>`;
  const svg = root.querySelector('svg');
  const tooltip = root.querySelector<HTMLElement>('.tooltip');
  if (svg !== null && tooltip !== null) {
    const dots = Array.from(svg.querySelectorAll('circle'));
    svg.addEventListener('pointermove', (event) => {
      const rect = svg.getBoundingClientRect();
      const viewX = ((event.clientX - rect.left) * 640) / rect.width;
      const nearest = dots.reduce<SVGCircleElement | undefined>(
        (best, dot) =>
          best === undefined ||
          Math.abs(dot.cx.baseVal.value - viewX) < Math.abs(best.cx.baseVal.value - viewX)
            ? dot
            : best,
        undefined
      );
      if (nearest === undefined) return;
      const point = points[Number(nearest.dataset['index'])];
      if (point === undefined) return;
      tooltip.textContent = `${point.periodLabel} · ${formatBudgetAmount(point.amount, normalization)}`;
      tooltip.hidden = false;
    });
    svg.addEventListener('pointerleave', () => {
      tooltip.hidden = true;
    });
  }
};

bootstrapWidget('transparenta-budget-timeseries', render);
