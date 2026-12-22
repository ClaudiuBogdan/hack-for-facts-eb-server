import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { Decimal } from 'decimal.js';

export const PORTAL =
  'https://extranet.anaf.mfinante.gov.ro/anaf/extranet/EXECUTIEBUGETARA/Rapoarte_Forexe/';
export const scopes = {
  EXECUTION_DETAILED: 'DETAILED',
  EXECUTION_AGG_PRINCIPAL: 'PRINCIPAL_AGGREGATED',
} as const;
export interface Question {
  cui: string;
  year: number;
  scope: keyof typeof scopes;
}
const Snapshot = Type.Object({
  result: Type.Object({
    structuredContent: Type.Object({
      ok: Type.Literal(true),
      kind: Type.Literal('entity_snapshot'),
      link: Type.String(),
      meta: Type.Object({
        executionRowsRead: Type.Literal(1),
        executionSource: Type.Object({
          kind: Type.Literal('reports-portal'),
          url: Type.Literal(PORTAL),
          publisher: Type.Literal('Ministerul Finanțelor'),
        }),
      }),
      item: Type.Object({
        execution: Type.Object({
          entityCui: Type.String(),
          mainCreditorCui: Type.Union([Type.Null(), Type.String()]),
          reportType: Type.String(),
          period: Type.Object({ year: Type.Integer(), month: Type.Null(), quarter: Type.Null() }),
          totalExpense: Type.String({ pattern: '^-?[0-9]+([.][0-9]+)?$' }),
        }),
      }),
    }),
  }),
});

// All error messages are fixed labels. Never log response bodies, headers or URLs.
export function requireCheck(ok: boolean, code: string): asserts ok {
  if (!ok) throw new Error(code);
}
export function citation(data: unknown, q: Question, origin: string) {
  requireCheck(Value.Check(Snapshot, data), 'snapshot');
  const { item, link } = data.result.structuredContent;
  const e = item.execution;
  requireCheck(
    e.entityCui === q.cui && e.period.year === q.year && e.reportType === q.scope,
    'scope'
  );
  const u = new URL(link);
  requireCheck(
    [origin, 'https://transparenta.eu'].includes(u.origin) &&
      u.username === '' &&
      u.password === '' &&
      u.pathname === '/entities/' + q.cui &&
      u.hash === '',
    'destination'
  );
  const params = new URLSearchParams({
    year: String(q.year),
    period: 'YEAR',
    report_type: scopes[q.scope],
    normalization: 'total',
    currency: 'RON',
    inflation_adjusted: 'false',
    show_period_growth: 'false',
  });
  if (e.mainCreditorCui !== null) {
    requireCheck(/^\d+$/.test(e.mainCreditorCui), 'creditor');
    params.set('main_creditor_cui', e.mainCreditorCui);
  }
  requireCheck(
    u.searchParams.size === params.size &&
      Array.from(params).every(([k, v]) => u.searchParams.get(k) === v),
    'params'
  );
  return { path: u.pathname + u.search, amount: e.totalExpense };
}

export function checkAnswer(markdown: string, q: Question, amount: string, en: boolean) {
  const head = markdown.split('\n---\n')[0]?.split('\n') ?? [];
  requireCheck(
    [
      'cui: "' + q.cui + '"',
      'period: "' + String(q.year) + '"',
      'currency: RON',
      'normalization: total',
      'report_type: ' + scopes[q.scope],
      'language: ' + (en ? 'en' : 'ro'),
    ].every((line) => head.includes(line)),
    'metadata'
  );
  requireCheck(markdown.includes('](' + PORTAL + ')'), 'source');
  const cells = markdown
    .split('\n')
    .filter((line) => line.startsWith(en ? '| Spending |' : '| Cheltuieli |'));
  const cell = cells[0]?.split('|')[2]?.trim().replace(/\s/gu, '') ?? '';
  const pattern = en
    ? /^RON(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)$/
    : /^(-?(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d{1,2})?)RON$/;
  const number = pattern.exec(cell)?.[1];
  requireCheck(cells.length === 1 && number !== undefined, 'spending');
  const decimal = en ? number.replaceAll(',', '') : number.replaceAll('.', '').replace(',', '.');
  requireCheck(new Decimal(decimal).eq(amount), 'value');
}

export function checkLanguages(html: string, base: string, en: boolean) {
  const links = Array.from(html.matchAll(/<link\b[^>]*>/giu), (m) => m[0]);
  const canonical = links.filter((t) => t.includes('rel="canonical"'));
  requireCheck(
    canonical.length === 1 &&
      canonical[0]?.includes('href="' + base + (en ? '?lang=en' : '') + '"') === true,
    'canonical'
  );
  for (const lang of ['ro', 'en', 'x-default']) {
    const tags = links.filter((t) => t.toLowerCase().includes('hreflang="' + lang + '"'));
    requireCheck(
      tags.length === 1 &&
        tags[0]?.includes('href="' + base + (lang === 'en' ? '?lang=en' : '') + '"') === true,
      'alternates'
    );
  }
}

// HTTP 200 can still contain the client's deadline or capacity fallback.
// A public profile with genuinely no awards (or withheld direct purchases) is complete.
export function completePayerRead(md: string) {
  const section = md.split('\n## Cine plătește firma (SEAP)\n')[1]?.split('\n## ')[0];
  return (
    section !== undefined &&
    section.includes('### Contracte\n') &&
    !/^.*nu au putut fi citi(?:te|ți) acum/mu.test(section)
  );
}

export function recordPaths(md: string, origin: string) {
  const lines = md.split('\n');
  const rows: string[] = [];
  let buyerTotals = false;
  for (const [i, line] of lines.entries()) {
    // An unnamed buyer and an undated record both start with a dash.
    // Only the buyer totals table ends in a purchase count instead of an amount.
    if (line.startsWith('|---')) {
      buyerTotals =
        lines[i - 1] === '| Cumpărător | CUI | Valoare | Achiziții |' &&
        line === '|---|---|---:|---:|';
    } else if (!line.startsWith('|')) {
      buyerTotals = false;
    }
    if (!/^\| (?:\d{4}-\d{2}-\d{2}|—) \|/u.test(line)) continue;
    requireCheck(line.split(/(?<!\\)\|/u).length === 6, 'record');
    if (buyerTotals && /^\| — \| (?:—|(?:RO)?\d+) \| (?:—|-?[\d.]+ lei) \| [\d.]+ \|$/u.test(line))
      continue;
    rows.push(line);
  }
  return rows.map((line) => {
    const matches = Array.from(
      line.matchAll(/\]\((https?:\/\/[^)]+)\)/gu),
      (m) => new URL(m[1] ?? '')
    );
    const local = matches.filter(
      (u) =>
        u.origin === origin &&
        /^\/procurement\/(?:contract-awards|direct-acquisitions)\/[\w:%.-]+$/.test(u.pathname) &&
        u.username === '' &&
        u.password === '' &&
        u.search === '' &&
        u.hash === ''
    );
    requireCheck(local.length === 1 && local[0] !== undefined, 'record');
    return local[0].pathname;
  });
}

const optionalText = Type.Union([Type.String(), Type.Null()]);
const buyer = Type.Union([
  Type.Null(),
  Type.Object({ name: optionalText, fiscalCode: optionalText }),
]);
const Award = Type.Object({
  record: Type.Object({
    recordId: Type.String(),
    buyer,
    awardDay: optionalText,
    amountLei: optionalText,
  }),
});
const Purchase = Type.Object({
  purchase: Type.Object({
    purchaseId: Type.String(),
    buyer,
    finalizationDay: optionalText,
    publicationDay: optionalText,
    countedValue: optionalText,
  }),
});
const Detail = Type.Object({
  result: Type.Object({
    structuredContent: Type.Object({ ok: Type.Literal(true), item: Type.Union([Award, Purchase]) }),
  }),
});

function normalize(text: string) {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, '');
}

export function verifyRecord(row: string, path: string, reply: unknown) {
  requireCheck(Value.Check(Detail, reply), 'record');
  const { item } = reply.result.structuredContent;
  const [, day, authority, , value] = row.split(/(?<!\\)\|/u).map((cell) => cell.trim());
  const id = decodeURIComponent(path.split('/')[3] ?? '');
  const record = 'record' in item ? item.record : item.purchase;
  const award = 'recordId' in record;
  requireCheck(
    award === path.startsWith('/procurement/contract-awards/') &&
      (award ? record.recordId : record.purchaseId) === id,
    'record'
  );
  const date = award ? record.awardDay : (record.finalizationDay ?? record.publicationDay);
  requireCheck((date ?? '—') === day, 'record');
  const label = record.buyer?.name ?? record.buyer?.fiscalCode;
  if (label !== undefined && label !== null && normalize(label) !== '') {
    requireCheck(normalize(authority ?? '').includes(normalize(label)), 'record');
  }
  // A dash conveys no monetary claim (e.g. a framework ceiling or an uncounted purchase).
  if (value !== '—') {
    const amount = award ? record.amountLei : record.countedValue;
    requireCheck(amount !== null && value !== undefined && /^-?[\d.]+ lei$/u.test(value), 'value');
    requireCheck(
      new Decimal(amount).toFixed(0, Decimal.ROUND_HALF_UP) ===
        value.replaceAll('.', '').replace(' lei', ''),
      'value'
    );
  }
}
