import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Message } from './types';

/**
 * Keeps everything in one folder: small JSON files for settings, and one
 * append-only file of messages per conversation. A changed message is appended
 * again, and the last copy wins, so a crash can lose at most the final line.
 */
export class Store {
  private readonly messages = new Map<string, Map<string, Message>>();

  constructor(readonly dir: string) {
    const history = join(dir, 'history');
    mkdirSync(history, { recursive: true, mode: 0o700 });
    for (const file of readdirSync(history)) {
      if (!file.endsWith('.jsonl')) continue;
      const lines = readFileSync(join(history, file), 'utf8').split('\n');
      const found: Message[] = [];
      for (const line of lines) {
        if (!line) continue;
        try {
          found.push(JSON.parse(line) as Message);
        } catch {
          // A line cut short by a crash.
        }
      }
      for (const m of found) this.of(m.conversationId).set(m.id, m);
      const first = found[0];
      if (!first) continue;
      const kept = this.of(first.conversationId);
      // Rewrite files that have collected many outdated copies, or a broken last line.
      if (found.length > kept.size * 2 || lines.at(-1) !== '') this.rewrite(first.conversationId);
    }
  }

  private of(conversationId: string): Map<string, Message> {
    let found = this.messages.get(conversationId);
    if (!found) this.messages.set(conversationId, (found = new Map()));
    return found;
  }

  private fileOf(conversationId: string): string {
    const name = createHash('sha256').update(conversationId).digest('hex').slice(0, 32);
    return join(this.dir, 'history', `${name}.jsonl`);
  }

  private rewrite(conversationId: string): void {
    const text = this.list(conversationId).map((m) => `${JSON.stringify(m)}\n`).join('');
    this.replace(this.fileOf(conversationId), text);
  }

  private replace(path: string, text: string): void {
    writeFileSync(`${path}.new`, text, { mode: 0o600 });
    renameSync(`${path}.new`, path);
  }

  save(message: Message): void {
    this.of(message.conversationId).set(message.id, message);
    appendFileSync(this.fileOf(message.conversationId), `${JSON.stringify(message)}\n`, { mode: 0o600 });
  }

  get(conversationId: string, id: string): Message | undefined {
    return this.messages.get(conversationId)?.get(id);
  }

  list(conversationId: string): Message[] {
    return [...(this.messages.get(conversationId)?.values() ?? [])];
  }

  all(): Message[] {
    return [...this.messages.values()].flatMap((m) => [...m.values()]);
  }

  remove(conversationId: string): void {
    this.messages.delete(conversationId);
    rmSync(this.fileOf(conversationId), { force: true });
  }

  readJson<T>(name: string, fallback: T): T {
    const path = join(this.dir, `${name}.json`);
    if (!existsSync(path)) return fallback;
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as T;
    } catch {
      return fallback;
    }
  }

  writeJson(name: string, value: unknown): void {
    this.replace(join(this.dir, `${name}.json`), JSON.stringify(value, null, 2));
  }
}
