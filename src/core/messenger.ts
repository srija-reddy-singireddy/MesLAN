import { randomInt, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fingerprint, type OwnKey } from './crypto';
import { type IncomingMessage, type KnownKey, LanNode, type Offer, parseAddress } from './node';
import { FileAttr, type FileEntry, mode } from './protocol';
import { Store } from './store';
import { treeSize } from './transfer';
import type { AppState, Attachment, Conversation, DeliveryStatus, Message, SearchHit, Settings } from './types';

const MAX_AUTO_IMAGE = 10 * 1024 * 1024;
const MAX_TEXT_BYTES = 16_000;
/** How long files can still be downloaded after the app has been restarted. */
const OFFER_MS = 7 * 24 * 60 * 60_000;

export interface MessengerOptions {
  dataDir: string;
  downloadDir: string;
  user: string;
  host: string;
  key: OwnKey;
  version: string;
  port?: number;
  bind?: string;
  broadcast?: boolean;
  extraAddresses?: string[];
  retryMs?: number;
}

interface Events {
  state: [];
  message: [Message];
  /** A new message from someone else, for notifications. */
  arrived: [Message, Conversation];
}

interface GroupInfo {
  id: string;
  name: string;
  /** Everyone, as [user, host] pairs. */
  members: [string, string][];
}

function readGroup(extension: unknown): GroupInfo | null {
  const g = (extension as { group?: Partial<GroupInfo> } | null)?.group;
  if (!g || typeof g.id !== 'string' || !/^[\w-]{8,64}$/.test(g.id) || typeof g.name !== 'string') return null;
  if (!Array.isArray(g.members) || g.members.length > 200) return null;
  const valid = g.members.every((m) => Array.isArray(m) && typeof m[0] === 'string' && typeof m[1] === 'string');
  return valid ? { id: g.id, name: g.name.trim().slice(0, 80) || 'Group', members: g.members } : null;
}

const kindOf = (attr: number): Attachment['kind'] =>
  mode(attr) === FileAttr.DIR ? 'dir' : mode(attr) === FileAttr.CLIPBOARD ? 'image' : 'file';

/** Everything the app does, without any interface. */
export class Messenger extends EventEmitter<Events> {
  readonly store: Store;
  private node!: LanNode;
  private settings: Settings;
  private readonly conversations: Map<string, Conversation>;
  /** Protocol names of group members, by peer id. */
  private readonly memberNames: Record<string, [string, string]>;
  private readonly downloads = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private networkError?: string;

  constructor(private readonly o: MessengerOptions) {
    super();
    this.store = new Store(o.dataDir);
    this.settings = {
      name: o.user,
      group: '',
      away: false,
      downloadDir: o.downloadDir,
      extraAddresses: o.extraAddresses ?? [],
      theme: 'system',
      notifications: true,
      readReceipts: true,
      ...this.store.readJson<Partial<Settings>>('settings', {}),
    };
    this.conversations = new Map(
      this.store.readJson<Conversation[]>('conversations', []).map((c) => [c.id, c]),
    );
    this.memberNames = this.store.readJson('members', {});
    // Whatever was in progress when the app closed did not finish.
    for (const m of this.store.all()) {
      let changed = false;
      for (const [id, status] of Object.entries(m.delivery ?? {})) {
        if (status === 'sending') (m.delivery![id] = 'failed'), (changed = true);
      }
      for (const a of m.attachments) {
        if (a.state === 'downloading') (a.state = 'failed'), (changed = true);
      }
      if (changed) this.store.save(m);
    }
  }

  async start(): Promise<void> {
    this.node = new LanNode({
      ...this.o,
      nick: this.settings.name,
      group: this.settings.group,
      away: this.settings.away,
      extraAddresses: this.settings.extraAddresses,
      knownKeys: this.store.readJson<Record<string, KnownKey>>('known-keys', {}),
    });
    this.node.on('peers', () => this.emit('state'));
    this.node.on('knownKeys', (keys) => this.store.writeJson('known-keys', keys));
    this.node.on('message', (m) => this.onMessage(m));
    this.node.on('delivery', (d) => this.setDelivery(d.packetNo, d.peerId, d.ok ? 'delivered' : 'failed'));
    this.node.on('read', (r) => this.setDelivery(r.packetNo, r.peerId, 'read'));
    this.node.on('error', (e) => console.error('Network:', e.message));
    for (const m of this.store.all()) {
      if (m.from !== 'me' || m.attachments.length === 0 || m.time < Date.now() - OFFER_MS) continue;
      this.node.offer(m.packetNo, this.offersOf(m), Object.keys(m.delivery ?? {}));
    }
    try {
      await this.node.start();
      this.networkError = undefined;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      this.networkError =
        code === 'EADDRINUSE'
          ? 'Port 2425 is already in use. Close IP Messenger or any other copy of MesLAN, then try again.'
          : `The network could not be opened (${code ?? (error as Error).message}).`;
    }
    this.emit('state');
  }

  async stop(): Promise<void> {
    for (const d of this.downloads.values()) d.controller.abort();
    await Promise.allSettled([...this.downloads.values()].map((d) => d.done));
    await this.node.stop();
    // Sends still waiting for an answer must not touch the history any more.
    this.node.removeAllListeners().on('error', () => {});
  }

  async retryNetwork(): Promise<void> {
    if (this.networkError) await this.start();
  }

  state(): AppState {
    return {
      me: { id: this.node.user, fingerprint: fingerprint(this.o.key.public), version: this.o.version },
      networkError: this.networkError,
      peers: [...this.node.peers.values()]
        .map(({ id, name, group, host, address, status, security, isMeslan }) => ({
          id, name, group, host, address, status, security, isMeslan,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      conversations: [...this.conversations.values()].sort((a, b) => b.lastTime - a.lastTime),
      settings: this.settings,
    };
  }

  messages(conversationId: string): Message[] {
    return this.store.list(conversationId);
  }

  search(query: string): SearchHit[] {
    const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return [];
    return this.store
      .all()
      .filter((m) => {
        const text = [m.text, m.fromName, ...m.attachments.map((a) => a.name)].join(' ').toLocaleLowerCase();
        return words.every((w) => text.includes(w));
      })
      .sort((a, b) => b.time - a.time)
      .slice(0, 100)
      .map((message) => ({ message, title: this.conversations.get(message.conversationId)?.title ?? '' }));
  }

  refresh(): void {
    this.node.refresh();
  }

  trust(peerId: string): void {
    this.node.trust(peerId);
  }

  updateSettings(change: Partial<Settings>): void {
    if (change.extraAddresses?.some((a) => !parseAddress(a))) throw new Error('That is not a valid address');
    this.settings = { ...this.settings, ...change };
    this.settings.name = this.settings.name.trim().slice(0, 60) || this.o.user;
    this.store.writeJson('settings', this.settings);
    this.node.setProfile({
      nick: this.settings.name,
      group: this.settings.group.trim().slice(0, 60),
      away: this.settings.away,
      extraAddresses: this.settings.extraAddresses,
    });
    this.emit('state');
  }

  // Conversations

  private saveConversations(): void {
    this.store.writeJson('conversations', [...this.conversations.values()]);
    this.emit('state');
  }

  private nameOf(peerId: string, c?: Conversation): string {
    return this.node.peers.get(peerId)?.name ?? c?.names[peerId] ?? peerId.split('@')[0]!;
  }

  openDirect(peerId: string): string {
    if (!this.conversations.has(peerId)) {
      const name = this.nameOf(peerId);
      this.conversations.set(peerId, {
        id: peerId, kind: 'direct', title: name, members: [peerId], names: { [peerId]: name }, unread: 0, lastTime: 0, preview: '',
      });
      this.saveConversations();
    }
    return peerId;
  }

  createGroup(title: string, members: string[]): string {
    const name = title.trim().slice(0, 80);
    const people = members.filter((id) => this.node.peers.has(id));
    if (!name) throw new Error('Give the group a name');
    if (people.length === 0) throw new Error('Choose at least one person');
    const id = `group:${randomUUID()}`;
    for (const p of people) {
      const peer = this.node.peers.get(p)!;
      this.memberNames[p] = [peer.user, peer.host];
    }
    this.store.writeJson('members', this.memberNames);
    this.conversations.set(id, {
      id, kind: 'group', title: name, members: people,
      names: Object.fromEntries(people.map((p) => [p, this.nameOf(p)])),
      unread: 0, lastTime: Date.now(), preview: '',
    });
    this.saveConversations();
    return id;
  }

  deleteConversation(id: string): void {
    this.conversations.delete(id);
    this.store.remove(id);
    this.saveConversations();
  }

  markRead(id: string): void {
    const c = this.conversations.get(id);
    if (!c || c.unread === 0) return;
    c.unread = 0;
    for (const m of this.store.list(id)) {
      if (m.readReceipt !== 'wanted') continue;
      if (this.settings.readReceipts) this.node.sendRead(m.from, m.packetNo);
      this.store.save({ ...m, readReceipt: 'sent' });
    }
    this.saveConversations();
  }

  private addMessage(m: Message, c: Conversation): void {
    this.store.save(m);
    c.lastTime = m.time;
    c.preview = m.text.replace(/\s+/g, ' ').slice(0, 120) || m.attachments.map((a) => (a.kind === 'image' ? 'Image' : a.name)).join(', ');
    this.emit('message', m);
    this.saveConversations();
  }

  // Sending

  async send(conversationId: string, text: string, paths: string[] = [], images: Uint8Array[] = []): Promise<Message> {
    const c = this.conversations.get(conversationId);
    if (!c) throw new Error('This conversation no longer exists');
    if (!text.trim() && paths.length === 0 && images.length === 0) throw new Error('Nothing to send');
    if (Buffer.byteLength(text) > MAX_TEXT_BYTES) throw new Error('The message is too long. Send it as a file instead.');
    if (paths.length + images.length > 50) throw new Error('Send at most 50 files at once. A folder counts as one.');

    const firstId = randomInt(1, 0x3fffffff);
    const now = Math.floor(Date.now() / 1000);
    const attachments: Attachment[] = [];
    for (const image of images) {
      const dir = join(this.o.dataDir, 'images');
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${randomUUID()}.png`);
      writeFileSync(path, image, { mode: 0o600 });
      attachments.push({
        id: randomUUID(), name: `image-${now}.png`, size: image.length, kind: 'image', path, state: 'done',
        fileId: firstId + attachments.length, mtime: now, attr: FileAttr.CLIPBOARD,
      });
    }
    for (const path of paths) {
      const info = await stat(path);
      if (!info.isFile() && !info.isDirectory()) throw new Error(`${basename(path)} cannot be sent`);
      const kind = info.isDirectory() ? 'dir' : 'file';
      attachments.push({
        id: randomUUID(), name: basename(path), size: await treeSize(path), kind, path, state: 'done',
        fileId: firstId + attachments.length, mtime: Math.floor(info.mtimeMs / 1000),
        attr: kind === 'dir' ? FileAttr.DIR : FileAttr.REGULAR,
      });
    }

    const packetNo = this.node.nextPacketNo();
    const message: Message = {
      id: `me:${packetNo}`, conversationId, packetNo, from: 'me', fromName: this.settings.name, text, time: Date.now(),
      encrypted: c.members.every((id) => this.node.peers.get(id)?.security !== 'none'),
      attachments,
      delivery: Object.fromEntries(c.members.map((id) => [id, 'sending' as const])),
    };
    this.addMessage(message, c);
    void this.transmit(message, c, c.members);
    return message;
  }

  /** Try again for everyone who has not received a message. */
  resend(conversationId: string, messageId: string): void {
    const c = this.conversations.get(conversationId);
    const old = this.store.get(conversationId, messageId);
    if (!c || !old?.delivery) return;
    const failed = Object.keys(old.delivery).filter((id) => old.delivery![id] === 'failed');
    if (failed.length === 0) return;
    const delivery = { ...old.delivery };
    for (const id of failed) delivery[id] = 'sending';
    const message = { ...old, delivery };
    this.store.save(message);
    this.emit('message', message);
    void this.transmit(message, c, failed);
  }

  private offersOf(m: Message): Offer[] {
    return m.attachments.map((a) => ({
      path: a.path!, kind: a.kind,
      entry: {
        fileId: a.fileId, name: a.name, size: a.size, mtime: a.mtime, attr: a.attr,
        ...(a.kind === 'image' ? { clipPos: m.text.length } : {}),
      },
    }));
  }

  private transmit(m: Message, c: Conversation, recipients: string[]): Promise<void> {
    let extension: object = {};
    if (c.kind === 'group') {
      const members = c.members.flatMap((id) => {
        const peer = this.node.peers.get(id);
        const known = peer ? ([peer.user, peer.host] as [string, string]) : this.memberNames[id];
        return known ? [known] : [];
      });
      const group: GroupInfo = {
        id: c.id.slice('group:'.length), name: c.title, members: [[this.node.user, this.node.host], ...members],
      };
      extension = { group };
    }
    return this.node.send(recipients, { packetNo: m.packetNo, text: m.text, files: this.offersOf(m), extension });
  }

  private setDelivery(packetNo: number, peerId: string, status: DeliveryStatus): void {
    const id = `me:${packetNo}`;
    for (const c of this.conversations.values()) {
      const m = this.store.get(c.id, id);
      const old = m?.delivery?.[peerId];
      // A read receipt can arrive before the delivery confirmation is processed.
      if (!m || !old || old === status || (old === 'read' && status !== 'read')) continue;
      const updated = { ...m, delivery: { ...m.delivery, [peerId]: status } };
      this.store.save(updated);
      this.emit('message', updated);
    }
  }

  // Receiving

  private onMessage(m: IncomingMessage): void {
    const c = this.conversationFor(m);
    const id = `${m.peer.id}:${m.packetNo}`;
    if (this.store.get(c.id, id)) return;
    const message: Message = {
      id, conversationId: c.id, packetNo: m.packetNo, from: m.peer.id, fromName: m.peer.name,
      text: m.text, time: Date.now(), encrypted: m.encrypted,
      attachments: m.files.map((f) => ({
        id: randomUUID(), name: f.name.slice(0, 255), size: f.size, kind: kindOf(f.attr), state: 'offered',
        fileId: f.fileId, mtime: f.mtime, attr: f.attr,
      })),
      ...(m.wantsReadReceipt ? { readReceipt: 'wanted' as const } : {}),
    };
    c.unread++;
    c.names[m.peer.id] = m.peer.name;
    if (c.kind === 'direct') c.title = m.peer.name;
    this.addMessage(message, c);
    this.emit('arrived', message, c);
    for (const a of message.attachments) {
      // Pictures pasted into a chat are shown right away, up to a sensible size.
      if (a.kind === 'image' && a.size > 0 && a.size <= MAX_AUTO_IMAGE) void this.download(c.id, id, a.id);
    }
  }

  private conversationFor(m: IncomingMessage): Conversation {
    const direct = () => this.conversations.get(this.openDirect(m.peer.id))!;
    const group = m.peer.security === 'encrypted' ? readGroup(m.extension) : null;
    if (!group) return direct();
    const isMe = ([user, host]: [string, string]) => user === this.node.user && host === this.node.host;
    const sentBy = group.members.some(([user, host]) => user === m.peer.user && host === m.peer.host);
    if (!sentBy || !group.members.some(isMe)) return direct();

    const id = `group:${group.id}`;
    const existing = this.conversations.get(id);
    // Someone outside a group cannot post to it, even if they know its id.
    if (existing) return existing.members.includes(m.peer.id) ? existing : direct();
    const names: Record<string, string> = {};
    for (const [user, host] of group.members.filter((g) => !isMe(g))) {
      const base = `${user.replace(/-<[0-9a-f]{16}>$/i, '')}@${host}`.toLowerCase();
      names[base] = this.nameOf(base);
      this.memberNames[base] = [user, host];
    }
    this.store.writeJson('members', this.memberNames);
    const created: Conversation = {
      id, kind: 'group', title: group.name, members: Object.keys(names), names, unread: 0, lastTime: Date.now(), preview: '',
    };
    this.conversations.set(id, created);
    return created;
  }

  download(conversationId: string, messageId: string, attachmentId: string): Promise<void> {
    const running = this.downloads.get(attachmentId);
    if (running) return running.done;
    const controller = new AbortController();
    const done = this.runDownload(conversationId, messageId, attachmentId, controller).finally(() =>
      this.downloads.delete(attachmentId),
    );
    this.downloads.set(attachmentId, { controller, done });
    return done;
  }

  private async runDownload(conversationId: string, messageId: string, attachmentId: string, controller: AbortController): Promise<void> {
    const find = () => {
      const m = this.store.get(conversationId, messageId);
      const a = m?.attachments.find((x) => x.id === attachmentId);
      return m && a ? { m, a } : null;
    };
    const update = (change: Partial<Attachment>, save = true) => {
      const found = find();
      if (!found) return;
      const m = {
        ...found.m,
        attachments: found.m.attachments.map((x) => (x.id === attachmentId ? { ...x, ...change } : x)),
      };
      if (save) this.store.save(m);
      this.emit('message', m);
    };

    const found = find();
    if (!found || found.m.from === 'me' || found.a.state === 'done') return;
    const { m, a } = found;
    update({ state: 'downloading', received: 0, error: undefined });
    const file: FileEntry = { fileId: a.fileId, name: a.name, size: a.size, mtime: a.mtime, attr: a.attr };
    const dir = a.kind === 'image' ? join(this.o.dataDir, 'images') : this.settings.downloadDir;
    let received = 0;
    let lastUpdate = 0;
    try {
      const path = await this.node.download(m.from, m.packetNo, file, dir, (bytes) => {
        received += bytes;
        if (Date.now() - lastUpdate < 200) return;
        lastUpdate = Date.now();
        update({ received }, false);
      }, controller.signal);
      update({ state: 'done', path, received, error: undefined });
    } catch (error) {
      if (controller.signal.aborted) update({ state: 'offered', received: undefined });
      else update({ state: 'failed', error: (error as Error).message });
    }
  }

  cancelDownload(attachmentId: string): void {
    this.downloads.get(attachmentId)?.controller.abort();
  }
}
