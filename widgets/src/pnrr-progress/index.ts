import { bootstrapWidget, type ToolEnvelope, type WidgetHost } from '../lib/bootstrap.js';
import { entries, heading, icon, notice, pager, record, source, text } from '../lib/card.js';
import { esc, formatDate, say } from '../lib/format.js';
import { interactive } from '../lib/interactive.js';
import { Amount, amount, digits } from '../lib/precise.js';
import type { Decimal } from 'decimal.js';

const size = 6;
const integer = (v: unknown) =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0;
const percent = (v: Decimal | null) => (v === null ? '—' : digits(v) + '%');
const ratio = (value: unknown): Decimal | null =>
  typeof value === 'number' && Number.isFinite(value) ? new Amount(String(value)).times(100) : null;
const inScale = (v: Decimal | null): v is Decimal => v !== null && v.gte(0) && v.lte(100);

// These fields are separate source readings. No conversion, inference from a ratio or
// sum across capture dates. A reported zero remains visible.
function moneyFields(row: Record<string, unknown>): string[] {
  const fields: string[] = [];
  for (const [key, currency] of [
    ['receivedAmountRon', 'RON'],
    ['receivedEur', 'EUR'],
    ['paidEur', 'EUR'],
  ] as const) {
    const value = amount(row[key]);
    if (value === null) continue;
    const label = key === 'paidEur' ? say('Plătit', 'Paid') : say('Primit', 'Received');
    fields.push(`${label} ${digits(value)} ${currency}`);
  }
  const payments = row['paymentCount'];
  if (typeof payments === 'number' && Number.isSafeInteger(payments) && payments >= 0)
    fields.push(say('Număr de plăți', 'Payment count') + ' ' + String(payments));
  return fields;
}

function warning(reason: unknown): string {
  switch (reason) {
    case 'history_limit':
      return say(
        'Istoric parțial. Ultima observație nu este confirmată.',
        'History limit reached. The last observation is unconfirmed.'
      );
    case 'identity_unconfirmed':
      return say(
        'Observațiile nu au o identitate comună confirmată.',
        'The observations have no confirmed common identity.'
      );
    case 'multiple_observations_on_boundary':
      return say(
        'Observații multiple la aceeași dată. Nu putem măsura evoluția.',
        'Multiple observations on a boundary date. No reliable change.'
      );
    case 'one_date':
      return say(
        'O singură dată observată. Nu putem măsura evoluția.',
        'One capture date. No change can be measured.'
      );
    default:
      return say('Fără comparație între date.', 'No comparison between dates.');
  }
}

function render(output: ToolEnvelope, host: WidgetHost) {
  const q = record(output.query),
    m = record(output.meta);
  const progress = q['view'] === 'progress';
  const key = text(q['key']);
  const observations = entries(output.items);
  const rows = observations.map((row) => ({
    date: text(row['snapshotDate']),
    id: text(row['sourceObservationId']),
    status: text(row['status']),
    physical: progress ? amount(row['physicalPercent']) : ratio(row['physicalProgressRatio']),
    financial: progress ? amount(row['financialPercent']) : ratio(row['financialProgressRatio']),
  }));
  const first = rows[0],
    last = rows[rows.length - 1];
  const same =
    key !== '' &&
    observations.every(
      (row) => row['projectKey'] === key && row['projectKeyVersion'] === 'project_key_v1'
    );
  const limited = m['limitReached'] === true;
  const comparable =
    progress &&
    same &&
    !limited &&
    rows.length === 2 &&
    m['reason'] === null &&
    !!first &&
    !!last &&
    first.date < last.date &&
    rows.every((row) => /^\d{4}-\d{2}-\d{2}$/u.test(row.date));
  return interactive(
    host,
    ({ alternate, start }) => {
      const count = integer(m['observationsRead']) || rows.length;
      const proof = source(
        say('PNRR · observații MIPE', 'PNRR · MIPE observations'),
        [
          [say('Proiect', 'Project'), key],
          [say('Ediție', 'Release'), text(q['releaseId'])],
          [
            say('Observații', 'Observations'),
            String(count) +
              say(
                ' preluate. Datele indică preluarea, nu ziua lucrărilor.',
                ' read. Dates describe captures, not days of work.'
              ),
          ],
          [
            say('Calcul', 'Calculation'),
            say(
              'Progresul fizic și cel financiar sunt procente separate. Diferențele sunt în puncte procentuale.',
              'Physical and financial progress are separate measures. Changes are in percentage points.'
            ),
          ],
          [
            say('Plăți', 'Payments'),
            say(
              'Progresul nu dovedește o plată sau recepția lucrărilor.',
              'Progress cannot establish payment or acceptance of work.'
            ),
          ],
          ...rows.slice(start, start + size).map((r, i) => {
            const raw = observations[start + i]!;
            const money = raw['projectKey'] === key ? moneyFields(raw) : [];
            return [
              formatDate(r.date),
              [r.status, ...money, r.id].filter(Boolean).join(' · '),
            ] as const;
          }),
        ],
        [[say('Vezi proiectul', 'View project'), output.link]]
      );
      const title = progress
        ? say('Progres raportat', 'Reported progress')
        : say('Istoricul proiectului', 'Project history');
      if (!first || !last)
        return (
          heading(title, 'PNRR') +
          notice(say('Nu sunt observații disponibile.', 'No observations available.')) +
          proof
        );
      const fdate = formatDate(first.date),
        ldate = formatDate(last.date);
      const scope =
        String(count) +
        say(
          count === 1 ? ' observație MIPE' : ' observații MIPE',
          count === 1 ? ' MIPE capture' : ' MIPE captures'
        );
      const rowOf = (label: string, a: Decimal | null, b: Decimal | null, change: unknown) => {
        const points = amount(change);
        if (!inScale(a) || !inScale(b) || points === null || !b.minus(a).eq(points)) return null;
        return `<div class="progress-row"><div class="mhead"><b>${label}</b><span>${digits(points, undefined, true)} ${say('p.p.', 'pp')}</span></div>
        <div class="ends">${percent(a)} ${icon('arrow', 14)} <strong>${percent(b)}</strong></div>
        <div class="track" aria-hidden="true"><i class="dot" style="left:${a.toFixed()}%"></i><i class="dot fill" style="left:${b.toFixed()}%"></i></div></div>`;
      };
      const phy = rowOf(
        say('Progres fizic', 'Physical progress'),
        first.physical,
        last.physical,
        m['physicalChangePoints']
      );
      const fin = rowOf(
        say('Progres financiar', 'Financial progress'),
        first.financial,
        last.financial,
        m['financialChangePoints']
      );
      const chart = comparable && phy !== null && fin !== null;
      const hdr = heading(
        title,
        scope,
        chart ? (alternate ? say('Grafic', 'Chart') : say('Tabel', 'Table')) : undefined,
        alternate ? 'bars' : 'table'
      );
      const grid =
        `<table class="data"><thead><tr><th>${say('Data preluării', 'Capture date')}</th><th>${say('Fizic', 'Physical')}</th><th>${say('Financiar', 'Financial')}</th></tr></thead>
    <tbody>${rows
      .slice(start, start + size)
      .map(
        (row, i) =>
          `<tr ${i === 0 ? 'data-current tabindex="-1"' : ''}><td>${esc(formatDate(row.date))}</td><td>${percent(row.physical)}</td><td>${percent(row.financial)}</td></tr>`
      )
      .join('')}</tbody></table>` + pager(start, size, rows.length);
      const figure = `<div class="rangelegend"><span><i class="dot"></i> ${esc(fdate)}</span><span><i class="dot fill"></i> ${esc(ldate)}</span></div>
        ${phy ?? ''}${fin ?? ''}<div class="scale"><span>0%</span><span>50%</span><span>100%</span></div>`;
      const note = limited
        ? warning('history_limit')
        : progress && !same
          ? warning('identity_unconfirmed')
          : progress && !comparable
            ? warning(m['reason'])
            : comparable && !chart
              ? say(
                  'Datele disponibile nu permit compararea ambilor indicatori.',
                  'Both measures could not be verified for comparison.'
                )
              : progress && count > rows.length
                ? say(
                    'Sunt afișate doar observațiile de la capetele intervalului.',
                    'Only endpoint observations are shown.'
                  )
                : !progress && rows.length === 1
                  ? warning('one_date')
                  : '';
      const caveat = say(
        'Progresul financiar nu confirmă plăți.',
        'Financial progress does not confirm payments.'
      );
      return (
        hdr +
        (chart && !alternate ? figure : grid) +
        notice([note, caveat].filter(Boolean).join(' ')) +
        proof
      );
    },
    rows.length,
    size
  );
}
bootstrapWidget('transparenta-pnrr-progress', 'project_history', render);
