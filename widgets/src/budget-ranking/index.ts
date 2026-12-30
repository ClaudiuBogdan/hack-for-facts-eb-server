import { annualDates } from '../lib/annual.js';
import { bootstrapWidget, type ToolEnvelope, type WidgetHost } from '../lib/bootstrap.js';
import { magnitudeScale, magnitudeWidth, measure, normalizedUnit } from '../lib/budget.js';
import { entries, heading, notice, pager, record, source, text } from '../lib/card.js';
import { reportName } from '../lib/classification.js';
import { esc, formatNumber, say } from '../lib/format.js';
import { interactive } from '../lib/interactive.js';
import { httpLink, siteOrigin } from '../lib/links.js';
import { amount, digits } from '../lib/precise.js';

const size = 5;
function render(output: ToolEnvelope, host: WidgetHost) {
  const q = record(output.query),
    rows = entries(output.items);
  const norm = text(q['normalization']) || 'TOTAL';
  const field = norm.startsWith('PER_CAPITA') ? 'perCapita' : 'amount';
  const unit = normalizedUnit(norm);
  const values = rows.map((row) => amount(row[field]));
  const max = magnitudeScale(values);
  const paired = values.some((v) => v?.lt(0));
  // Earlier saved results may contain a general URL for a selection the site cannot express.
  const supported =
    q['metric'] !== 'BALANCE' &&
    !['countyCodes', 'regions', 'entityCuis'].some(
      (key) => Array.isArray(q[key]) && !q[key].length
    );
  const link = supported ? httpLink(output.link) : undefined;
  const site = siteOrigin(output.link);
  return interactive(
    host,
    ({ start, open }) => {
      const dates = annualDates(q['frequency'], rows);
      const period = [
        q['year'],
        q['frequency'] === 'MONTH'
          ? say('luna ', 'month ') + q['month']
          : q['frequency'] === 'QUARTER'
            ? say('trim. ', 'Q') + q['quarter']
            : '',
      ]
        .filter(Boolean)
        .join(' · ');
      const order =
        q['ascending'] === true ? say('crescător', 'ascending') : say('descrescător', 'descending');
      const title = heading(measure(q['metric']) + ' · ' + unit, [period, order].join(' · '));
      if (
        (output.meta?.['rankField'] !== undefined && output.meta['rankField'] !== field) ||
        !['TOTAL', 'TOTAL_EURO', 'PER_CAPITA', 'PER_CAPITA_EURO', 'PERCENT_GDP'].includes(norm)
      )
        return notice(say('Consultă răspunsul text.', 'See the text result.'));
      const facts: [string, string][] = [];
      for (const [key, label] of [
        ['countyCodes', say('Județe', 'Counties')],
        ['regions', say('Regiuni', 'Regions')],
        ['entityCuis', say('Instituții', 'Institutions')],
        ['excludeEntityCuis', say('CUI excluse', 'Excluded CUIs')],
        ['mainCreditorCui', say('Ordonator', 'Main creditor')],
        ['isUat', say('UAT', 'Local authority')],
        ['isTerritorialExecutive', say('Executiv teritorial', 'Territorial executive')],
        ['minPopulation', say('Populație minimă', 'Minimum population')],
        ['maxPopulation', say('Populație maximă', 'Maximum population')],
      ] as const) {
        const value = q[key];
        if (value == null) continue;
        const description = Array.isArray(value)
          ? value.join(', ') || say('Listă goală', 'Empty list')
          : typeof value === 'boolean'
            ? value
              ? say('Da', 'Yes')
              : say('Nu', 'No')
            : String(value);
        facts.push([label, description]);
      }
      if (field === 'perCapita')
        facts.push([
          say('Populație', 'Population'),
          say(
            'Anul populației folosite nu este furnizat.',
            'The year of the population denominator is unavailable.'
          ),
        ]);
      facts.push([
        say('Selecție', 'Selection'),
        say(
          'Ordinea din rezultat. Profilul instituției nu reproduce clasamentul.',
          'Result order. Institution profiles do not reproduce the ranking.'
        ),
      ]);
      const proof = source(
        reportName(q['reportType']),
        facts,
        [[say('Explorează clasamentele', 'Explore rankings'), link]],
        say('cu transferuri', 'transfers included')
      );
      if (!rows.length)
        return title + notice(say('Niciun rezultat afișat.', 'No results shown.')) + proof;
      const body = rows
        .slice(start, start + size)
        .map((r, index) => {
          const i = start + index,
            cui = text(r['entityCui']);
          const value = values[i];
          const label = text(r['entityName']) || 'CUI ' + cui;
          const profile = /^\d{1,10}$/u.test(cui) ? site + '/entities/' + cui : undefined;
          const pct = magnitudeWidth(value ?? null, max);
          const population =
            typeof r['population'] === 'number' ? formatNumber(r['population']) : '—';
          const normalized = value ? digits(value) : '—';
          const view = value
            ? digits(value, Math.min(value.decimalPlaces(), norm === 'PERCENT_GDP' ? 8 : 2))
            : normalized;
          const showExact =
            value &&
            !value.isZero() &&
            value.toDecimalPlaces(norm === 'PERCENT_GDP' ? 8 : 2).isZero();
          return `<li class="${open === i ? 'expanded' : ''}"><button data-sel="${i}" aria-expanded="${i === open}" aria-controls="entry-${i}">
      <span class="rank">${i + 1}</span><span class="identity">${esc(label)}<small>${esc([cui ? 'CUI ' + cui : '', text(r['countyName']) || text(r['countyCode']), dates?.labels[i]].filter(Boolean).join(' · '))}</small></span>
      <span class="value">${esc(showExact ? normalized : view)}</span>
      <span class="track ${paired ? 'signed' : ''}" aria-hidden="true"><i class="${value?.lt(0) ? 'minus' : ''}" style="width:calc(${pct}% / ${paired ? 2 : 1})"></i></span>
     </button><div class="more" id="entry-${i}" ${i === open ? '' : 'hidden'}>
       <span>${esc(normalized)} ${unit}</span>
       ${field === 'perCapita' ? `<span>${say('Populație', 'Population')} · ${esc(population)}</span>` : ''}
       ${profile ? `<a href="${esc(profile)}">${say('Profilul instituției', 'Institution profile')} ↗</a>` : ''}</div></li>`;
        })
        .join('');
      return (
        title +
        (dates?.note ?? '') +
        `<ol start="${start + 1}">${body}</ol>` +
        pager(start, size, rows.length) +
        proof
      );
    },
    rows.length,
    size
  );
}
bootstrapWidget('transparenta-budget-ranking', 'ranking', render);
