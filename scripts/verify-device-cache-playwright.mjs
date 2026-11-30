/**
 * Real Firefox/WebKit browser matrix for the same non-sensitive IndexedDB
 * fixture used by the Chromium CDP acceptance job.
 *
 * No account, secret, remote site, cookies or client tokens. Only an ephemeral
 * localhost HTTP fixture is permitted. Playwright is installed in an isolated,
 * version-pinned CI directory, not bundled into the Atlas runtime.
 */
import { pathToFileURL } from 'node:url';

const url = process.argv[2];
const modulePath = process.env.ATLAS_PLAYWRIGHT_MODULE;
if (!/^http:\/\/127\.0\.0\.1:\d+\/device-cache-matrix\.html$/.test(url ?? '') ||
    typeof modulePath !== 'string' ||
    !/^\/[^\u0000-\u001f]+\/node_modules\/playwright\/index\.mjs$/.test(modulePath)) {
  throw new Error('Expected a loopback fixture URL and absolute isolated Playwright module path');
}
const { firefox, webkit } = await import(pathToFileURL(modulePath).href);
const cases = [
  { name: 'firefox-desktop', engine: firefox, context: { viewport: { width: 1280, height: 800 } } },
  { name: 'webkit-desktop', engine: webkit, context: { viewport: { width: 1280, height: 800 } } },
  // Mobile WebKit emulation is useful coverage, NOT an actual iOS Safari device.
  { name: 'webkit-mobile-emulation', engine: webkit,
    context: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 } },
];
for (const item of cases) {
  let browser;
  try {
    browser = await item.engine.launch({ headless: true });
    const context = await browser.newContext(item.context);
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'load', timeout: 15_000 });
    await page.waitForFunction(
      () => document.body?.dataset?.result === 'PASS' || document.body?.dataset?.result === 'FAIL',
      undefined, { timeout: 30_000, polling: 100 },
    );
    const status = await page.locator('body').getAttribute('data-result');
    const message = (await page.locator('#result').textContent())?.trim() ?? '';
    if (status !== 'PASS' || !/^PASS: \d+ real-browser IndexedDB and cross-context assertions$/.test(message))
      throw new Error(item.name + ': ' + message.slice(0, 200));
    process.stdout.write(item.name + ' ' + message + '\n');
    await context.close();
  } finally {
    await browser?.close();
  }
}
