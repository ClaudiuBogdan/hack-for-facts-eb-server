import { describe, expect, it } from 'vitest';

import {
  checkAnswer,
  checkLanguages,
  citation,
  completePayerRead,
  PORTAL,
  recordPaths,
  verifyRecord,
} from '../../../scripts/agent-search/checks.js';

const origin = 'https://transparenta.eu';
const q = { cui: '1234', year: 2024, scope: 'EXECUTION_DETAILED' } as const;
const path =
  '/entities/1234?year=2024&period=YEAR&report_type=DETAILED&normalization=total&currency=RON&inflation_adjusted=false&show_period_growth=false&main_creditor_cui=1234';
function fixture(link: string, rows = 1) {
  return {
    result: {
      structuredContent: {
        ok: true,
        kind: 'entity_snapshot',
        link,
        meta: {
          executionRowsRead: rows,
          executionSource: {
            kind: 'reports-portal',
            publisher: 'Ministerul Finanțelor',
            url: PORTAL,
          },
        },
        item: {
          execution: {
            entityCui: '1234',
            mainCreditorCui: '1234',
            period: { year: 2024, month: null, quarter: null },
            reportType: q.scope,
            totalExpense: '0.00',
          },
        },
      },
    },
  };
}
const md = [
  '---',
  'cui: "1234"',
  'period: "2024"',
  'currency: RON',
  'language: ro',
  'normalization: total',
  'report_type: DETAILED',
  '---',
  '| Cheltuieli | 1.234,56 RON | — |',
  '[reports](' + PORTAL + ')',
].join('\n');

describe('anonymous citation evaluation', () => {
  it('preserves actual zero and rejects a missing amount', () => {
    expect(citation(fixture(origin + path), q, origin)).toEqual({ path, amount: '0.00' });
    expect(() => {
      checkAnswer(md.replace('1.234,56', '0'), q, '0.00', false);
    }).not.toThrow();
    expect(() => {
      checkAnswer(md.replace('1.234,56 RON', '—'), q, '0', false);
    }).toThrow('spending');
  });
  it('requires an exact nominal execution amount in each locale', () => {
    checkAnswer(md, q, '1234.56', false);
    checkAnswer(
      md
        .replace('language: ro', 'language: en')
        .replace('Cheltuieli | 1.234,56 RON', 'Spending | RON 1,234.56'),
      q,
      '1234.56',
      true
    );
    expect(() => {
      checkAnswer(md, q, '1234.55', false);
    }).toThrow('value');
    expect(() => {
      checkAnswer(md.replace('DETAILED', 'PRINCIPAL_AGGREGATED'), q, '1234.56', false);
    }).toThrow('metadata');
    expect(() => {
      checkAnswer(md.replace(PORTAL, '#'), q, '1234.56', false);
    }).toThrow('source');
  });
  it.each([
    origin + '/entities/1234?year=2024',
    origin + path + '&year=2023',
    origin + path.replace('1234?', '2345?'),
    origin + path.replace('DETAILED', 'PRINCIPAL_AGGREGATED'),
    origin + path.replace('RON', 'EUR'),
    'https://example.invalid' + path,
  ])('refuses a misleading link %s', (link) => {
    expect(() => citation(fixture(link), q, origin)).toThrow();
  });
  it('rejects a sample presented as a complete answer', () => {
    expect(() => citation(fixture(origin + path, 2), q, origin)).toThrow('snapshot');
  });
  it('distinguishes an empty SEAP table from a partial response with HTTP 200', () => {
    const section = '\n## Cine plătește firma (SEAP)\n\n';
    const contracts = section + '### Contracte\n\n';
    const empty = contracts + 'SEAP nu listează contracte atribuite acestei firme.\n';
    expect(completePayerRead(empty)).toBe(true);
    expect(completePayerRead('')).toBe(false);
    expect(
      completePayerRead(
        section + 'Plătitorii din SEAP nu au putut fi citiți acum; pagina îi arată.'
      )
    ).toBe(false);
    expect(
      completePayerRead(contracts + 'Contractele nu au putut fi citite acum; pagina le arată.')
    ).toBe(false);
    expect(
      completePayerRead(
        empty +
          '### Achiziții directe\nAchizițiile directe nu au putut fi citite acum; pagina le arată.'
      )
    ).toBe(false);
  });

  it('requires a public local detail link on each record', () => {
    const row =
      '| 2024-02-01 | A | [B](' + origin + '/procurement/contract-awards/example:1) | — |';
    expect(recordPaths(row, origin)).toEqual(['/procurement/contract-awards/example:1']);
    expect(() => recordPaths(row.replace(origin, 'https://example.invalid'), origin)).toThrow(
      'record'
    );
    expect(() => recordPaths(row + '\n| 2024-02-01 | A | B | — |', origin)).toThrow('record');
  });
  it('distinguishes unnamed buyer totals from undated procurement records', () => {
    const header = '| Cumpărător | CUI | Valoare | Achiziții |\n|---|---|---:|---:|';
    const totals = '| — | — | 1.234 lei | 4 |';
    const records = '| Data | Cumpărător | Obiect | Valoare |\n|---|---|---|---:|';
    const path = '/procurement/direct-acquisitions/example:1';
    const valid = '| — | A | [B](' + origin + path + ') | — |';
    const mixed = [
      header,
      '| A | 1234 | 100 lei | 2 |',
      totals,
      '| — | RO1234 | — | 2 |',
      '',
      records,
      valid,
    ].join('\n');
    expect(recordPaths(mixed, origin)).toEqual([path]);
    for (const bad of [
      totals,
      records + '\n' + totals,
      records + '\n| 2024-02-01 | A | B |',
      records + '\n| — | A | B | 42 lei | extra |',
      header + '\n' + totals + '\n\n' + totals,
      header + '\n' + totals + '\n' + records + '\n' + totals,
      header + '\n| 2024-01-03 | A | B | — |',
      header + '\n| — | A | B | — |',
      mixed + '\n| — | A | Missing subject link | — |',
    ]) {
      expect(() => recordPaths(bad, origin)).toThrow('record');
    }
  });
  it('matches the source buyer, date, record and rounded amount independently', () => {
    const source = {
      result: {
        structuredContent: {
          ok: true,
          item: {
            record: {
              recordId: 'example:1',
              buyer: { name: 'Orașul Exemplu', fiscalCode: '1234' },
              awardDay: '2024-01-03',
              amountLei: '1234.50',
            },
          },
        },
      },
    };
    const row = '| 2024-01-03 | ORAȘUL EXEMPLU | Subject | 1.235 lei |';
    const award = '/procurement/contract-awards/example:1';
    verifyRecord(row, award, source);
    for (const bad of [
      row.replace('EXEMPLU', 'TEST'),
      row.replace('03', '04'),
      row.replace('235', '236'),
    ]) {
      expect(() => {
        verifyRecord(bad, award, source);
      }).toThrow();
    }
    expect(() => {
      verifyRecord(row, award + '0', source);
    }).toThrow('record');
  });
  it('rejects cross-language canonicals', () => {
    const tags =
      '<link rel="canonical" href="' +
      origin +
      '">' +
      ['ro', 'en', 'x-default']
        .map(
          (lang) =>
            '<link rel="alternate" hrefLang="' +
            lang +
            '" href="' +
            origin +
            (lang === 'en' ? '?lang=en' : '') +
            '">'
        )
        .join('');
    checkLanguages(tags, origin, false);
    expect(() => {
      checkLanguages(tags, origin, true);
    }).toThrow('canonical');
  });
});
