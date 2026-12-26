import { readFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';

import { checkPurchasePage, purchaseSample } from './purchase-indexing.js';

const [, , target, mode, version] = process.argv;
if (
  (target !== 'dev' && target !== 'prod') ||
  version === undefined ||
  !/^[a-f0-9]{40}$/u.test(version)
) {
  throw new Error('Specify dev or prod, closed or selective and the expected client revision');
}
const dev = target === 'dev';
const origin = dev ? 'https://dev.transparenta.eu' : 'https://transparenta.eu';
const cases = purchaseSample(readFileSync(0, 'utf8'), mode ?? '', target);
let passed = 0;
for (const { path, open } of cases) {
  for (const en of [false, true]) {
    try {
      const response = await fetch(origin + path + (en ? '?lang=en' : ''), {
        headers: { accept: 'text/html' },
        signal: AbortSignal.timeout(20_000),
        redirect: 'error',
      });
      if (response.headers.get('content-type')?.includes('text/html') !== true)
        throw new Error('content');
      checkPurchasePage({
        html: await response.text(),
        status: response.status,
        robots: response.headers.get('x-robots-tag') ?? '',
        dev,
        version,
        path,
        open,
        en,
      });
      passed++;
    } catch (error) {
      const label =
        error instanceof Error &&
        /^(?:content|page|version|language|head|header|robots|links|canonical|alternates)$/u.test(
          error.message
        )
          ? error.message
          : 'request';
      console.error('Failed', en ? 'en' : 'ro', open ? 'OPEN' : 'CLOSED', label);
      process.exitCode = 1;
    }
    await pause(dev ? 350 : 1000);
  }
}
console.log(target, mode, version, `${String(passed)}/${String(cases.length * 2)}`, 'pages passed');
