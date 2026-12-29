import { say } from './format.js';

/** The requested period code is retained in the evidence. Display it in the reader's locale. */
export function endpointLabel(value: unknown, frequency: unknown, year: unknown): string | null {
  if (typeof value !== 'string' || !Number.isInteger(year) || !value.startsWith(String(year) + '-'))
    return null;
  if (frequency === 'QUARTER' && /^[1-9]\d{3}-Q[1-4]$/u.test(value))
    return say('T', 'Q') + value.slice(-1) + ' ' + String(year);
  if (frequency === 'MONTH' && /^[1-9]\d{3}-(0[1-9]|1[0-2])$/u.test(value))
    return new Intl.DateTimeFormat(say('ro-RO', 'en-GB'), {
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(new Date(value + '-01T00:00:00Z'));
  return null;
}
export function movementNote(frequency: string, period?: string): string {
  const first = period?.endsWith('-01') || period?.endsWith('-Q1');
  if (first)
    return say(
      'Variația este calculată de la începutul anului.',
      'The change is measured from the start of the year.'
    );
  return frequency === 'QUARTER'
    ? say(
        'Variația este deja calculată. Poate acoperi mai multe trimestre.',
        'The change is already calculated. It may span several quarters.'
      )
    : say(
        'Variația este deja calculată. Poate acoperi mai multe luni.',
        'The change is already calculated. It may span several months.'
      );
}
