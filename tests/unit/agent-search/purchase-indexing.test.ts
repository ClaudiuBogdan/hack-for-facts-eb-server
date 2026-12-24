import { describe, expect, it } from 'vitest';

import {
  checkPurchasePage,
  purchaseSample,
} from '../../../scripts/agent-search/purchase-indexing.js';

const a = 'a'.repeat(64);
const b = 'b'.repeat(64);
const path = '/procurement/direct-acquisitions/' + a;
const base = 'https://transparenta.eu' + path;
const version = 'f'.repeat(40);
const meta = '<meta name="robots" content="noindex,follow"/>';
const links = ['ro', 'en', 'x-default']
  .map(
    (lang) =>
      '<link rel="alternate" hreflang="' +
      lang +
      '" href="' +
      base +
      (lang === 'en' ? '?lang=en' : '') +
      '"/>'
  )
  .join('');
const page = (tags: string, en = false) =>
  '<html lang="' +
  (en ? 'en' : 'ro') +
  '"><head>' +
  tags +
  '</head><body><h1>Test</h1><script>{"VITE_APP_VERSION":"' +
  version +
  '"}</script></body></html>';
const closed = {
  html: page(meta),
  status: 200,
  robots: 'noindex, follow, bingbot: noarchive',
  dev: false,
  version,
  path,
  open: false,
  en: false,
};
const open = {
  ...closed,
  open: true,
  robots: 'bingbot: noarchive',
  html: page(links + '<link rel="canonical" href="' + base + '"/>'),
};

describe('purchase indexing checks', () => {
  it('requires distinct examples for both outcomes when selective', () => {
    expect(purchaseSample('OPEN ' + a + '\nCLOSED ' + b, 'selective', 'dev')).toHaveLength(2);
    expect(purchaseSample('CLOSED ' + b, 'closed', 'dev')).toHaveLength(1);
    for (const bad of [
      '',
      'OPEN ' + a,
      'CLOSED ' + a,
      'CLOSED ' + a + '\nOPEN ' + a,
      'OPEN ../test',
    ]) {
      expect(() => purchaseSample(bad, 'selective', 'dev')).toThrow();
    }
  });

  it('limits production to ten requests across both languages', () => {
    const rows = Array.from('abcdef', (char) => 'CLOSED ' + char.repeat(64));
    expect(purchaseSample(rows.slice(0, 5).join('\n'), 'closed', 'prod')).toHaveLength(5);
    expect(() => purchaseSample(rows.join('\n'), 'closed', 'prod')).toThrow('coverage');
    expect(purchaseSample(rows.join('\n'), 'closed', 'dev')).toHaveLength(6);
  });

  it('requires the page and its headers to agree and keeps dev excluded', () => {
    checkPurchasePage(closed);
    checkPurchasePage({ ...closed, dev: true, robots: 'noindex, nofollow, bingbot: noarchive' });
    checkPurchasePage({ ...closed, dev: true, robots: 'noindex, follow, noindex, nofollow' });
    expect(() => {
      checkPurchasePage({ ...closed, dev: true });
    }).toThrow('header');
    expect(() => {
      checkPurchasePage({ ...closed, robots: 'noindex, follow, nofollow' });
    }).toThrow('header');
    checkPurchasePage(open);
    const devPage = {
      ...open,
      dev: true,
      html: open.html.replaceAll('https://transparenta.eu', 'https://dev.transparenta.eu'),
    };
    checkPurchasePage({ ...devPage, robots: 'noindex, nofollow' });
    expect(() => {
      checkPurchasePage(devPage);
    }).toThrow('header');
    expect(() => {
      checkPurchasePage({ ...open, dev: true, robots: 'noindex, nofollow' });
    }).toThrow('canonical');
    checkPurchasePage({
      ...open,
      en: true,
      html: page(links + '<link rel="canonical" href="' + base + '?lang=en"/>', true),
    });
    for (const changed of [
      { status: 503 },
      { version: 'unknown' },
      { robots: '' },
      { html: page('') },
      { html: page(meta + links) },
      { en: true },
    ]) {
      expect(() => {
        checkPurchasePage({ ...closed, ...changed });
      }).toThrow();
    }
    for (const changed of [
      { dev: true },
      { robots: 'noindex' },
      { robots: 'googlebot: nofollow' },
      { html: page(links) },
      { html: open.html.replace('</head>', meta + '</head>') },
      { html: open.html.replace('x-default', 'fr') },
    ]) {
      expect(() => {
        checkPurchasePage({ ...open, ...changed });
      }).toThrow();
    }
  });
});
