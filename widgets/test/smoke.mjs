/**
 * pnpm widgets:build, then node --import tsx widgets/test/smoke.mjs [Playwright project] [Chromium binary]
 * Actual resources from the local app, synthetic host notifications. No live queries or accounts.
 */
import assert from 'node:assert/strict';
import { launch, newHost, result } from './browser.mjs';
import { readWidgets } from './resources.mjs';
import { layers } from '../src/ins-population/borders.gen.ts';
import { band, mapView, percentLabel } from '../src/ins-population/model.ts';

const cards = await readWidgets();
const browser = await launch(process.argv[2], process.argv[3]);
const mapTool = 'compare_ins_population';
const period = { fromYear: 2020, toYear: 2025 };
const place = (code, name, before, after) => ({ code, name, before, after });
const cj = place('CJ', 'Cluj', '10', '18');
const ab = place('AB', 'Alba', '5', '4');
const publication = {
  revisionId: '7',
  basis: 'domicile_january_1',
  datasetCode: 'POP107D',
  unit: 'persons',
};
const national = {
  ok: true,
  kind: 'ins_population_change',
  query: period,
  items: [cj, ab],
  meta: {
    ...publication,
    scope: 'county',
    parent: place('RO', 'România', '100', '99'),
    returned: 2,
    paired: 2,
    zeroBase: 0,
  },
};
const local = {
  ok: true,
  kind: national.kind,
  query: { ...period, countyCode: 'CJ' },
  items: [place('54975', 'Cluj-Napoca', '10', '8'), place('57706', 'Florești', '0', '10')],
  meta: { ...publication, scope: 'locality', parent: cj, returned: 2, paired: 2, zeroBase: 1 },
};
const failed = { ok: false, kind: 'error', errorCode: 'AUTH_REQUIRED' };
const no = async (frame, selector) =>
  assert.equal(await frame.locator(selector).count(), 0, selector);
const text = (frame) => frame.locator('body').innerText();
const wait = async (frame, part) => frame.getByText(part).first().waitFor();
const key = (frame, selector, value = 'Enter') => frame.locator(selector).first().press(value);
const origin = 'https://example.test';
const q = {
  year: 2024,
  reportType: 'EXECUTION_DETAILED',
  accountCategory: 'EXPENSE',
  entityCui: '100',
};
try {
  const { RO, ...counties } = layers;
  assert.deepEqual(Object.keys(counties).sort(), Object.keys(RO.paths).sort());
  assert.equal(Object.keys(counties).length, 42);
  const ids = Object.values(counties).flatMap((layer) => Object.keys(layer.paths));
  assert.equal(ids.length, 3181);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(Object.keys(counties.B.paths), ['179132']);
  const bins = { '-5': 'd3', '-2': 'd2', '-1': 'd1', 0: 'eq', 1: 'g1', 2: 'g2', 5: 'g3' };
  for (const [delta, category] of Object.entries(bins)) {
    const row = place('CJ', 'Cluj', '100', String(100 + Number(delta)));
    assert.equal(band(mapView({ ...national, items: [row, ab] }).rows[0].percent), category);
  }
  const near = place('CJ', 'Cluj', '14222', '14506');
  const rate = mapView({ ...national, items: [near, ab] }).rows[0].percent;
  assert.equal(band(rate), 'g1');
  assert.equal(percentLabel(rate), '+1,997%');
  assert.equal(mapView({ ...national, items: [cj, cj] }), undefined);
  assert.equal(mapView({ ...national, items: [{ ...cj, changePct: '9' }, ab] }), undefined);
  let reply = () => local;
  const { page, show, links, errors, calls } = await newHost(browser, cards, () => reply());
  const send = async (data) =>
    page.evaluate((r) => window.current.bridge.sendToolResult(r), result(data));
  const select = async (frame, code) => {
    await key(frame, '[data-mode]');
    await frame.locator('input').fill(code);
    await key(frame, '[data-pick="' + code + '"]');
  };
  let f = await show(mapTool, national, { allowCalls: false });
  await select(f, 'CJ');
  await no(f, '[data-drill]');
  assert.equal(calls.length, 0);

  const missing = {
    ...national,
    items: [{ ...cj, before: '0', after: null }, ab],
    meta: { ...national.meta, paired: 1, zeroBase: 0 },
  };
  f = await show(mapTool, missing, { width: 320, theme: 'dark', locale: 'en-GB' });
  const hatch = await f
    .locator('text.county-label.na')
    .first()
    .evaluate((t) => {
      const css = getComputedStyle(t);
      return {
        foreground: css.fill,
        ink: getComputedStyle(document.body).color,
        stroke: css.stroke,
      };
    });
  assert.equal(hatch.foreground, hatch.ink);
  assert.notEqual(hatch.stroke, 'none');
  await select(f, 'CJ');
  assert.match(await text(f), /Missing or ambiguous/);
  assert.doesNotMatch(await text(f), /zero base/);
  await key(f, '[data-mode]');
  await key(f, '[data-sort="name"]');
  assert.equal(
    await f.locator('.grid-header [aria-pressed=true]').getAttribute('data-sort'),
    'name'
  );
  await no(f, '[data-sort="delta"] svg');
  await key(f, '[data-sort="delta"]');
  assert.match(await f.locator('[data-sort="delta"]').getAttribute('aria-label'), /descending/);
  await key(f, '[data-sort="delta"]');
  assert.match(await f.locator('[data-sort="delta"]').getAttribute('aria-label'), /ascending/);
  await no(f, '[data-sort="name"] svg');

  f = await show(mapTool, national);
  await select(f, 'CJ');
  for (const bad of [
    failed,
    { ...local, meta: { ...local.meta, revisionId: '8' } },
    { ...local, query: { ...local.query, toYear: 2024 } },
    { ...local, meta: { ...local.meta, parent: ab } },
  ]) {
    reply = () => bad;
    await key(f, '[data-drill]');
    await wait(f, 'Reîncearcă');
    assert.match(await text(f), /Județul Cluj/);
  }
  reply = () => local;
  await key(f, '[data-drill]');
  await wait(f, 'Cluj-Napoca');
  assert.equal(calls.length, 5);
  for (const call of calls)
    assert.deepEqual(call, {
      name: mapTool,
      args: { ...period, countyCode: 'CJ', expectedRevision: '7' },
    });
  await key(f, '[data-list]');
  await f.locator('input').fill('Floresti');
  await key(f, '[data-pick="57706"]');
  assert.match(await text(f), /bază zero/);
  await page.evaluate(() =>
    window.current.bridge.setHostContext({ locale: 'en-GB', theme: 'dark' })
  );
  await wait(f, 'Percentage undefined');
  assert.match(await text(f), /Florești/);
  await key(f, '[data-back]');
  await key(f, '[data-drill]');
  await wait(f, 'Cluj-Napoca');
  assert.equal(calls.length, 5, 'local navigation should reuse the validated response');

  // A reply from a different host result must never replace a newer result.
  f = await show(mapTool, national);
  let release;
  const late = new Promise((resolve) => {
    release = resolve;
  });
  reply = () => late;
  await select(f, 'CJ');
  await key(f, '[data-drill]');
  await f.locator('[data-drill][disabled]').waitFor();
  await send(failed);
  await wait(f, 'Autentifică-te');
  release(local);
  await send({
    ...national,
    meta: { ...national.meta, parent: place('RO', 'România', '100', '101') },
  });
  await wait(f, '+1,00%');
  await no(f, '[data-back]');

  const split = {
    ok: true,
    kind: 'aggregate',
    query: { ...q, groupBy: 'functional' },
    value: '12.3',
    items: [
      { functionalCode: '60', functionalName: '<img src=x>', amount: '10.3' },
      { functionalName: 'B', amount: '2' },
    ],
  };
  const aggregate = 'aggregate_budget_by_classification';
  f = await show(aggregate, split);
  await no(f, 'img');
  await key(f, '[data-mode]');
  assert.equal(await f.locator('.meter').count(), 2);
  await key(f, '[data-sel]');
  assert.match(await text(f), /10,3 lei/);
  await key(f, '[data-sel]', 'Escape');
  await no(f, '.active');
  await send({ ...split, value: '120' });
  await wait(f, 'nu se potrivesc');
  await no(f, '.stripbar');
  await send({ ...split, value: '8.3', items: [split.items[0], { amount: '-2' }] });
  await wait(f, 'cu corecții');
  await no(f, '.share');
  await no(f, 'a');

  const snapshot = {
    ok: true,
    kind: 'entity_snapshot',
    item: {
      cui: '100',
      organization: { name: 'Valea' },
      flowsOut: {
        byFlowType: [
          { flowType: 'pnrr_payment', totalAmountRon: '2' },
          { flowType: 'pnrr_commitment', totalAmountRon: '10' },
        ],
        totalAmountRon: '12',
      },
    },
  };
  f = await show('get_entity_snapshot', snapshot);
  assert.match(await text(f), /angajamente PNRR/i);
  assert.doesNotMatch(await text(f), /12/);
  await page.evaluate(() => window.current.bridge.setHostContext({ locale: 'en-GB' }));
  await wait(f, 'PNRR commitments');
  await page.evaluate(() => window.current.bridge.setHostContext({ locale: 'ro-RO' }));
  await wait(f, 'angajamente PNRR');
  await no(f, 'a');
  f = await show('search_entities', {
    ok: true,
    kind: 'entity_search',
    query: 'test',
    items: [],
    meta: { degraded: true },
  });
  assert.match(await text(f), /nu a fost efectuată/);

  const ranking = {
    ok: true,
    kind: 'ranking',
    query: { year: 2024, metric: 'BALANCE', normalization: 'PER_CAPITA' },
    items: [{ entityCui: '100', amount: '2000', perCapita: '20', population: 100 }],
    link: origin + '/public-institutions',
  };
  f = await show('rank_budget_entities', ranking);
  await no(f, '.proof a');
  assert.equal(await f.locator('.value').innerText(), '20');
  await key(f, '[data-sel]');
  await f.locator('.more a').click();
  assert.equal(links[0], origin + '/entities/100');
  await send({ ...ranking, query: { year: 2024, metric: 'INCOME', countyCodes: [] }, items: [] });
  await wait(f, 'Niciun rezultat');
  await no(f, 'a');

  f = await show('get_budget_timeseries', {
    ok: true,
    kind: 'timeseries',
    query: { ...q, cui: '100', metric: 'BALANCE', frequency: 'YEAR', normalization: 'PERCENT_GDP' },
    items: [
      { periodLabel: '2019', amount: '0' },
      { periodLabel: '2021', amount: '-0.01' },
    ],
  });
  assert.equal((await f.locator('path.series').getAttribute('d')).includes('L'), false);
  await no(f, 'a');
  await key(f, '[data-mode]');
  assert.equal(await f.locator('tbody td').first().innerText(), '0% din PIB');

  const dated = (month) => ({
    status: 'source_only',
    sourceThroughMonth: month,
    amountThroughMonth: null,
  });
  const series = {
    ok: true,
    kind: 'timeseries',
    query: { ...q, cui: '100', metric: 'EXPENSE', frequency: 'YEAR' },
    items: [
      { periodLabel: '2023', amount: '420000', annualEvidence: dated(12) },
      { periodLabel: '2024', amount: '210000', annualEvidence: dated(6) },
    ],
  };
  f = await show('get_budget_timeseries', series);
  assert.match(await text(f), /2024 · raportări până în iunie/);
  await page.evaluate(() => window.current.bridge.setHostContext({ locale: 'en-GB' }));
  await wait(f, '2024 · source reports through June');
  assert.match(await text(f), /different months\. Totals may update later/);
  await page.evaluate(() => window.current.bridge.setHostContext({ locale: 'ro-RO' }));
  await wait(f, '2024 · raportări până în iunie');
  await no(f, 'path.series');
  await key(f, '[data-mode]');
  assert.match(await f.locator('circle[data-index="1"] title').textContent(), /iunie/);
  const changeDate = (annualEvidence) =>
    send({ ...series, items: [series.items[0], { ...series.items[1], annualEvidence }] });
  await changeDate({ status: 'different_endpoints' });
  await wait(f, 'date diferite pe sectoare');
  await changeDate(dated(13));
  await wait(f, 'dată neconfirmată');
  await changeDate(dated(12));
  await wait(f, 'Raportarea din decembrie');
  assert.equal(await f.locator('path.series').count(), 1);
  f = await show('rank_budget_entities', {
    ...ranking,
    query: { ...ranking.query, frequency: 'YEAR' },
    items: [{ ...ranking.items[0], annualEvidence: { status: 'needs_review' } }],
  });
  assert.match(await text(f), /rapoarte de verificat/);
  await page.evaluate(() => window.current.bridge.setHostContext({ locale: 'en-GB' }));
  await wait(f, 'reports need review');
  await page.evaluate(() => window.current.bridge.setHostContext({ locale: 'ro-RO' }));
  await wait(f, 'rapoarte de verificat');

  const institutionPath =
    origin +
    '/entities/100?report_type=DETAILED&normalization=total&currency=RON&inflation_adjusted=false&show_period_growth=false';
  const point = {
    ok: true,
    kind: 'timeseries',
    query: {
      cui: '100',
      reportType: 'EXECUTION_DETAILED',
      yearFrom: 2024,
      yearTo: 2024,
      metric: 'EXPENSE',
      period: '2024-02',
      frequency: 'MONTH',
      normalization: 'TOTAL',
    },
    meta: { linkScope: 'latest_returned_period', linkPeriod: '2024-02' },
    items: [{ periodLabel: '2024-02', amount: '0' }],
    link: institutionPath + '&period=MONTH&year=2024&month=02',
  };
  f = await show('get_budget_timeseries', point);
  assert.match(await text(f), /februarie 2024/);
  assert.equal(await f.locator('.hero b').innerText(), '0');
  assert.equal(await f.locator('a').getAttribute('href'), point.link);
  assert.match(await text(f), /Variația este deja calculată/);
  f = await show('get_budget_timeseries', {
    ...point,
    items: [{ periodLabel: '2024-02', amount: null }],
  });
  await no(f, '.hero, a');
  assert.match(await text(f), /necunoscută/);
  for (const link of [
    point.link + '&month=07',
    point.link + '&quarter=Q1',
    point.link + '#',
    point.link + '#stale',
    point.link + '&main_creditor_cui=33',
    point.link.replace('month=02', 'month=07'),
    point.link.replace('RON', 'EUR'),
    point.link.replace('=total', '=per_capita'),
    point.link.replace('DETAILED', 'SECONDARY_AGGREGATED'),
    point.link.replace('adjusted=false', 'adjusted=true'),
    point.link.replace('growth=false', 'growth=true'),
  ]) {
    f = await show('get_budget_timeseries', { ...point, link });
    await no(f, 'a');
  }
  f = await show('get_budget_timeseries', {
    ...point,
    query: { ...point.query, mainCreditorCui: '77' },
  });
  await no(f, 'a');
  f = await show('get_budget_timeseries', {
    ...point,
    query: { ...point.query, period: '2024-01', normalization: 'PERCENT_GDP' },
    items: [{ periodLabel: '2024-01', amount: '0' }],
    meta: {},
  });
  await no(f, 'a');
  assert.match(await text(f), /începutul anului/);
  await send({ ...point, items: [{ periodLabel: '2024-06', amount: '777' }] });
  await wait(f, 'Perioada nu poate fi confirmată');
  assert.doesNotMatch(await text(f), /777/);
  await no(f, 'a');
  f = await show(
    'get_budget_timeseries',
    {
      ...point,
      query: { ...point.query, frequency: 'QUARTER', period: '2024-Q3' },
      items: [],
      link: undefined,
      meta: { otherPeriodsInYear: ['2024-Q1', '2024-Q1', '2024-Q2'] },
    },
    { locale: 'en-GB', width: 328 }
  );
  assert.match(await text(f), /Q3 2024/);
  assert.match(await text(f), /unknown/);
  assert.match(await text(f), /RON/);
  await key(f, '.proof summary');
  assert.match(await text(f), /2024-Q1, 2024-Q2/);
  assert.doesNotMatch(await text(f), /2024-Q1, 2024-Q1/);
  await no(f, '.hero, a');

  const firstUrl = institutionPath + '&period=YEAR&year=2022';
  const lastUrl = institutionPath + '&period=YEAR&year=2025';
  const annualSeries = {
    ...point,
    query: {
      cui: '100',
      reportType: 'EXECUTION_DETAILED',
      yearFrom: 2022,
      yearTo: 2025,
      metric: 'EXPENSE',
      frequency: 'YEAR',
      normalization: 'TOTAL',
    },
    meta: { linkScope: 'latest_returned_period', linkPeriod: '2025', fromLink: firstUrl },
    items: [
      { periodLabel: '2022', amount: '12' },
      { periodLabel: '2025', amount: '19' },
    ],
    link: lastUrl,
  };
  f = await show('get_budget_timeseries', annualSeries);
  assert.deepEqual(await f.locator('a').evaluateAll((nodes) => nodes.map((node) => node.href)), [
    firstUrl,
    lastUrl,
  ]);
  await send({ ...annualSeries, meta: { ...annualSeries.meta, fromLink: lastUrl } });
  await f.locator('a[href*="year=2022"]').waitFor({ state: 'detached' });
  assert.equal(await f.locator('a').count(), 1);
  assert.equal(await f.locator('a').getAttribute('href'), lastUrl);

  f = await show('get_budget_timeseries', {
    ...annualSeries,
    query: { ...annualSeries.query, yearTo: 2026 },
  });
  assert.equal(await f.locator('a').count(), 1);
  assert.equal(await f.locator('a').getAttribute('href'), lastUrl);
  f = await show('get_budget_timeseries', {
    ...annualSeries,
    meta: { ...annualSeries.meta, linkPeriod: '2024' },
  });
  await no(f, 'a');
  f = await show('get_budget_timeseries', {
    ...point,
    query: { ...point.query, frequency: 'QUARTER', period: undefined },
    items: [
      { periodLabel: '2024-Q1', amount: '25' },
      { periodLabel: '2024-Q2', amount: '30' },
    ],
    meta: {},
  });
  assert.match(await text(f), /mai multe trimestre/);
  await no(f, 'a');

  const side = { earliestEndMonth: 12, latestEndMonth: 12 };
  const change = {
    ok: true,
    kind: 'budget_comparison',
    query: { ...q, groupBy: 'economic', from: q, to: { ...q, year: 2025 }, order: 'absolute' },
    items: [
      {
        economicName: 'Test',
        economicCode: '23',
        fromRon: '0',
        toRon: '2',
        changeRon: '2',
        changePct: null,
      },
    ],
    meta: {
      from: side,
      to: side,
      reason: null,
      comparedGroups: 1,
      eligibleGroups: 1,
      matchedChangeRon: '2',
      unit: 'RON',
      inflationAdjusted: false,
    },
  };
  f = await show('compare_budget_lines', change);
  await key(f, '[data-sel]');
  assert.match(await text(f), /Procent nedefinit/);
  const unmatched = {
    ...change,
    items: [{ ...change.items[0], fromRon: '1000000000', toRon: '1000000002', changePct: '0.00' }],
    meta: {
      ...change.meta,
      toOnly: { count: 1, examples: [{ economicCode: '24', amountRon: '125000.25' }] },
    },
  };
  await send(unmatched);
  await f.locator('.unmatched').waitFor();
  const excluded = await f.locator('.unmatched b').innerText();
  assert.equal(excluded, '125.000,25 lei');
  await key(f, '[data-mode]');
  assert.equal(await f.locator('.unmatched b').innerText(), excluded);
  await send({
    ...change,
    meta: {
      ...change.meta,
      reason: 'different_cutoffs',
      to: { earliestEndMonth: 6, latestEndMonth: 6 },
    },
  });
  await wait(f, 'luni diferite');
  await no(f, '.hero');

  const row = (date, pct) => ({
    projectKey: 'demo',
    projectKeyVersion: 'project_key_v1',
    snapshotDate: date,
    physicalPercent: pct,
    financialPercent: '0',
  });
  const progress = {
    ok: true,
    kind: 'project_history',
    query: { key: 'demo', view: 'progress' },
    items: [row('2025-01-03', '60'), row('2025-03-30', '45')],
    meta: {
      reason: null,
      limitReached: false,
      observationsRead: 2,
      shown: 2,
      endpointObservations: 2,
      physicalChangePoints: '-15',
      financialChangePoints: '0',
    },
  };
  f = await show('get_pnrr_project_history', progress);
  assert.match(await text(f), /−15 p.p./);
  assert.equal(
    await f.locator('.scale span:nth-child(2)').evaluate((t) => t.offsetParent === t.parentElement),
    true
  );
  await send({
    ...progress,
    meta: { ...progress.meta, reason: 'history_limit', limitReached: true },
  });
  await wait(f, 'Istoric parțial');
  await no(f, '.progress-row');
  await send({
    ok: true,
    kind: 'project_history',
    query: { key: 'demo' },
    items: [
      {
        projectKey: 'demo',
        snapshotDate: '2025-03-30',
        physicalProgressRatio: 0.75,
        financialProgressRatio: null,
        receivedAmountRon: '1300.75',
        receivedEur: null,
        paidEur: '0',
        paymentCount: 0,
      },
    ],
  });
  await wait(f, 'Istoricul proiectului');
  await key(f, '.proof summary');
  assert.match(await text(f), /Primit 1\.300,75 RON · Plătit 0 EUR · Număr de plăți 0/);
  assert.match(await text(f), /75%/);
  await no(f, '.progress-row');

  const ref = {
    edge: { targetRaw: 'Art. 4', relation: 'modifica' },
    sourceAct: { actId: '2', displayCitation: 'B' },
  };
  const law = {
    ok: true,
    kind: 'legal_links',
    query: { actId: '1', direction: 'in', relation: ['modifica'] },
    meta: { next: null, hasPreviousPage: true },
    items: [ref, ref, { ...ref, sourceAct: null }],
  };
  f = await show('get_legal_act_links', law);
  assert.deepEqual(await f.locator('.law-count strong').allTextContents(), ['3', '1']);
  assert.match(await text(f), /Pe această pagină/);
  await key(f, '[data-sel]');
  assert.match(await text(f), /Art. 4/);
  assert.match(await text(f), /ID act sursă · 2/);
  assert.equal(
    await f.locator('.act.open ul li').count(),
    2,
    'separate mentions retain their positions'
  );
  const target = {
    relation: 'modifica',
    targetClass: 'act',
    targetActId: '20',
    resolution: 'unique',
    targetRaw: 'Act B',
  };
  await send({
    ...law,
    query: { actId: '1', direction: 'out' },
    items: [
      target,
      { ...target, resolution: 'ambiguous', targetActId: '30' },
      { ...target, targetClass: 'domestic' },
    ],
  });
  await wait(f, 'Trimiteri din act');
  assert.deepEqual(await f.locator('.law-count strong').allTextContents(), ['3', '1']);
  await key(f, '[data-sel]');
  assert.match(await text(f), /ID act vizat · 20/);
  await send({ ...law, items: [] });
  await wait(f, 'Nicio trimitere pe această pagină');
  await send({ ...law, items: [], meta: { known: false } });
  await wait(f, 'necunoscut');
  await no(f, '.law-count');
  await send({ ...law, kind: 'ranking' });
  await wait(f, 'Rezultatul nu poate fi afișat');
  await no(f, '.law-count');
  await page.evaluate(() => window.current.bridge.sendToolCancelled({ reason: 'test' }));
  await wait(f, 'Cererea a fost anulată');
  await page.evaluate(() => window.current.bridge.teardownResource({}));
  await no(f, '#root > *');
  assert.equal(calls.length, 6);
  assert.equal(links.length, 1);
  assert.deepEqual(errors, []);
  console.log('Nine SDK widgets passed, including refused, missing, delayed and partial results.');
} finally {
  await browser.close();
}
