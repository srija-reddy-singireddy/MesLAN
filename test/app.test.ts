import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import { afterAll, beforeAll, expect, test } from 'vitest';

let app: ElectronApplication;
let page: Page;

beforeAll(async () => {
  // Chromium's sandbox is unavailable on many Linux CI machines.
  const args = process.platform === 'linux' ? ['--no-sandbox', '.'] : ['.'];
  app = await electron.launch({ args });
  page = await app.firstWindow();
}, 120_000);

afterAll(() => app?.close());

test('opens a window showing the app', async () => {
  await page.getByRole('heading', { name: 'MesLAN' }).waitFor();
  expect(await page.title()).toBe('MesLAN');
});

test('the page has no access to Node.js', async () => {
  expect(await page.evaluate(() => typeof (globalThis as { require?: unknown }).require)).toBe('undefined');
  expect(await page.evaluate(() => typeof (globalThis as { process?: unknown }).process)).toBe('undefined');
});
