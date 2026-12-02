/**
 * Budget-breakdown widget — renders `aggregate_budget_by_classification` as a
 * horizontal bar list (functional × economic buckets, share of shown total).
 */

import { Decimal } from 'decimal.js';

import { bootstrapWidget, type ToolEnvelope } from '../lib/bootstrap.js';
import { decimalAmount, magnitudeScale, magnitudeWidth } from '../lib/budget.js';
import { SITE_BASE, httpLink } from '../lib/links.js';
import { esc, formatCurrency } from '../lib/format.js';

interface BucketView {
  readonly functionalCode?: string;
  readonly functionalName?: string | null;
  readonly economicCode?: string | null;
  readonly economicName?: string | null;
  readonly amount?: string;
  readonly lineCount?: number;
}

interface AggregateQuery {
  readonly year?: number;
  readonly accountCategory?: string;
  readonly entityCui?: string | null;
}

const bucketLabel = (b: BucketView): { name: string; code: string } => {
  const fn = b.functionalName ?? b.functionalCode ?? '—';
  const ec = b.economicName ?? b.economicCode;
  return {
    name: ec !== null && ec !== undefined && ec !== '' ? `${fn} · ${ec}` : fn,
    code: `${b.functionalCode ?? ''}${b.economicCode !== null && b.economicCode !== undefined ? ` / ${b.economicCode}` : ''}`,
  };
};

const render = (output: ToolEnvelope): void => {
  const root = document.getElementById('root');
  if (root === null) return;

  if (!output.ok) {
    root.innerHTML = `<div class="card"><div class="empty">Agregarea a eșuat: ${esc(output.error ?? 'eroare necunoscută')}</div></div>`;
    return;
  }

  const buckets = (output.items ?? []) as readonly BucketView[];
  const query = (output.query ?? {}) as AggregateQuery;
  const category = query.accountCategory === 'INCOME' ? 'venituri' : 'cheltuieli';

  const amounts = buckets.map((bucket) => decimalAmount(bucket.amount));
  const max = magnitudeScale(amounts);
  const total = amounts.reduce<Decimal | null>(
    (sum, value) => (sum !== null && value !== null ? sum.plus(value.abs()) : null),
    new Decimal(0)
  );
  const url = httpLink(output.link) ?? `${SITE_BASE}/budget-explorer?view=treemap`;

  const header = `
    <div class="header">
      <h2 class="title">Structura pe clasificații — ${esc(category)}</h2>
      <span class="context muted">${esc(String(query.year ?? ''))}${query.entityCui !== null && query.entityCui !== undefined ? ` · CUI ${esc(query.entityCui)}` : ''}</span>
    </div>`;

  const body =
    buckets.length === 0
      ? '<div class="empty muted">Nicio valoare disponibilă.</div>'
      : `<ul class="buckets">
        ${buckets
          .map((b, i) => {
            const value = amounts[i] ?? null;
            const share =
              value !== null && total !== null && total.gt(0)
                ? value.abs().div(total).mul(100).toFixed(1).replace('.', ',')
                : null;
            const { name, code } = bucketLabel(b);
            return `<li class="bucket" title="${esc(code)}">
              <div class="bucket-top">
                <span class="bucket-name">${esc(name)} <span class="bucket-code">${esc(code)}</span></span>
                <span class="bucket-amount">${esc(formatCurrency(b.amount, { compact: true }))} ${share === null ? '' : `<span class="bucket-share">${esc(share)}%</span>`}</span>
              </div>
              <div class="bar-track"><div class="bar" style="width:${magnitudeWidth(value, max)}%"></div></div>
            </li>`;
          })
          .join('')}
      </ul>`;

  const footer = `
    <div class="footer">
      <span class="muted">transparenta.eu · % din suma valorilor absolute afișate</span>
      <a href="${esc(url)}">Explorează bugetul pe site →</a>
    </div>`;

  root.innerHTML = `<div class="card">${header}${body}${footer}</div>`;
};

bootstrapWidget('transparenta-budget-breakdown', render);
