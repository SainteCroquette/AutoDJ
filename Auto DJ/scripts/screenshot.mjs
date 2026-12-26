#!/usr/bin/env node
// Headless smoke test of the real page: loads it, runs the demo, hovers the
// chart, switches the arc, screenshots light + dark, fails on console errors.
// Needs a running server (npm start) and Playwright available:
//   PW_CORE=/path/to/playwright-core/index.mjs CHROME=/path/to/chrome node scripts/screenshot.mjs
// (falls back to `import('playwright-core')` / `import('playwright')`).
const url = process.env.URL ?? 'http://127.0.0.1:8000/'; // npm start first
const out = process.env.OUT ?? '/tmp/playlist-flow-shots';
const load = async () => {
  for (const m of [process.env.PW_CORE, 'playwright-core', 'playwright'].filter(Boolean)) {
    try { return await import(m); } catch { /* next */ }
  }
  throw new Error('Playwright not found: set PW_CORE to playwright-core/index.mjs');
};
const { chromium } = await load();
const { mkdirSync } = await import('node:fs');
mkdirSync(out, { recursive: true });
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
const errors = [];
for (const scheme of ['light', 'dark']) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 }, colorScheme: scheme });
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`[${scheme}] ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`[${scheme}] PAGEERROR ${e.message}`));
  await page.goto(url);
  await page.click('#btn-demo');
  await page.waitForSelector('#results:not([hidden])');
  const box = await page.locator('#chart svg').boundingBox();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
  await page.screenshot({ path: `${out}/${scheme}-full.png`, fullPage: true });
  await page.selectOption('select[name=arc]', 'ramp');
  await page.waitForTimeout(250);
  console.log(`[${scheme}] sets:`, await page.locator('.set h4').allTextContents());
  await page.close();
}
await browser.close();
console.log(`screenshots in ${out}`);
if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
