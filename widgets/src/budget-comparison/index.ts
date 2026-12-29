import { bootstrapWidget, type ToolEnvelope, type WidgetHost } from '../lib/bootstrap.js';
import { entries, heading, notice, pager, record, source, text } from '../lib/card.js';
import {
  classification,
  classificationFilters,
  classificationTitle,
  reportName,
  transferLabel,
} from '../lib/classification.js';
import { esc, locale, say } from '../lib/format.js';
import { interactive } from '../lib/interactive.js';
import { Amount, amount, digits, exact, magnitude, scaled } from '../lib/precise.js';

type Row = Record<string, unknown>;
const size = 5;
const n = (x: unknown) => (typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : 0);

function cutoff(side: Row): string {
  const first = n(side['earliestEndMonth']),
    last = n(side['latestEndMonth']);
  if (!first || !last || last > 12 || first > last) return '—';
  const month = (m: number) =>
    new Intl.DateTimeFormat(locale(), { month: 'short', timeZone: 'UTC' }).format(
      Date.UTC(2000, m - 1, 1)
    );
  return first === last ? month(last) : month(first) + '–' + month(last);
}

function refusal(reason: unknown): string {
  switch (reason) {
    case 'different_cutoffs':
      return say('Rapoartele se opresc în luni diferite.', 'Reports end in different months.');
    case 'mixed_cutoffs':
      return say('Ultima lună diferă între categorii.', 'Categories have different cut-offs.');
    case 'unknown_cutoff':
      return say('Luna ultimei raportări este necunoscută.', 'The reporting cut-off is unknown.');
    case 'missing_rows':
      return say('Lipsesc date pentru una dintre selecții.', 'One selection has no rows.');
    case 'no_matching_codes':
      return say('Nu există coduri comparabile.', 'No comparable codes.');
    default:
      return say('Nu putem verifica diferențele.', 'Unable to verify the changes.');
  }
}

function render(output: ToolEnvelope, host: WidgetHost) {
  const q = record(output.query),
    m = record(output.meta);
  const left = record(q['from']),
    right = record(q['to']);
  const from = record(m['from']),
    to = record(m['to']);
  const same = left['entityCui'] === right['entityCui'];
  const first = same ? String(n(left['year'])) : 'CUI ' + text(left['entityCui']);
  const last = same ? String(n(right['year'])) : 'CUI ' + text(right['entityCui']);
  const rows = entries(output.items);
  const changes = rows.map((r) => amount(r['changeRon']));
  const net = amount(m['matchedChangeRon']);
  const matched = n(m['comparedGroups']);
  // Validate a net only when every matched code is in view. A limited or directional
  // page must retain the server's net across all pairs, including off-page ones.
  const eligible = n(m['eligibleGroups']);
  const valid =
    Array.isArray(output.items) &&
    output.items.length === rows.length &&
    matched > 0 &&
    eligible <= matched &&
    eligible >= rows.length &&
    (same ? left['year'] !== right['year'] : left['year'] === right['year']) &&
    m['unit'] === 'RON' &&
    m['inflationAdjusted'] === false &&
    m['reason'] === null &&
    net !== null &&
    (matched !== rows.length ||
      changes
        .reduce<InstanceType<typeof Amount>>((sum, c) => sum.plus(c ?? 0), new Amount(0))
        .eq(net)) &&
    n(from['latestEndMonth']) > 0 &&
    n(from['latestEndMonth']) <= 12 &&
    from['latestEndMonth'] === from['earliestEndMonth'] &&
    from['latestEndMonth'] === to['latestEndMonth'] &&
    to['latestEndMonth'] === to['earliestEndMonth'] &&
    rows.every((r, i) => {
      const before = amount(r['fromRon']),
        after = amount(r['toRon']),
        delta = changes[i];
      return before && after && delta && after.minus(before).eq(delta);
    });
  const largest = Amount.max(0, ...changes.map((v) => v?.abs() ?? 0));
  const max = largest.isZero() ? new Amount(1) : largest;
  const only = [
    { side: first, data: record(m['fromOnly']), other: last },
    { side: last, data: record(m['toOnly']), other: first },
  ];
  return interactive(
    host,
    ({ alternate, open, start }) => {
      const through =
        valid && n(from['latestEndMonth']) < 12
          ? ' · ' + say('ultima lună ', 'cut-off ') + cutoff(from)
          : '';
      const scope =
        first +
        ' → ' +
        last +
        ' · ' +
        (same ? 'CUI ' + text(left['entityCui']) : String(n(left['year']))) +
        ' · ' +
        say('lei nominali', 'nominal RON') +
        through;
      const top = heading(
        classificationTitle(q),
        scope,
        valid && rows.length
          ? alternate
            ? say('Diferențe', 'Changes')
            : say('Sume', 'Amounts')
          : undefined,
        alternate ? 'bars' : 'table'
      );
      const basis = say(
        'Diferența este a doua valoare minus prima. O lună finală comună nu dovedește acoperirea tuturor lunilor.',
        'Change is the second value minus the first. A shared cut-off does not prove complete coverage.'
      );
      const proof = source(
        reportName(q['reportType']),
        [
          [say('Comparație', 'Comparison'), scope],

          [
            say('Ultima lună', 'Cut-off'),
            first + ' · ' + cutoff(from) + ' / ' + last + ' · ' + cutoff(to),
          ],
          [say('Bază', 'Basis'), basis],
          [
            say('Ordonatori', 'Main creditors'),
            say('Fără filtru pe ordonator', 'No main creditor filter'),
          ],
          ...classificationFilters(q),
          [say('Coduri comparabile', 'Comparable codes'), String(matched)],
          [say('Variație netă', 'Net change'), valid ? exact(net) : null],
          ...only.flatMap((group) =>
            entries(group.data['examples']).map(
              (r) =>
                [group.side + ' · ' + classification(r), exact(amount(r['amountRon']))] as const
            )
          ),
          [
            say('Surse', 'Sources'),
            say(
              'Linkurile deschid liniile de bază pentru fiecare selecție.',
              'Links open the underlying lines for each selection.'
            ),
          ],
        ],
        [
          [first, m['fromLink']],
          [last, m['toLink']],
        ],
        transferLabel(q)
      );

      if (!valid) {
        return (
          top +
          `<div class="stopped"><h3>${refusal(m['reason'])}</h3>
      <div class="datepair"><span>${esc(first)} · ${cutoff(from)}</span><span>${esc(last)} · ${cutoff(to)}</span></div>
      <p>${say('Diferența nu poate fi stabilită.', 'No reliable difference is available.')}</p></div>` +
          proof
        );
      }
      const whole = magnitude(net);
      const title = `<div class="hero"><b>${esc(scaled(net, whole.scale, true))}</b> <span>${whole.unit}</span></div>
    <p class="sub">${say('Variație netă pentru toate codurile comparabile', 'Net change across all comparable codes')} · ${matched}</p>`;
      const unit = alternate
        ? magnitude(
            Amount.max(
              max,
              ...rows.flatMap((r) => ['fromRon', 'toRon'].map((k) => amount(r[k])?.abs() ?? 0))
            )
          )
        : magnitude(max);
      const a = alternate ? first : '0',
        b = alternate ? last : unit.unit;
      const summary =
        q['order'] === 'increase'
          ? say('Creșteri', 'Increases')
          : q['order'] === 'decrease'
            ? say('Scăderi', 'Decreases')
            : say('Diferențe', 'Changes');
      const header = `<div class="axis"><span>${alternate ? unit.unit : summary}</span><span class="${alternate ? '' : 'baseline'}">${esc(a)}</span><span>${esc(b)}</span></div>`;
      const list = rows
        .slice(start, start + size)
        .map((r, index) => {
          const i = start + index,
            delta = changes[i]!,
            before = amount(r['fromRon'])!,
            after = amount(r['toRon'])!;
          const side = delta.isPositive() && !delta.isZero() ? 'g' : delta.lt(0) ? 'd' : '';
          const width = delta.abs().times(50).div(max).toFixed(3);
          const raw = amount(r['changePct']);
          const pct =
            raw && before.gt(0) && delta.times(100).div(before).toDecimalPlaces(2).eq(raw)
              ? raw
              : null;
          const percent =
            before.gt(0) && pct !== null
              ? digits(pct, undefined, true) + '%'
              : before.lte(0)
                ? say('Procent nedefinit', 'Percentage undefined')
                : say('Procent indisponibil', 'Percentage unavailable');
          const chart = `<span class="stick" aria-hidden="true"><i class="${side}" style="width:${width}%"></i></span>
      <strong class="${side}">${esc(scaled(delta, unit.scale, true))}</strong>`;
          const values = `<span>${esc(scaled(before, unit.scale))}</span><strong>${esc(scaled(after, unit.scale))}</strong>`;
          return `<li class="pair ${open === i ? 'open' : ''}"><button data-sel="${i}" aria-expanded="${open === i}" aria-controls="change-${i}">
      <span>${esc(classification(r, true))}</span>${alternate ? values : chart}</button>
      <div class="reveal" id="change-${i}" ${open === i ? '' : 'hidden'}>
       <div><span>${say('Cod', 'Code')} ${esc(classification(r))}</span><span>${esc(percent)}</span></div>
       <div><b>${exact(before)} → ${exact(after)}</b></div><div>${say('Diferență', 'Change')} ${exact(delta)}</div>
      </div></li>`;
        })
        .join('');
      const more =
        m['more'] === true || rows.length < eligible
          ? notice(
              `${summary} · ${rows.length} ${say('din', 'of')} ${eligible} ${say('în selecția cerută', 'in this selection')}.` +
                (m['tiedAtLimit'] === true
                  ? say(' Mai există valori egale la limită.', ' More values tie at the limit.')
                  : '')
            )
          : '';
      const excluded = only
        .map((group) => {
          const count = n(group.data['count']);
          if (!count) return '';
          const sample = entries(group.data['examples'])[0];
          const value = amount(sample?.['amountRon']);
          const single = count === 1 && sample && value !== null;
          const label = single
            ? say('Cod ', 'Code ') + classification(sample)
            : count + say(' coduri fără pereche', ' unmatched codes');
          return `<div class="unmatched"><span>${esc(label)} · ${esc(group.side)}</span>
    ${single ? `<b>${esc(exact(value))}</b>` : ''}
    <small>${esc(say('Fără valoare pentru ', 'No matching value for ') + group.other)}. ${say('Exclus din variația netă.', 'Excluded from the net change.')}</small></div>`;
        })
        .join('');
      const uncertain = n(m['uncertainLabels']),
        unknown = n(m['withoutCodeFrom']) + n(m['withoutCodeTo']);
      const missing =
        uncertain || unknown
          ? notice(
              say('Excluse din comparație', 'Excluded from comparison') +
                ' · ' +
                uncertain +
                say(' etichete neclare, ', ' uncertain labels, ') +
                unknown +
                say(' rânduri fără cod.', ' rows without codes.')
            )
          : '';
      return (
        top +
        title +
        more +
        (rows.length
          ? `<div class="pairs ${alternate ? 'amounts' : 'deltas'}">${header}<ol>${list}</ol>${pager(start, size, rows.length)}</div>`
          : notice(
              say('Nicio diferență în direcția cerută.', 'No changes in the requested direction.')
            )) +
        excluded +
        missing +
        proof
      );
    },
    rows.length,
    size
  );
}
bootstrapWidget('transparenta-budget-comparison', 'budget_comparison', render);
