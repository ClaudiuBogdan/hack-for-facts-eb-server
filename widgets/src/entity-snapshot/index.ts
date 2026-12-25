/**
 * Entity-snapshot widget — renders the kernel `get_entity_snapshot` as an
 * entity card: identity, money-flow stat tiles, per-source presence badges.
 */

import { flowFigures, flowPeriod, type FlowSummaryView, type SnapshotStat } from './coverage.js';
import { bootstrapWidget, type ToolEnvelope } from '../lib/bootstrap.js';
import { SITE_BASE, httpLink } from '../lib/links.js';
import { esc, formatNumber } from '../lib/format.js';

interface SnapshotView {
  readonly cui?: string;
  readonly organization?: { name?: string; kind?: string; countyName?: string | null } | null;
  readonly territory?: { countyName?: string | null; uatName?: string | null } | null;
  readonly flowsIn?: FlowSummaryView;
  readonly flowsOut?: FlowSummaryView;
  readonly presence?: readonly {
    source: string;
    present: boolean;
    label?: string;
    count?: number;
  }[];
}

const render = (output: ToolEnvelope): void => {
  const root = document.getElementById('root');
  if (root === null) return;

  if (!output.ok) {
    root.innerHTML = `<div class="card"><div class="empty">Profilul a eșuat: ${esc(output.error ?? 'eroare necunoscută')}</div></div>`;
    return;
  }

  const item = (output.item ?? {}) as SnapshotView;
  const org = item.organization;
  const kindLabels: Readonly<Record<string, string>> = {
    public_entity: 'Instituție publică',
    company: 'Companie',
    ngo: 'ONG',
  };
  const county = org?.countyName ?? item.territory?.countyName;

  const header = `
    <div class="header">
      <h2 class="name">${esc(org?.name ?? `CUI ${item.cui ?? ''}`)}</h2>
      <div class="meta">
        <span>CUI ${esc(item.cui)}</span>
        ${org?.kind !== undefined ? `<span>${esc(kindLabels[org.kind] ?? org.kind)}</span>` : ''}
        ${county !== null && county !== undefined ? `<span>📍 ${esc(county)}</span>` : ''}
      </div>
    </div>`;

  const figure = ({ label, value, detail }: SnapshotStat): string => `
      <div class="value">${esc(value)}</div>
      ${label !== '' ? `<div class="kind">${esc(label)}</div>` : ''}
      ${detail !== '' ? `<div class="sub">${esc(detail)}</div>` : ''}`;

  // Neutral words: a commitment is no money received, and a contract's value no payment.
  const direction = (label: string, flow: FlowSummaryView | undefined): string => {
    const figures = flowFigures(flow);
    // One figure has its years in its own detail.
    const period = figures.length > 1 ? flowPeriod(flow) : '';
    return `
    <div class="stat">
      <div class="label">${esc([label, period].filter((part) => part !== '').join(' · '))}</div>${figures.map(figure).join('')}
    </div>`;
  };

  const stats = `<div class="stats">
    ${direction('Intrări', item.flowsIn)}
    ${direction('Ieșiri', item.flowsOut)}
  </div>`;

  const presence = (item.presence ?? [])
    .map(
      (p) =>
        `<span class="badge ${p.present ? 'on' : 'off'}">${esc(p.label ?? p.source)}${p.present ? '' : ' · fără date'}${p.count !== undefined && p.count > 0 ? ` · ${esc(formatNumber(p.count, { compact: true }))}` : ''}</span>`
    )
    .join('');

  const unavailable = output.meta?.['unavailableSources'];
  const sources = Array.isArray(unavailable)
    ? unavailable.filter((name): name is string => typeof name === 'string')
    : [];
  const unavailableNotice =
    sources.length > 0
      ? `<p class="widget-status">Surse indisponibile: ${esc(sources.join(', '))}.</p>`
      : '';
  const profileUrl =
    httpLink(output.link) ?? `${SITE_BASE}/entities/${encodeURIComponent(item.cui ?? '')}`;
  const footer = `
    <div class="footer">
      <span class="muted">transparenta.eu</span>
      <a href="${esc(profileUrl)}">Deschide profilul pe site →</a>
    </div>`;

  root.innerHTML = `<div class="card">${header}${stats}${presence !== '' ? `<div class="presence">${presence}</div>` : ''}${unavailableNotice}${footer}</div>`;
};

bootstrapWidget('transparenta-entity-snapshot', render);
