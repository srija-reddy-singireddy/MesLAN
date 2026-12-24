import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { newDir, newPort, removeDir } from './helpers/network';

interface Copy {
  app: ElectronApplication;
  page: Page;
  dir: string;
  port: number;
}

async function launch(name: string, other: number, port: number, extra: string[] = []): Promise<Copy> {
  const dir = newDir();
  // Settings prepared in advance, so the two copies can find each other on one computer.
  mkdirSync(join(dir, 'messenger'), { recursive: true });
  writeFileSync(
    join(dir, 'messenger', 'settings.json'),
    JSON.stringify({ name, extraAddresses: [`127.0.0.1:${other}`], downloadDir: join(dir, 'downloads'), notifications: false }),
  );
  // Chromium's sandbox is unavailable on many Linux CI machines.
  const args = [...(process.platform === 'linux' ? ['--no-sandbox'] : []), '.', `--data-dir=${dir}`, `--port=${port}`, ...extra];
  const app = await electron.launch({ args });
  const page = await app.firstWindow();
  // Shorter than the test limit, so a failure names the step that got stuck.
  page.setDefaultTimeout(10_000);
  return { app, page, dir, port };
}

let asha: Copy;
let ben: Copy;

beforeAll(async () => {
  const [a, b] = [newPort(), newPort()];
  asha = await launch('Asha', b, a);
  ben = await launch('Ben', a, b);
}, 120_000);

afterAll(async () => {
  for (const copy of [asha, ben]) {
    await copy?.app.close();
    if (copy) removeDir(copy.dir);
  }
});

const nav = (page: Page, name: string) => page.getByRole('navigation').getByRole('button', { name });

test('the page has no access to Node.js', async () => {
  expect(await asha.page.evaluate(() => typeof (globalThis as { require?: unknown }).require)).toBe('undefined');
  expect(await asha.page.evaluate(() => typeof (globalThis as { process?: unknown }).process)).toBe('undefined');
});

test('nothing is requested from the internet', async () => {
  const logDir = newDir();
  const log = join(logDir, 'network.json');
  const copy = await launch('Chen', newPort(), newPort(), [`--log-net-log=${log}`]);
  await new Promise((ok) => setTimeout(ok, 3000));
  await copy.app.close();
  const text = readFileSync(log, 'utf8');
  expect(text.length).toBeGreaterThan(1000);
  expect(text.match(/https?:\/\/[^"]+/g) ?? []).toEqual([]);
  removeDir(copy.dir);
  removeDir(logDir);
}, 60_000);

test('two people chat through the interface', async () => {
  await nav(asha.page, 'People').click();
  await asha.page.getByRole('button', { name: /^Ben/ }).click();
  await asha.page.getByText('Encrypted', { exact: true }).waitFor();
  const box = asha.page.getByLabel('Message', { exact: true });
  await box.fill('Hello <b>Ben</b> https://example.com/a?b=1.');
  await box.press('Enter');

  await ben.page.getByRole('complementary').getByRole('button', { name: /Asha/ }).click();
  const log = ben.page.getByRole('log');
  // Shown as typed: markup stays text, and only the address becomes a link.
  await log.getByText('Hello <b>Ben</b>').waitFor();
  expect(await log.getByRole('link').textContent()).toBe('https://example.com/a?b=1');
  await asha.page.getByRole('img', { name: /Seen|Delivered/ }).waitFor();
}, 30_000);

test('pasted pictures appear in the chat, and files can be downloaded', async () => {
  await asha.page.getByLabel('Message', { exact: true }).evaluate(async (box) => {
    const canvas = new OffscreenCanvas(40, 30);
    canvas.getContext('2d')!.fillRect(0, 0, 40, 30);
    const data = new DataTransfer();
    data.items.add(new File([await canvas.convertToBlob({ type: 'image/png' })], 'x.png', { type: 'image/png' }));
    box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await asha.page.getByAltText('Picture to send').waitFor();
  const path = join(asha.dir, 'report.txt');
  writeFileSync(path, 'quarterly numbers');
  await asha.app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, path);
  await asha.page.getByRole('button', { name: 'Attach files' }).click();
  await asha.page.getByText('report.txt').waitFor();
  await asha.page.getByRole('button', { name: 'Send' }).click();

  const picture = ben.page.getByAltText('Picture from Asha');
  await picture.waitFor();
  expect(await picture.evaluate(async (img: HTMLImageElement) => (await img.decode(), img.naturalWidth))).toBe(40);
  await ben.page.getByRole('button', { name: 'Download' }).click();
  await ben.page.getByRole('button', { name: 'Show' }).waitFor();
  const saved = join(ben.dir, 'downloads', 'report.txt');
  expect(existsSync(saved) && readFileSync(saved, 'utf8')).toBe('quarterly numbers');
}, 30_000);

test('groups, search and settings work', async () => {
  await asha.page.getByRole('button', { name: 'New group' }).click();
  await asha.page.getByLabel('Group name').fill('Lunch club');
  await asha.page.getByRole('checkbox', { name: /Ben/ }).check();
  await asha.page.getByRole('button', { name: 'Create group' }).click();
  await asha.page.getByRole('heading', { name: 'Lunch club' }).waitFor();
  await asha.page.getByLabel('Message', { exact: true }).fill('Pizza today?');
  await asha.page.getByRole('button', { name: 'Send' }).click();
  await ben.page.getByRole('complementary').getByRole('button', { name: /Lunch club/ }).click();
  await ben.page.getByRole('log').getByText('Pizza today?').waitFor();

  await ben.page.getByLabel('Search chats and messages').fill('hello ben');
  await ben.page.getByRole('complementary').getByRole('button', { name: /Hello <b>Ben/ }).click();
  await ben.page.getByRole('log').getByText('Hello <b>Ben</b>').waitFor();

  await nav(ben.page, 'Settings').click();
  await ben.page.getByLabel('IP address').fill('not an address');
  await ben.page.getByRole('button', { name: 'Add' }).click();
  await ben.page.getByText('That is not a valid address').waitFor();
  await ben.page.getByLabel('Theme').selectOption('dark');
  await ben.page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
}, 30_000);
