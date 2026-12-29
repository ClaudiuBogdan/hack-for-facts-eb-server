import { bootstrapWidget, type ToolEnvelope, type WidgetHost } from '../lib/bootstrap.js';
import { entries, heading, notice, pager, record, source, text } from '../lib/card.js';
import {
  classification,
  classificationFilters,
  classificationTitle,
  reportName,
  transferLabel,
} from '../lib/classification.js';
import { esc, say } from '../lib/format.js';
import { interactive } from '../lib/interactive.js';
import { Amount, amount, digits, exact, magnitude, scaled } from '../lib/precise.js';

const size = 5;

function render(output: ToolEnvelope, host: WidgetHost) {
  const q = record(output.query),
    coverage = record(output.coverage),
    meta = record(output.meta);
  const rows = entries(output.items);
  const total = q['groupBy'] === 'total';
  const values = rows.map((r) => amount(r['amount']));
  const sum = values.reduce<InstanceType<typeof Amount> | null>(
    (a, b) => (a && b ? a.plus(b) : null),
    new Amount(0)
  );
  const negative = values.some((v) => v?.lt(0));
  const max = Amount.max(0, ...values.map((v) => v?.abs() ?? 0));
  const shares = values.map((v) => (v && sum?.gt(0) && !negative ? v.times(100).div(sum) : null));
  // Use a split only for a handful of comparable, visible segments.
  const graph = !total && rows.length > 1 && rows.length <= size && shares.every((v) => v?.gte(1));
  return interactive(
    host,
    ({ alternate, open, start }) => {
      const title = classificationTitle(q);
      const scoped = meta['linkScope'];
      const entity = text(q['entityCui']);
      const proof = source(
        reportName(q['reportType']),
        [
          [
            say('Selecție', 'Selection'),
            String(q['year']) +
              ' · ' +
              (entity ? 'CUI ' + entity : say('Fără filtru pe instituție', 'All institutions')),
          ],
          ...classificationFilters(q),
          [say('Prag minim', 'Minimum'), text(q['minAmount'])],
          [say('Suma exactă', 'Exact amount'), sum && rows.length ? exact(sum) : null],
          [
            say('Bază', 'Basis'),
            say(
              'Lei nominali. Raportarea se poate opri înainte de decembrie.',
              'Nominal RON. Reporting may end before December.'
            ),
          ],
          [
            say('Transferuri', 'Transfers'),
            q['excludeTransfers'] === true
              ? say(
                  'Codurile de transfer sunt excluse, inclusiv pentru transferuri externe.',
                  'Transfer codes are excluded, including external transfers.'
                )
              : transferLabel(q),
          ],
          [
            say('Detalii', 'Details'),
            total
              ? say('Suma netă a liniilor selectate.', 'Net of matching lines.')
              : graph
                ? say(
                    'Procente din suma afișată, rotunjite la o zecimală.',
                    'Shares of the displayed subtotal, rounded to one decimal place.'
                  )
                : say(
                    'Subtotalul acoperă doar grupele returnate de această cerere.',
                    'The subtotal covers only groups returned for this request.'
                  ),
          ],
          ...(!entity
            ? [
                [
                  say('Explorator', 'Explorer'),
                  say(
                    'Filtrele de clasificație se pot pierde pe site.',
                    'The site may drop classification filters.'
                  ),
                ] as const,
              ]
            : []),
        ],
        scoped === 'classification_selection' && entity
          ? [[say('Vezi liniile bugetare', 'Open underlying lines'), output.link]]
          : scoped === 'classification_before_minimum' && entity
            ? [[say('Vezi liniile înainte de prag', 'Open lines before the minimum'), output.link]]
            : scoped === 'classification_explorer' && !entity
              ? [[say('Explorator general', 'General explorer'), output.link]]
              : [],
        transferLabel(q)
      );

      if (
        !Array.isArray(output.items) ||
        rows.length !== output.items.length ||
        !Number.isInteger(q['year']) ||
        !['INCOME', 'EXPENSE'].includes(text(q['accountCategory'])) ||
        !['functional', 'economic', 'pair', 'total'].includes(text(q['groupBy'] ?? 'pair')) ||
        (q['normalization'] != null && q['normalization'] !== 'TOTAL') ||
        (q['currency'] != null && q['currency'] !== 'RON') ||
        (q['frequency'] != null && q['frequency'] !== 'YEAR') ||
        q['inflationAdjusted'] === true
      ) {
        return notice(
          say(
            'Consultă răspunsul text pentru această selecție.',
            'See the text result for this selection.'
          )
        );
      }
      if (
        (total && rows.length > 1) ||
        (coverage['buckets'] !== undefined && coverage['buckets'] !== rows.length) ||
        (coverage['valueScope'] !== undefined &&
          coverage['valueScope'] !== (total ? 'matching_lines' : 'returned_buckets')) ||
        (output.value !== undefined &&
          (output.value === null
            ? rows.length > 0 && sum !== null
            : !sum || !rows.length || !amount(output.value)?.eq(sum)))
      ) {
        return notice(
          say(
            'Sumele sau acoperirea nu se potrivesc. Verifică sursa.',
            'Amounts or coverage disagree. Check the source.'
          )
        );
      }
      const top = heading(
        title,
        '',
        graph
          ? alternate
            ? say('Distribuție', 'Breakdown')
            : say('Compară', 'Compare')
          : undefined,
        alternate ? 'strip' : 'bars',
        q['year'] as number
      );
      if (!rows.length)
        return (
          top +
          notice(
            say(
              'Nu sunt date pentru selecție. Suma este necunoscută.',
              'No data for this selection. The amount is unknown.'
            )
          ) +
          proof
        );
      const scope = total
        ? say('Totalul selecției', 'Selection total')
        : negative
          ? say('Sumă netă cu corecții', 'Net amount including adjustments')
          : rows.length === 1
            ? say('Un singur rând afișat', 'One row shown')
            : say(
                'Suma celor ' + rows.length + (rows.length >= 20 ? ' de' : '') + ' grupe returnate',
                'Sum of the ' + rows.length + ' groups returned'
              );
      const { scale, unit } = magnitude(sum ?? max);
      const intro = sum
        ? `<div class="hero"><b>${esc(scaled(sum, scale))}</b> <span>${unit}</span></div>
    <p class="sub">${esc(scope)}${entity ? ' · CUI ' + esc(entity) : ''}</p>`
        : notice(
            say(
              'Suma nu este cunoscută. Lipsesc valori.',
              'Amount unknown. Some values are missing.'
            )
          );
      if (total) return top + `<div class="total">${intro}</div>` + proof;
      const strip =
        graph && !alternate
          ? `<div class="stripbar" aria-hidden="true">${shares.map((v, i) => `<span data-band="${i}" style="background:var(--v${i});flex:${v!.toFixed(7)}"></span>`).join('')}</div>`
          : '';
      const list = rows
        .slice(start, start + size)
        .map((row, idx) => {
          const i = start + idx;
          const v = values[i] ?? null;
          const label = classification(row, true) || say('Fără clasificare', 'Unclassified');
          const code = classification(row);
          const entry = v && graph ? esc(scaled(v, scale)) + ' ' + unit : exact(v);
          const share = shares[i];
          const percent = graph && share ? `<span class="share">${digits(share, 1)}%</span>` : '';
          const count = row['lineCount'];
          const detail = [
            code ? say('Cod ', 'Code ') + code : '',
            Number.isSafeInteger(count)
              ? String(count) +
                say(count === 1 ? ' linie' : ' linii', count === 1 ? ' line' : ' lines')
              : '',
          ]
            .filter(Boolean)
            .join(' · ');
          const meter =
            alternate && graph && v
              ? `<span class="meter" aria-hidden="true"><i style="width:${v.times(100).div(max).toFixed(4)}%"></i></span>`
              : '';
          return `<li class="${i === open ? 'active' : ''}"><button data-sel="${i}" aria-expanded="${i === open}" aria-controls="extra-${i}">
       <span class="label">${graph && !alternate ? `<i aria-hidden="true" style="background:var(--v${i})"></i>` : ''}${esc(label)}</span>
       ${meter}<span class="right">${percent}<b class="${v?.lt(0) ? 'minus' : ''}">${entry}</b></span></button>
       <div class="extra" id="extra-${i}" ${i === open ? '' : 'hidden'}><span>${esc(detail)}</span><b>${v ? exact(v) : say('Valoare lipsă', 'Missing amount')}</b></div></li>`;
        })
        .join('');
      return (
        top +
        intro +
        strip +
        `<ol class="groups ${graph ? 'split' : ''} ${alternate ? 'compare' : ''}">${list}</ol>` +
        pager(start, size, rows.length) +
        proof
      );
    },
    rows.length,
    size
  );
}
bootstrapWidget('transparenta-budget-breakdown', 'aggregate', render);
