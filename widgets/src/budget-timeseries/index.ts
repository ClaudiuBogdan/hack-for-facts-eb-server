import { bootstrapWidget, type ToolEnvelope, type WidgetHost } from '../lib/bootstrap.js';
import { measure, normalizedUnit } from '../lib/budget.js';
import { entries, heading, notice, pager, record, source, text } from '../lib/card.js';
import { reportName } from '../lib/classification.js';
import { esc, say } from '../lib/format.js';
import { interactive } from '../lib/interactive.js';
import { Amount, amount, digits, magnitude, scaled } from '../lib/precise.js';
import type { Decimal } from 'decimal.js';

const size = 8;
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

function render(output: ToolEnvelope, host: WidgetHost) {
  const q = record(output.query),
    points = entries(output.items);
  const norm = text(q['normalization']) || 'TOTAL';
  const frequency = text(q['frequency']) || 'YEAR';
  const perPerson = norm.startsWith('PER_CAPITA');
  const gdp = norm === 'PERCENT_GDP';
  const labels = points.map((p) => text(p['periodLabel']));
  const periods = labels.map((label) => periodNumber(label, frequency));
  const values = points.map((p) => amount(p['amount']));
  const first = periods[0],
    last = periods[periods.length - 1];
  const known = values.filter((value): value is Decimal => value !== null);
  const ordered = periods.every((t, i) => t !== null && (i === 0 || t > periods[i - 1]!));
  const unit = () => normalizedUnit(norm);
  const readout = (i: number) => (values[i] ? digits(values[i]!) + (gdp ? '' : ' ') + unit() : '—');
  const gaps =
    values.length !== known.length ||
    (first != null && last != null && last - first + 1 !== periods.length);
  function graph() {
    if (!ordered || first == null || last == null || known.length < 2) return '';
    const min = Amount.min(0, ...known),
      max = Amount.max(0, ...known);
    const range = max.minus(min);
    const y = (value: Decimal) =>
      range.isZero() ? '86' : max.minus(value).div(range).times(146).plus(13).toFixed(2);
    const x = (t: number) => String(Math.round(12 + ((t - first) / (last - first)) * 536));
    const path: string[] = [],
      dots: string[] = [];
    let previous: number | null = null;
    for (const [i, value] of values.entries()) {
      if (!value) {
        previous = null;
        continue;
      }
      const t = periods[i]!;
      const px = x(t),
        py = y(value);
      path.push((previous !== null && t === previous + 1 ? 'L' : 'M') + px + ',' + py);
      dots.push(
        `<circle data-index="${i}" cx="${px}" cy="${py}" r="${known.length > 70 ? 2.2 : 3.8}"><title>${esc(labels[i])} · ${esc(readout(i))}</title></circle>`
      );
      previous = t;
    }
    const ticks = range.isZero()
      ? [min]
      : min.lt(0) && max.gt(0)
        ? [max, new Amount(0), min]
        : [max, min.plus(range.div(2)), min];
    const grid = ticks
      .map(
        (value) => `<path class="grid ${value.isZero() ? 'base' : ''}" d="M12,${y(value)}h536"/>`
      )
      .join('');
    const alt =
      measure(q['metric']) +
      ' · ' +
      labels[0] +
      ' – ' +
      labels[labels.length - 1] +
      say('. Valorile exacte sunt în tabel.', '. Exact values are in the table.');
    const tick = (v: Decimal) => {
      if (gdp) return digits(v, Math.min(v.decimalPlaces(), 8)) + '%';
      const { scale } = magnitude(v);
      return (
        scaled(v, scale) +
        (scale.gte('1000000000')
          ? say(' mld.', 'bn')
          : scale.gte('1000000')
            ? say(' mil.', 'm')
            : scale.gte('1000')
              ? say(' mii', 'k')
              : '')
      );
    };
    return `<div class="plot">
    <svg viewBox="0 0 560 172" role="img" aria-label="${esc(alt)}">${grid}<path class="series" d="${path.join(' ')}"/>${dots.join('')}</svg>
    <div class="ticks"><span>${esc(tick(max))}</span>${range.isZero() ? '' : '<span>' + esc(tick(min)) + '</span>'}</div>
    <div class="dates"><span>${esc(labels[0])}</span><span>${esc(labels[labels.length - 1])}</span></div>
    <div class="tip" hidden></div></div>`;
  }
  const hide = () => {
    const tip = host.root.querySelector<HTMLElement>('.tip');
    if (tip) tip.hidden = true;
  };
  host.root.addEventListener(
    'pointermove',
    (ev) => {
      const svg = host.root.querySelector<SVGSVGElement>('.plot svg');
      const tip = host.root.querySelector<HTMLElement>('.tip');
      if (!svg || !tip) return;
      const box = svg.getBoundingClientRect();
      const x = ((ev.clientX - box.left) * 560) / box.width;
      if (ev.clientY < box.top || ev.clientY > box.bottom || x < 0 || x > 560) {
        hide();
        return;
      }
      const nearest = Array.from(svg.querySelectorAll('circle')).reduce((a, b) =>
        Math.abs(a.cx.baseVal.value - x) < Math.abs(b.cx.baseVal.value - x) ? a : b
      );
      if (Math.abs(nearest.cx.baseVal.value - x) > 25) {
        hide();
        return;
      }
      const i = Number(nearest.dataset['index']);
      tip.textContent = labels[i] + ' · ' + readout(i);
      tip.hidden = false;
    },
    { signal: host.signal }
  );
  host.root.addEventListener('pointerleave', hide, { signal: host.signal });
  return interactive(
    host,
    ({ alternate, start }) => {
      const chart = graph();
      const cui = text(q['cui']);
      const cadence =
        frequency === 'YEAR'
          ? say('anual', 'annual')
          : frequency === 'QUARTER'
            ? say('trimestrial', 'quarterly')
            : say('lunar', 'monthly');
      const top = heading(
        measure(q['metric']) + ' · ' + unit(),
        'CUI ' + cui + ' · ' + cadence,
        chart ? (alternate ? say('Grafic', 'Chart') : say('Tabel', 'Table')) : undefined,
        alternate ? 'bars' : 'table'
      );
      const proof = source(
        reportName(q['reportType']),
        [
          [say('Ordonator', 'Main creditor'), text(q['mainCreditorCui']) || say('Toți', 'All')],
          [say('De la', 'From'), q['yearFrom'] ? String(q['yearFrom']) : undefined],
          [say('Până la', 'Through'), q['yearTo'] ? String(q['yearTo']) : undefined],
          [
            say('Acoperire', 'Coverage'),
            say(
              'Doar perioadele raportate. Pot lipsi rapoarte, date despre populație sau factori de conversie.',
              'Observed periods only. Reports, population or conversion factors may be missing.'
            ),
          ],
          [
            say('Populație', 'Population'),
            perPerson
              ? say(
                  'Anul populației folosite nu este furnizat.',
                  'The year of the denominator is unavailable.'
                )
              : null,
          ],
        ],
        !gdp && output.meta?.['linkScope'] === 'latest_returned_period' && points.length
          ? [[say('Ultima perioadă afișată', 'Last returned period'), output.link]]
          : [],
        say('cu transferuri', 'transfers included')
      );
      if (!points.length)
        return top + notice(say('Nicio valoare disponibilă.', 'No values available.')) + proof;
      const table = `<table class="data"><thead><tr><th scope="col">${say('Perioada', 'Period')}</th><th scope="col">${say('Valoare', 'Value')}</th></tr></thead>
    <tbody>${labels
      .slice(start, start + size)
      .map(
        (label, i) =>
          `<tr><th scope="row">${esc(label)}</th><td>${esc(readout(start + i))}</td></tr>`
      )
      .join('')}</tbody></table>`;
      const body = chart && !alternate ? chart : table + pager(start, size, points.length);
      const note = gaps
        ? notice(
            say(
              'Există date lipsă. Valorile lipsă nu sunt zero.',
              'Gaps indicate missing data. Missing amounts are unknown.'
            )
          )
        : '';
      return top + body + note + proof;
    },
    points.length,
    size
  );
}
bootstrapWidget('transparenta-budget-timeseries', 'timeseries', render);
