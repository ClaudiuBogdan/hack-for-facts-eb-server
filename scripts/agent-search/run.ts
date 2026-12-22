import { setTimeout as pause } from 'node:timers/promises';

import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import {
  citation,
  completePayerRead,
  checkAnswer,
  checkLanguages,
  recordPaths,
  verifyRecord,
  requireCheck,
  scopes,
} from './checks.js';

const target = process.argv[2];
if (target !== 'dev' && target !== 'prod') throw new Error('Choose dev or prod');
const origin = target === 'dev' ? 'https://dev.transparenta.eu' : 'https://transparenta.eu';
const api = target === 'dev' ? 'https://dev-api.transparenta.eu/api/v1/mcp' : origin + '/mcp';
const municipalities = ['4267117', '4305857', '4270740', '4317649', '4859992'];
// Public legal-person examples from the company directory. No individual names or payload snapshots.
const companies = [
  '1590082',
  '160796',
  '11201891',
  '22891860',
  '15991149',
  '6488696',
  '1860712',
  '11607939',
  '12751583',
  '11588780',
  '2816464',
  '8119423',
  '10547022',
  '9378655',
  '31875758',
  '6719278',
  '13267213',
  '7745470',
  '13348610',
  '14399840',
];
const matrices = ['POP107D', 'POP105A', 'FOM106G', 'SOM103B', 'LOC101B'];
let total = 0,
  failed = 0;
async function evaluate(id: string, run: () => void | Promise<void>) {
  total++;
  try {
    await run();
    console.log('PASS', id);
  } catch (error) {
    failed++;
    // Report only a bounded assertion vocabulary, even if an endpoint returns a private error.
    const reason =
      error instanceof Error &&
      /^(snapshot|scope|destination|creditor|params|metadata|source|spending|value|canonical|alternates|record|dataset|skill|links|response|http-[1-5][0-9]{2}|redirect|sitemap|navigation|missing|coverage|partial-payers)$/.test(
        error.message
      )
        ? error.message
        : 'transport-or-format';
    console.log('FAIL', id, reason);
  }
}

let retries = 0;
async function request(url: string, init: RequestInit) {
  // Leave headroom under the anonymous MCP bucket of 30 requests per minute.
  await pause(url === api ? 2500 : 350);
  const send = () =>
    fetch(url, {
      ...init,
      redirect: 'manual',
      credentials: 'omit',
      signal: AbortSignal.timeout(20000),
    });
  const res = await send();
  if (res.status !== 429) return res;
  const after = res.headers.get('retry-after') ?? '60';
  if (!/^\d{1,2}$/u.test(after) || Number(after) > 60) return res;
  await res.body?.cancel();
  retries++;
  await pause((Number(after) + 3) * 1000);
  return send();
}
async function page(path: string, accept = 'text/html') {
  let u = new URL(path, origin);
  for (let i = 0; i < 4; i++) {
    requireCheck(u.origin === origin && u.username === '' && u.password === '', 'destination');
    const res = await request(u.href, { headers: { accept } });
    if ([301, 302, 307, 308].includes(res.status)) {
      const dest = res.headers.get('location');
      requireCheck(dest !== null, 'redirect');
      const next = new URL(dest, u);
      requireCheck(next.pathname === u.pathname, 'redirect');
      u = next;
      continue;
    }
    requireCheck(
      res.status === 200 && res.headers.get('content-type')?.includes(accept) === true,
      res.status === 200 ? 'response' : 'http-' + String(res.status)
    );
    return res.text();
  }
  throw new Error('redirect');
}

function snapshot(cui: string, year: number, scope: keyof typeof scopes) {
  return call('get_budget_entity_snapshot', { cui, year, reportType: scope });
}
async function call(
  name:
    'get_budget_entity_snapshot' | 'get_procurement_contract_award' | 'get_procurement_da_purchase',
  args: Record<string, string | number>
) {
  const res = await request(api, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  requireCheck(res.status === 200, 'http-' + String(res.status));
  const data: unknown = await res.json();
  return data;
}

for (const [i, cui] of municipalities.entries()) {
  for (const year of [2023, 2024]) {
    for (const scope of ['EXECUTION_DETAILED', 'EXECUTION_AGG_PRINCIPAL'] as const) {
      await evaluate(
        'budget-' + String(i + 1) + '-' + String(year) + '-' + scopes[scope],
        async () => {
          const q = { cui, year, scope };
          const { path, amount } = citation(await snapshot(cui, year, scope), q, origin);
          for (const en of [false, true]) {
            const md = await page(path + (en ? '&lang=en' : ''), 'text/markdown');
            checkAnswer(md, q, amount, en);
          }
        }
      );
    }
  }
}
await evaluate('missing-is-not-zero', async () => {
  const data = await snapshot('4267117', 2099, 'EXECUTION_DETAILED');
  requireCheck(
    Value.Check(
      Type.Object({
        result: Type.Object({
          structuredContent: Type.Object({
            ok: Type.Literal(true),
            item: Type.Object({ execution: Type.Null(), commitments: Type.Null() }),
          }),
        }),
      }),
      data
    ),
    'missing'
  );
});

let payerRetries = 0;
async function companyPage(cui: string) {
  // A busy payer slot may remain held for 15 seconds. Never retry a data mismatch.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      payerRetries++;
      await pause(16000);
    }
    const md = await page('/companies/' + cui + '.md', 'text/markdown');
    requireCheck(md.includes('cui: "' + cui + '"'), 'metadata');
    if (completePayerRead(md)) return md;
  }
  throw new Error('partial-payers');
}

let records = 0;
for (const [i, cui] of companies.entries()) {
  await evaluate('company-' + String(i + 1), async () => {
    const md = await companyPage(cui);
    const paths = recordPaths(md, origin);
    // Do not turn malformed replies into an unbounded crawl.
    requireCheck(paths.length <= 50 && new Set(paths).size === paths.length, 'coverage');
    for (const path of paths) {
      const kind = path.split('/')[2];
      const id = decodeURIComponent(path.split('/')[3] ?? '');
      const detail = await page(path);
      requireCheck(
        detail.includes('<h1') && (detail.includes(id) || detail.includes(encodeURIComponent(id))),
        'record'
      );
      const record =
        kind === 'contract-awards'
          ? await call('get_procurement_contract_award', { recordId: id })
          : await call('get_procurement_da_purchase', { purchaseId: id });
      verifyRecord(
        md.split('\n').find((line) => line.includes('](' + origin + path + ')')) ?? '',
        path,
        record
      );
    }
    records += paths.length;
  });
}
await evaluate('nonempty-record-sample', () => {
  requireCheck(records > 0, 'coverage');
});

for (const code of matrices) {
  await evaluate('dataset-' + code, async () => {
    const path = '/ins/seturi/' + code;
    for (const en of [false, true]) {
      const html = await page(path + (en ? '?lang=en' : ''));
      checkLanguages(html, origin + path, en);
      const scripts = Array.from(
        html.matchAll(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gu),
        (m) => m[1] ?? ''
      );
      let found = false;
      for (const script of scripts) {
        const data: unknown = await new Response(script).json();
        if (
          Value.Check(
            Type.Object({
              '@type': Type.Literal('Dataset'),
              identifier: Type.Literal(code),
              description: Type.String({ minLength: 1 }),
              creator: Type.Object({ '@type': Type.Literal('Organization') }),
              isBasedOn: Type.String({
                pattern: '^http://statistici[.]insse[.]ro/tempoins/index[.]jsp[?]ind=' + code + '&',
              }),
            }),
            data
          )
        )
          found = true;
      }
      requireCheck(found, 'dataset');
    }
  });
}
for (const path of ['/procurement', '/connect/mcp']) {
  await evaluate('language' + path, async () => {
    for (const en of [false, true]) {
      const html = await page(path + (en ? '?lang=en' : ''));
      checkLanguages(html, origin + path, en);
      if (path === '/connect/mcp') {
        const description = /<meta name="description" content="([^"]+)"/u.exec(html)?.[1];
        requireCheck(
          description?.includes(en ? 'read-only MCP' : 'MCP public') === true,
          'metadata'
        );
      }
    }
  });
}
await evaluate('discovery', async () => {
  requireCheck((await page('/')).includes('href="/connect/mcp"'), 'navigation');
  requireCheck(
    (await page('/sitemap-sections.xml', 'xml')).includes(
      '<loc>https://transparenta.eu/connect/mcp</loc>'
    ),
    'sitemap'
  );
  const skill = await page(
    '/.well-known/agent-skills/compare-municipal-spending/SKILL.md',
    'text/markdown'
  );
  requireCheck(
    skill.includes('EXECUTION_DETAILED') &&
      skill.includes('EXECUTION_AGG_PRINCIPAL') &&
      !skill.includes('?year=2024)'),
    'skill'
  );
  const guide = await page('/llms.txt', 'text/plain');
  requireCheck(
    guide.includes('/parlament/proiecte/21971') && guide.includes('/parlament/voturi/camera/'),
    'links'
  );
});
console.log(
  target,
  'passed',
  total - failed,
  'of',
  total,
  'linked rows',
  records,
  'payer retries',
  payerRetries,
  'rate-limit retries',
  retries
);
if (failed > 0) process.exitCode = 1;
