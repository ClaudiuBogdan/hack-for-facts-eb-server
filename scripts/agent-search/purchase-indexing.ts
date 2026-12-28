import { checkLanguages, requireCheck } from './checks.js';

export function purchaseSample(input: string, mode: string, target: 'dev' | 'prod') {
  requireCheck(mode === 'closed' || mode === 'selective', 'mode');
  const seen = new Set<string>();
  const cases = input
    .trim()
    .split(/\r?\n/u)
    .map((line) => {
      const [label, id] = line.split(' ');
      requireCheck(
        /^(?:OPEN|CLOSED) [a-f0-9]{64}$/u.test(line) && id !== undefined && !seen.has(id),
        'sample'
      );
      seen.add(id);
      return { open: label === 'OPEN', path: '/procurement/direct-acquisitions/' + id };
    });
  requireCheck(
    cases.length <= (target === 'prod' ? 5 : 20) &&
      cases.some((c) => !c.open) &&
      cases.some((c) => c.open) === (mode === 'selective'),
    'coverage'
  );
  return cases;
}

export function checkPurchasePage(page: {
  html: string;
  status: number;
  robots: string;
  dev: boolean;
  version: string;
  path: string;
  open: boolean;
  en: boolean;
}) {
  const { html, status, robots, dev, version, path, open, en } = page;
  requireCheck(status === 200 && /<h1\b/iu.test(html), 'page');
  requireCheck(html.includes('"VITE_APP_VERSION":"' + version + '"'), 'version');
  requireCheck(html.includes('<html lang="' + (en ? 'en' : 'ro') + '"'), 'language');
  const head = html.split('</head>')[0] ?? '';
  requireCheck(html.includes('</head>'), 'head');
  const metas = Array.from(head.matchAll(/<meta\b[^>]*>/giu), (match) => match[0]).filter((tag) =>
    /\bname="(?:robots|googlebot)"/iu.test(tag)
  );
  const directives = robots
    .toLowerCase()
    .split(',')
    .map((part) => part.trim());
  const blocked = /\b(?:noindex|none)\b/iu;
  const noFollow = /\bnofollow\b/iu.test(robots);
  if (dev) {
    // A closed route can add its own follow directive alongside the site's exclusion.
    requireCheck(
      directives.includes('noindex') &&
        directives.includes('nofollow') &&
        !directives.includes('index') &&
        (!open || !directives.includes('follow')),
      'header'
    );
  } else if (!open) {
    requireCheck(
      directives.includes('noindex') &&
        directives.includes('follow') &&
        !directives.includes('index') &&
        !noFollow,
      'header'
    );
  } else {
    requireCheck(!blocked.test(robots) && !noFollow, 'header');
  }
  if (open) {
    requireCheck(
      metas.every((tag) => !blocked.test(tag) && !/\bnofollow\b/iu.test(tag)),
      'robots'
    );
    const origin = dev ? 'https://dev.transparenta.eu' : 'https://transparenta.eu';
    checkLanguages(head, origin + path, en);
  } else {
    requireCheck(
      metas.length === 1 &&
        metas[0]?.includes('name="robots"') === true &&
        /content="noindex,\s*follow"/iu.test(metas[0]),
      'robots'
    );
    requireCheck(!/<link\b[^>]*\b(?:rel="canonical"|hreflang=)/iu.test(head), 'links');
  }
}
