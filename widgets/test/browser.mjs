import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

/** Tests run against a Playwright installation provided by the caller. No packages downloaded. */
export async function launch(dependencyRoot, executablePath) {
  const { chromium } = createRequire(resolve(dependencyRoot ?? '.', 'package.json'))('playwright');
  return chromium.launch({
    executablePath,
    timeout: 20000,
    headless: true,
    args: ['--disable-background-networking', '--disable-sync', '--no-default-browser-check'],
  });
}
export function bridgeScript(entry) {
  return buildSync({
    stdin: { contents: entry, resolveDir: fileURLToPath(new URL('.', import.meta.url)) },
    format: 'iife',
    platform: 'browser',
    bundle: true,
    minify: true,
    write: false,
  }).outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
}
const script = bridgeScript(`
 import {connect} from './host.js';
 window.start=async payload=>{
  if(window.current)await window.current.bridge.close();
  window.current=await connect(document.querySelector('main'),{
   ...payload,call:payload.calls?window.hostCall:undefined,link:window.hostLink
  });
 };
`);
export const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; frame-src 'self' data: blob:; style-src 'unsafe-inline'; font-src data:; connect-src 'none'; img-src data:">`;
const doc = `<!doctype html><html lang="en"><head><meta charset="utf-8">${csp}<title>Widget tests</title><style>body{margin:0}iframe{display:block;border:0}</style></head>
<body><main></main><script>${script}</script></body></html>`;
export const result = (data) => ({
  structuredContent: data,
  content: [{ type: 'text', text: JSON.stringify(data) }],
  ...(!data.ok && { isError: true }),
});

export async function newHost(browser, cards, callback) {
  const page = await browser.newPage({
    viewport: { width: 980, height: 1120 },
    serviceWorkers: 'block',
  });
  const errors = [],
    links = [],
    calls = [];
  page.setDefaultTimeout(4500);
  page.on('pageerror', (err) => errors.push(err.message));
  await page.route('**/*', (route) => {
    errors.push('Unexpected request');
    return route.abort();
  });
  await page.exposeFunction('hostLink', (url) => {
    links.push(url);
    return {};
  });
  await page.exposeFunction('hostCall', async (name, args) => {
    calls.push({ name, args });
    return result((await callback?.(name, args)) ?? { ok: false, kind: 'error' });
  });
  await page.goto('data:text/html;base64,' + Buffer.from(doc).toString('base64'));
  async function show(
    name,
    data,
    { args, width = 560, theme = 'light', locale = 'ro-RO', allowCalls = true } = {}
  ) {
    const { html } = cards[name];
    await page.evaluate((payload) => window.start(payload), {
      width,
      html,
      result: result(data),
      locale,
      theme,
      calls: allowCalls,
      arguments: args ?? {},
    });
    const frame = page.frames().find((f) => f.parentFrame() === page.mainFrame());
    await frame.locator(data.ok ? '.card' : '.widget-status').waitFor();
    await frame.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))
    );
    return frame;
  }
  return { page, show, errors, links, calls };
}
