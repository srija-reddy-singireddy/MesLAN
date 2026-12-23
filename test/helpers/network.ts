import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, loadPrivateKey, type OwnKey } from '../../src/core/crypto';
import { Messenger, type MessengerOptions } from '../../src/core/messenger';

let nextPort = 20_000 + Math.floor(Math.random() * 20_000);
export const newPort = () => nextPort++;
export const newKey = (): OwnKey => loadPrivateKey(generatePrivateKey());

export function newDir(): string {
  return mkdtempSync(join(tmpdir(), 'meslan-test-'));
}
export const removeDir = (dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 5 });

export async function until<T>(check: () => T | undefined | null | false, what: string, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((ok) => setTimeout(ok, 10));
  }
}

export interface Member {
  app: Messenger;
  id: string;
  port: number;
  dir: string;
  options: MessengerOptions;
}

/** Start several copies of the app on this computer, each knowing the others' addresses. */
export async function startAll(names: string[], change: Partial<MessengerOptions> = {}): Promise<Member[]> {
  const ports = names.map(newPort);
  const members = names.map((name, i): Member => {
    const dir = newDir();
    const options: MessengerOptions = {
      dataDir: join(dir, 'data'), downloadDir: join(dir, 'downloads'), user: name, host: `${name}-pc`, key: newKey(),
      version: 'test', port: ports[i]!, bind: '127.0.0.1', broadcast: false, retryMs: 300,
      extraAddresses: ports.filter((p) => p !== ports[i]).map((p) => `127.0.0.1:${p}`),
      ...change,
    };
    return { app: new Messenger(options), id: `${name}@${name}-pc`.toLowerCase(), port: ports[i]!, dir, options };
  });
  for (const m of members) await m.app.start();
  for (const m of members) {
    await until(() => m.app.state().peers.length >= names.length - 1, `${m.id} to find everyone`);
  }
  return members;
}

export async function stopAll(members: Member[]): Promise<void> {
  for (const m of members) {
    await m.app.stop();
    removeDir(m.dir);
  }
}
