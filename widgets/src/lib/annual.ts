import { notice, record } from './card.js';
import { say } from './format.js';

/** Source report dates. A missing date never implies December. */
export function annualDates(frequency: unknown, rows: Record<string, unknown>[]) {
  if (frequency !== 'YEAR' || !rows.some((row) => 'annualEvidence' in row)) return undefined;
  const formatter = new Intl.DateTimeFormat(say('ro-RO', 'en-GB'), {
    month: 'long',
    timeZone: 'UTC',
  });
  const dates = rows.map((row) => {
    const evidence = record(row['annualEvidence']);
    const month = evidence['sourceThroughMonth'];
    if (
      evidence['status'] === 'source_only' &&
      typeof month === 'number' &&
      Number.isInteger(month) &&
      month >= 1 &&
      month <= 12
    ) {
      return {
        month,
        label:
          say('raportări până în ', 'source reports through ') +
          formatter.format(Date.UTC(2020, month - 1)),
      };
    }
    const label =
      evidence['status'] === 'different_endpoints'
        ? say('date diferite pe sectoare', 'sector dates differ')
        : evidence['status'] === 'needs_review'
          ? say('rapoarte de verificat', 'reports need review')
          : say('dată neconfirmată', 'cutoff unknown');
    return { month: null, label };
  });
  const first = dates[0]!;
  const unknown = dates.some((date) => date.month === null);
  const unequal = dates.some((date) => date.month !== first.month);
  const note = unknown
    ? say('Acoperirea anuală este neconfirmată.', 'Annual coverage is unconfirmed.')
    : unequal
      ? say('Raportările se încheie în luni diferite.', 'Reports end in different months.')
      : first.month === 12
        ? say(
            'Raportarea din decembrie nu garantează acoperirea întregului an.',
            'A December report alone does not establish full-year coverage.'
          )
        : first.label.charAt(0).toUpperCase() + first.label.slice(1) + '.';
  return {
    labels: dates.map((date) => date.label),
    note: notice(
      note +
        (unknown
          ? ''
          : ' ' + say('Totalurile se pot actualiza mai târziu.', 'Totals may update later.'))
    ),
    preferTable: unknown || unequal,
  };
}
