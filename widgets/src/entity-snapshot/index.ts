import { flowFigures, flowPeriod, type FlowSummaryView } from './coverage.js';
import { bootstrapWidget, type ToolEnvelope, type WidgetHost } from '../lib/bootstrap.js';
import { entries, heading, notice, paint, record, source, text } from '../lib/card.js';
import { esc, formatNumber, say } from '../lib/format.js';
import { httpLink } from '../lib/links.js';

function render(output: ToolEnvelope, { root }: WidgetHost) {
  const item = record(output.item);
  const org = record(item['organization']);
  const cui = text(item['cui']);
  const name = text(org['name']);
  const county = text(org['countyName']) || text(record(item['territory'])['countyName']);
  const kind = text(org['kind']);
  const label =
    kind === 'public_entity'
      ? say('Instituție publică', 'Public institution')
      : kind === 'company'
        ? say('Companie', 'Company')
        : kind === 'ngo'
          ? say('ONG', 'NGO')
          : kind;
  if (!/^\d{1,10}$/u.test(cui) || (text(org['cui']) && text(org['cui']) !== cui)) {
    paint(
      root,
      notice(say('Identitatea nu poate fi confirmată.', 'The identity cannot be verified.'))
    );
    return;
  }
  const profile = httpLink(output.link);
  const valid = profile && new URL(profile).pathname === '/entities/' + cui;
  const top = heading(
    name || 'CUI ' + cui,
    [label, name ? 'CUI ' + cui : '', county].filter(Boolean).join(' · ')
  );
  const direction = (title: string, flow?: FlowSummaryView) => {
    if (!flow) return '';
    const figures = flowFigures(flow);
    const period = figures.length > 1 ? flowPeriod(flow) : '';
    return `<section class="direction"><h3>${esc([title, period].filter(Boolean).join(' · '))}</h3>
    ${figures
      .map(
        (
          stat
        ) => `<div class="figure"><div><div>${esc(stat.label || say('Valoare raportată', 'Reported value'))}</div>
    <p class="sub">${esc(stat.detail)}</p></div><b>${esc(stat.value)}</b></div>`
      )
      .join('')}</section>`;
  };
  const figures =
    direction(say('Intrări', 'Incoming'), item['flowsIn'] as FlowSummaryView | undefined) +
    direction(say('Ieșiri', 'Outgoing'), item['flowsOut'] as FlowSummaryView | undefined);
  const sources = entries(item['presence']);
  const unavailable = output.meta?.['unavailableSources'];
  const missing = Array.isArray(unavailable) ? unavailable.map(text).filter(Boolean) : [];
  const warning = missing.length
    ? notice(say('Surse indisponibile · ', 'Unavailable sources · ') + missing.join(', '))
    : '';
  const proof = source(
    say('Surse', 'Sources'),
    sources.map((row) => {
      const id = text(row['source']);
      const count = row['count'];
      const detail = missing.includes(id)
        ? say('Indisponibilă', 'Unavailable')
        : row['present'] === true
          ? typeof count === 'number' && count > 0
            ? formatNumber(count)
            : say('Înregistrări găsite', 'Records found')
          : say('Fără date afișate', 'No records shown');
      return [text(row['label']) || id, detail] as const;
    }),
    valid ? [[say('Profilul entității', 'Entity profile'), profile]] : []
  );
  const note = figures
    ? notice(
        say(
          'Contractele și angajamentele nu confirmă plăți.',
          'Contracts and commitments do not confirm payments.'
        )
      )
    : notice(say('Fără date despre fluxuri.', 'No flow data available.'));
  paint(root, top + figures + note + warning + proof);
}
bootstrapWidget('transparenta-entity-snapshot', 'entity_snapshot', (output, host) => {
  const draw = () => render(output, host);
  draw();
  return draw;
});
