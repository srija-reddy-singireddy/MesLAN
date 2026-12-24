import { randomBytes } from 'node:crypto';
import { createSocket, type RemoteInfo, type Socket as UdpSocket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  decodePublicKey,
  decryptBody,
  encodePublicKey,
  encryptBody,
  FILE_CAPA,
  fileCipher,
  fingerprint,
  isUsableKey,
  OWN_CAPA,
  type OwnKey,
  type PublicKey,
  splitUser,
} from './crypto';
import {
  cleanName,
  Cmd,
  decodeEntryDetails,
  decodeFileList,
  decodePacket,
  DEFAULT_PORT,
  encodeEntry,
  encodeFileList,
  encodePacket,
  FileAttr,
  type FileEntry,
  has,
  joinSections,
  MAX_PACKET,
  mode,
  Opt,
  type Packet,
  splitSections,
} from './protocol';
import { receive, sendRawFile, sendTree } from './transfer';

const CAPABILITIES =
  Opt.FILEATTACH | Opt.CLIPBOARD | Opt.ENCRYPT | Opt.ENCEXTMSG | Opt.CAPUTF8 | Opt.CAPFILEENC;
const REFRESH_MS = 3 * 60_000;
const FORGET_MS = 7 * 60_000;
const SOCKET_TIMEOUT_MS = 30_000;
const MAX_CONNECTIONS = 32;

export interface Peer {
  id: string;
  /** Protocol names, needed to address the peer. */
  user: string;
  host: string;
  name: string;
  group: string;
  address: string;
  port: number;
  status: 'online' | 'away' | 'offline';
  /** 'changed': the name is known, but with a different key than before. */
  security: 'encrypted' | 'none' | 'changed';
  isMeslan: boolean;
  options: number;
  lastSeen: number;
}

export interface KnownKey extends PublicKey {
  print: string;
}

export interface Offer {
  path: string;
  kind: 'file' | 'dir' | 'image';
  entry: FileEntry;
}

export interface IncomingMessage {
  peer: Peer;
  packetNo: number;
  text: string;
  files: FileEntry[];
  /** Data only MesLAN understands. Present only on encrypted, signed messages. */
  extension?: unknown;
  encrypted: boolean;
  wantsReadReceipt: boolean;
  automatic: boolean;
}

export interface NodeOptions {
  port?: number;
  /** Address to listen on. Defaults to every network. */
  bind?: string;
  broadcast?: boolean;
  /** Extra "address" or "address:port" entries to announce to. */
  extraAddresses?: string[];
  user: string;
  host: string;
  nick: string;
  group: string;
  away?: boolean;
  key: OwnKey;
  /** Remembered keys, by the peer's name without its fingerprint. */
  knownKeys?: Record<string, KnownKey>;
  version: string;
  retryMs?: number;
}

interface Events {
  peers: [];
  message: [IncomingMessage];
  delivery: [{ packetNo: number; peerId: string; ok: boolean }];
  read: [{ packetNo: number; peerId: string }];
  knownKeys: [Record<string, KnownKey>];
  error: [Error];
}

const RETRIES = 4;
const baseIdOf = (user: string, host: string) => `${splitUser(user).name}@${host}`.toLowerCase();

export function parseAddress(text: string): { address: string; port: number } | null {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?$/.exec(text.trim());
  if (!m || m[1]!.split('.').some((n) => Number(n) > 255)) return null;
  const port = m[2] ? Number(m[2]) : DEFAULT_PORT;
  return port > 0 && port < 65536 ? { address: m[1]!, port } : null;
}

export class LanNode extends EventEmitter<Events> {
  readonly peers = new Map<string, Peer>();
  readonly user: string;
  readonly host: string;
  private readonly port: number;
  private udp?: UdpSocket;
  private tcp?: Server;
  private refreshTimer?: NodeJS.Timeout;
  private packetNo = Math.floor(Date.now() / 1000);
  private readonly pending = new Map<string, () => void>();
  private readonly keyWaiters = new Map<string, Set<(key: PublicKey | null) => void>>();
  private readonly sessionKeys = new Map<string, PublicKey>();
  private readonly offers = new Map<number, { files: Map<number, Offer>; recipients: Set<string> }>();
  private readonly seen = new Set<string>();
  private readonly seenRequests = new Set<string>();
  private readonly sockets = new Set<Socket>();
  private readonly downloadQueues = new Map<string, Promise<unknown>>();
  readonly knownKeys: Record<string, KnownKey>;

  constructor(private readonly o: NodeOptions) {
    super();
    this.port = o.port ?? DEFAULT_PORT;
    this.user = `${cleanName(o.user) || 'user'}-<${fingerprint(o.key.public)}>`;
    this.host = cleanName(o.host) || 'computer';
    this.knownKeys = o.knownKeys ?? {};
  }

  async start(): Promise<void> {
    const udp = createSocket({ type: 'udp4' });
    const tcp = createServer({ allowHalfOpen: true }, (socket) => void this.onConnection(socket));
    tcp.maxConnections = MAX_CONNECTIONS;
    try {
      await new Promise<void>((ok, fail) => {
        udp.once('error', fail);
        udp.bind({ port: this.port, address: this.o.bind, exclusive: true }, ok);
      });
      await new Promise<void>((ok, fail) => {
        tcp.once('error', fail);
        tcp.listen({ port: this.port, host: this.o.bind ?? '0.0.0.0', exclusive: true }, ok);
      });
    } catch (error) {
      udp.close();
      tcp.close();
      throw error;
    }
    udp.setBroadcast(true);
    // The default limit on some systems is smaller than our largest packet.
    udp.setSendBufferSize(256 * 1024);
    udp.on('error', (e) => this.emit('error', e));
    tcp.on('error', (e) => this.emit('error', e));
    udp.on('message', (data, from) => {
      void this.onPacket(data, from).catch((e: Error) => this.emit('error', e));
    });
    this.udp = udp;
    this.tcp = tcp;
    this.announce(Cmd.BR_ENTRY);
    this.refreshTimer = setInterval(() => this.refresh(), REFRESH_MS);
  }

  async stop(): Promise<void> {
    clearInterval(this.refreshTimer);
    if (!this.udp) return;
    await Promise.all(this.targets().map((t) => this.transmit(this.entryPacket(Cmd.BR_EXIT), t.address, t.port)));
    for (const socket of this.sockets) socket.destroy();
    this.udp.close();
    this.tcp?.close();
    this.udp = undefined;
  }

  /** Look for people again, and mark those who have gone quiet as offline. */
  refresh(): void {
    const limit = Date.now() - FORGET_MS;
    for (const peer of this.peers.values()) {
      if (peer.lastSeen < limit) peer.status = 'offline';
    }
    this.emit('peers');
    this.announce(Cmd.BR_ENTRY);
  }

  setProfile(p: { nick: string; group: string; away: boolean; extraAddresses: string[] }): void {
    Object.assign(this.o, p);
    this.announce(Cmd.BR_ABSENCE);
    this.announce(Cmd.BR_ENTRY);
  }

  /** Accept a peer's new key after the user has checked it is really them. */
  trust(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (peer?.security !== 'changed') return;
    const base = baseIdOf(peer.user, peer.host);
    const key = this.sessionKeys.get(peer.id);
    const print = splitUser(peer.user).print;
    if (key && print) this.knownKeys[base] = { ...key, print };
    else delete this.knownKeys[base];
    this.emit('knownKeys', this.knownKeys);
    this.peers.delete(peerId);
    this.peers.delete(base);
    this.sessionKeys.delete(peerId);
    this.sessionKeys.delete(base);
    this.touch(peer.user, peer.host, peer.address, peer.port, { ...peer });
    this.emit('peers');
  }

  // Sending

  nextPacketNo(): number {
    this.packetNo = Math.max(this.packetNo + 1, Math.floor(Date.now() / 1000));
    return this.packetNo;
  }

  private async transmit(data: Buffer, address: string, port: number): Promise<void> {
    await new Promise<void>((ok) => {
      if (!this.udp) return ok();
      // An unreachable network is normal on a laptop; delivery checks catch the rest.
      this.udp.send(data, port, address, () => ok());
    });
  }

  private command(peer: { address: string; port: number; options: number }, command: number, body: string, packetNo = this.nextPacketNo()) {
    const utf8 = has(peer.options, Opt.CAPUTF8) ? Opt.UTF8 : 0;
    const packet = encodePacket({ packetNo, user: this.user, host: this.host, command: command | utf8, sections: [body] });
    return this.transmit(packet, peer.address, peer.port);
  }

  private entryPacket(command: number): Buffer {
    const flags = CAPABILITIES | (this.o.away ? Opt.ABSENCE : 0);
    const nick = this.o.away ? `${this.o.nick}[Away]` : this.o.nick;
    return encodeEntry(
      { packetNo: this.nextPacketNo(), user: this.user, host: this.host, command: command | flags },
      nick,
      this.o.group,
      ['ML:1'],
    );
  }

  private targets(): { address: string; port: number }[] {
    const out = new Map<string, { address: string; port: number }>();
    const add = (address: string, port: number) => out.set(`${address}:${port}`, { address, port });
    if (this.o.broadcast !== false) {
      add('255.255.255.255', this.port);
      for (const net of Object.values(networkInterfaces()).flat()) {
        if (net?.family !== 'IPv4' || net.internal) continue;
        const mask = net.netmask.split('.').map(Number);
        add(net.address.split('.').map((n, i) => Number(n) | (~mask[i]! & 255)).join('.'), this.port);
      }
    }
    for (const text of this.o.extraAddresses ?? []) {
      const target = parseAddress(text);
      if (target) add(target.address, target.port);
    }
    return [...out.values()];
  }

  private announce(command: number): void {
    const packet = this.entryPacket(command);
    const targets = new Map(this.targets().map((t) => [`${t.address}:${t.port}`, t]));
    // Broadcasts can be lost or blocked, so tell the people we know directly too.
    if (command === Cmd.BR_ABSENCE) {
      for (const p of this.peers.values()) {
        if (p.status !== 'offline') targets.set(`${p.address}:${p.port}`, p);
      }
    }
    for (const t of targets.values()) void this.transmit(packet, t.address, t.port);
  }

  /** Get a peer's public key, asking for it if it is not known yet. */
  private async keyOf(peer: Peer): Promise<PublicKey | null> {
    const print = splitUser(peer.user).print;
    if (!print) return null;
    const known = this.knownKeys[baseIdOf(peer.user, peer.host)];
    if (known?.print === print) return known;
    const session = this.sessionKeys.get(peer.id);
    if (session) return session;
    for (let i = 0; i < 3; i++) {
      const answer = new Promise<PublicKey | null>((resolve) => {
        const waiters = this.keyWaiters.get(peer.id) ?? new Set();
        this.keyWaiters.set(peer.id, waiters.add(resolve));
        setTimeout(() => {
          waiters.delete(resolve);
          resolve(null);
        }, this.o.retryMs ?? 1000);
      });
      void this.command(peer, Cmd.GETPUBKEY | Opt.AUTORET, OWN_CAPA.toString(16));
      const key = await answer;
      if (key) return key;
    }
    return null;
  }

  /** Let these people download these files, by the number of the message that offered them. */
  offer(packetNo: number, files: Offer[], recipients: string[]): void {
    this.offers.set(packetNo, {
      files: new Map(files.map((f) => [f.entry.fileId, f])),
      recipients: new Set([...recipients, ...(this.offers.get(packetNo)?.recipients ?? [])]),
    });
  }

  /**
   * Send a message to one or more people. Resolves once every copy has been
   * confirmed or given up on; 'delivery' events report each result.
   */
  async send(peerIds: string[], m: { packetNo: number; text: string; files?: Offer[]; extension?: object }): Promise<void> {
    const files = m.files ?? [];
    if (files.length > 0) this.offer(m.packetNo, files, peerIds);
    await Promise.all(
      peerIds.map(async (peerId) => {
        const peer = this.peers.get(peerId);
        let ok = false;
        try {
          ok = !!peer && peer.security !== 'changed' && (await this.sendTo(peer, m, files, peerIds.length > 1));
        } catch (error) {
          this.emit('error', error as Error);
        }
        this.emit('delivery', { packetNo: m.packetNo, peerId, ok });
      }),
    );
  }

  private async sendTo(peer: Peer, m: { packetNo: number; text: string; extension?: object }, files: Offer[], multi: boolean) {
    let command = Cmd.SENDMSG | Opt.SENDCHECK | (multi ? Opt.MULTICAST : 0);
    const utf8 = has(peer.options, Opt.CAPUTF8);
    if (utf8) command |= Opt.UTF8;
    if (files.length > 0) command |= Opt.FILEATTACH;
    const inlineImages = has(peer.options, Opt.CLIPBOARD);
    const list = encodeFileList(
      files.map(({ entry }) =>
        entry.attr === FileAttr.CLIPBOARD && !inlineImages
          ? { ...entry, attr: FileAttr.REGULAR, clipPos: undefined }
          : entry,
      ),
    );
    let sections = files.length > 0 ? [m.text, list] : [m.text];

    if (peer.security === 'encrypted') {
      const key = await this.keyOf(peer);
      if (!key) return false;
      command |= Opt.ENCRYPT;
      let inner = [m.text];
      if (has(peer.options, Opt.ENCEXTMSG) && (files.length > 0 || peer.isMeslan)) {
        command |= Opt.ENCEXTMSG;
        inner = [m.text, list];
        // The third section is IP Messenger's own recipient list, unused here.
        // The signature covers the receiver and number, so a message cannot be passed
        // on to someone else, or repeated, as if it had just been sent to them.
        if (peer.isMeslan) {
          inner.push('', JSON.stringify({ ...m.extension, to: splitUser(peer.user).print, no: m.packetNo }));
        }
      }
      const body = encryptBody(joinSections(inner, utf8), m.packetNo, key, this.o.key);
      sections = files.length > 0 && !has(command, Opt.ENCEXTMSG) ? [body, list] : [body];
    }

    const packet = encodePacket({ packetNo: m.packetNo, user: this.user, host: this.host, command, sections });
    if (packet.length > MAX_PACKET) throw new Error('The message is too long');
    const confirmed = await this.untilConfirmed(`${peer.id}:${m.packetNo}`, () => {
      void this.transmit(packet, peer.address, peer.port);
    });
    if (!confirmed) {
      peer.status = 'offline';
      this.emit('peers');
    }
    return confirmed;
  }

  private async untilConfirmed(id: string, attempt: () => void): Promise<boolean> {
    let confirmed = false;
    try {
      for (let i = 0; i < RETRIES && !confirmed; i++) {
        confirmed = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), this.o.retryMs ?? 1000);
          this.pending.set(id, () => {
            clearTimeout(timer);
            resolve(true);
          });
          attempt();
        });
      }
    } finally {
      this.pending.delete(id);
    }
    return confirmed;
  }

  sendRead(peerId: string, packetNo: number): void {
    const peer = this.peers.get(peerId);
    if (peer) void this.command(peer, Cmd.READMSG, String(packetNo));
  }

  // Receiving

  private isSelf(p: Packet): boolean {
    return p.user === this.user && p.host === this.host;
  }

  /** Create or update the entry for a peer that has just been heard from. */
  private touch(user: string, host: string, address: string, port: number, info: Partial<Peer>): Peer {
    const base = baseIdOf(user, host);
    const print = splitUser(user).print;
    const known = this.knownKeys[base];
    // A known name with a different key, or none, is kept apart from the person
    // we know, so an impersonator never lands in an existing conversation.
    const changed = !!known && known.print !== print;
    const id = changed ? `${base}#${print ?? 'nokey'}` : base;
    const old = this.peers.get(id);
    const peer: Peer = {
      name: splitUser(user).name,
      group: '',
      status: 'online',
      isMeslan: false,
      options: 0,
      ...old,
      ...info,
      id,
      user,
      host,
      address,
      port,
      security: changed ? 'changed' : print ? 'encrypted' : 'none',
      lastSeen: Date.now(),
    };
    // Keep object identity, because sends in progress hold on to the peer.
    const stored = old ? Object.assign(old, peer) : peer;
    this.peers.set(id, stored);
    return stored;
  }

  private onEntry(p: Packet, data: Buffer, from: RemoteInfo): Peer {
    const d = has(p.command, Opt.CAPUTF8) ? decodeEntryDetails(data) : {};
    const away = has(p.command, Opt.ABSENCE);
    const user = d.UN || p.user;
    let name = (d.NN || p.sections[0] || splitUser(user).name).slice(0, 100);
    if (away) name = name.replace(/\[[^\]]*\]$/, '') || name;
    const peer = this.touch(user, d.HN || p.host, from.address, from.port, {
      name,
      // Without the UTF-8 details, the second section is the group name.
      group: (d.GN ?? (p.sections[1]?.startsWith('\n') ? '' : p.sections[1]) ?? '').slice(0, 100),
      status: away ? 'away' : 'online',
      // iptux names its text encoding in a fourth section instead of using the flag.
      options: (p.command & ~0xff) | (/^utf-?8$/i.test(p.sections[3] ?? '') ? Opt.CAPUTF8 : 0),
      isMeslan: d.ML !== undefined,
    });
    this.emit('peers');
    return peer;
  }

  private async onPacket(data: Buffer, from: RemoteInfo): Promise<void> {
    const p = decodePacket(data);
    if (!p || this.isSelf(p)) return;
    const reply = { address: from.address, port: from.port, options: has(p.command, Opt.UTF8 | Opt.CAPUTF8) ? Opt.CAPUTF8 : 0 };
    const sender = () => this.findPeer(p.user, p.host, from.address);

    switch (mode(p.command)) {
      case Cmd.BR_ENTRY: {
        const details = decodeEntryDetails(data);
        if (details.UN === this.user && details.HN === this.host) return;
        this.onEntry(p, data, from);
        await this.transmit(this.entryPacket(Cmd.ANSENTRY), from.address, from.port);
        break;
      }
      case Cmd.ANSENTRY:
      case Cmd.BR_ABSENCE:
        this.onEntry(p, data, from);
        break;
      case Cmd.BR_EXIT: {
        const peer = sender();
        if (peer) {
          peer.status = 'offline';
          this.emit('peers');
        }
        break;
      }
      case Cmd.SENDMSG:
        await this.onMessage(p, from);
        break;
      case Cmd.RECVMSG: {
        const peer = sender();
        if (peer) this.pending.get(`${peer.id}:${Number(p.sections[0])}`)?.();
        break;
      }
      case Cmd.READMSG: {
        const peer = sender();
        if (has(p.command, Opt.READCHECK)) await this.command(reply, Cmd.ANSREADMSG, String(p.packetNo));
        if (peer) this.emit('read', { packetNo: Number(p.sections[0]), peerId: peer.id });
        break;
      }
      case Cmd.GETINFO:
        await this.command(reply, Cmd.SENDINFO, `MesLAN ${this.o.version}`);
        break;
      case Cmd.GETPUBKEY:
        await this.command(reply, Cmd.ANSPUBKEY, encodePublicKey(this.o.key.public));
        break;
      case Cmd.ANSPUBKEY: {
        const peer = sender();
        const key = decodePublicKey(p.sections[0] ?? '');
        if (peer && key) this.onKey(peer, key);
        break;
      }
    }
  }

  private findPeer(user: string, host: string, address: string): Peer | undefined {
    const here = [...this.peers.values()].filter((p) => p.address === address);
    const exact = here.find((p) => p.user === user && p.host === host);
    if (exact) return exact;
    // Old text encodings can mangle a name. The fingerprint must still agree.
    const print = splitUser(user).print;
    const similar = here.filter((p) => splitUser(p.user).print === print);
    return print && similar.length === 1 ? similar[0] : undefined;
  }

  private onKey(peer: Peer, key: PublicKey): void {
    const print = splitUser(peer.user).print;
    // The name contains the key's fingerprint, so a key that does not match is not theirs.
    if (!print || !isUsableKey(key) || fingerprint(key) !== print) return;
    const base = baseIdOf(peer.user, peer.host);
    if (peer.security === 'encrypted' && !this.knownKeys[base]) {
      this.knownKeys[base] = { ...key, print };
      this.emit('knownKeys', this.knownKeys);
    } else if (peer.security === 'changed') {
      this.sessionKeys.set(peer.id, key);
    }
    for (const resolve of this.keyWaiters.get(peer.id) ?? []) resolve(key);
    this.keyWaiters.delete(peer.id);
  }

  private async onMessage(p: Packet, from: RemoteInfo): Promise<void> {
    const automatic = has(p.command, Opt.AUTORET);
    const encrypted = has(p.command, Opt.ENCRYPT);
    // Names with a fingerprint promise encryption, so plain text under one is forged.
    if (splitUser(p.user).print && !encrypted) return;

    let peer = this.findPeer(p.user, p.host, from.address);
    if (!peer) {
      peer = this.touch(p.user, p.host, from.address, from.port, {
        options: has(p.command, Opt.UTF8) ? Opt.CAPUTF8 : 0,
      });
      this.emit('peers');
      await this.transmit(this.entryPacket(Cmd.BR_ENTRY), from.address, from.port);
    }

    const utf8 = has(p.command, Opt.UTF8);
    let sections = p.sections;
    let extension: unknown;
    if (encrypted) {
      const opened = decryptBody(p.sections[0] ?? '', p.packetNo, this.o.key);
      if (!opened) return;
      const key = await this.keyOf(peer);
      // Not confirming a message makes the sender retry, which covers a slow key.
      if (key ? !opened.isSignedBy(key) : splitUser(p.user).print) return;
      const inner = splitSections(opened.plain, utf8);
      sections = has(p.command, Opt.ENCEXTMSG) ? inner : [inner[0] ?? '', ...p.sections.slice(1)];
      if (key && inner[3]) {
        let data: { to?: unknown; no?: unknown } | null = null;
        try {
          data = JSON.parse(inner[3]);
        } catch {
          // Handled below, like any other mismatch.
        }
        if (data?.to !== fingerprint(this.o.key.public) || data.no !== p.packetNo) return;
        extension = data;
      }
    }

    if (has(p.command, Opt.SENDCHECK) && !automatic && !has(p.command, Opt.BROADCAST)) {
      await this.command(peer, Cmd.RECVMSG, String(p.packetNo));
    }
    const id = `${peer.id}:${p.packetNo}`;
    if (this.seen.has(id)) return;
    this.seen.add(id);
    peer.lastSeen = Date.now();
    if (peer.status === 'offline') {
      peer.status = 'online';
      this.emit('peers');
    }

    const files = has(p.command, Opt.FILEATTACH) ? decodeFileList(sections[1] ?? '') : [];
    this.emit('message', {
      peer,
      packetNo: p.packetNo,
      text: (sections[0] ?? '').replaceAll('\r\n', '\n').replace(/\n+$/, ''),
      files,
      extension,
      encrypted,
      wantsReadReceipt: has(p.command, Opt.SECRET) || peer.isMeslan,
      automatic,
    });
  }

  // Files

  private async onConnection(socket: Socket): Promise<void> {
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(SOCKET_TIMEOUT_MS, () => socket.destroy());
    try {
      const request = await readRequest(socket);
      const p = request && decodePacket(request);
      const job = p && (await this.openRequest(p, (socket.remoteAddress ?? '').replace(/^::ffff:/, '')));
      if (!job) return void socket.destroy();
      const source = Readable.from(job.data, { objectMode: false });
      if (job.cipher) await pipeline(source, job.cipher, socket);
      else await pipeline(source, socket);
    } catch {
      socket.destroy();
    }
  }

  /** Check that a file request comes from someone the file was sent to. */
  private async openRequest(p: Packet, address: string) {
    const peer = this.findPeer(p.user, p.host, address);
    if (!peer) return null;
    let body = p.sections[0] ?? '';
    if (peer.security === 'encrypted') {
      const key = await this.keyOf(peer);
      const opened = has(p.command, Opt.ENCRYPT) ? decryptBody(body, p.packetNo, this.o.key) : null;
      if (!key || !opened?.isSignedBy(key)) return null;
      const id = `${peer.id}:${p.packetNo}`;
      if (this.seenRequests.has(id)) return null;
      this.seenRequests.add(id);
      body = opened.plain.toString('latin1').replace(/\0.*$/s, '');
    }

    const fields = body.split(':').map((f) => f.trim());
    const offer = this.offers.get(Number.parseInt(fields.shift() ?? '', 16));
    const file = offer?.files.get(Number.parseInt(fields.shift() ?? '', 16));
    if (!offer || !file || !offer.recipients.has(peer.id)) return null;

    const wantsRaw = mode(p.command) === Cmd.GETFILEDATA;
    if (!wantsRaw && mode(p.command) !== Cmd.GETDIRFILES) return null;
    if (wantsRaw && file.kind === 'dir') return null;
    const start = wantsRaw ? Number.parseInt(fields.shift() || '0', 16) || 0 : 0;

    let cipher;
    if (has(p.command, Opt.ENCFILE) && peer.security === 'encrypted') {
      const [capa, key] = fields;
      if (Number.parseInt(capa ?? '', 16) !== FILE_CAPA || !/^[0-9a-f]{64}$/i.test(key ?? '')) return null;
      cipher = fileCipher(Buffer.from(key!, 'hex'), p.packetNo);
    }
    const utf8 = has(p.command, Opt.UTF8);
    return { cipher, data: wantsRaw ? sendRawFile(file.path, start) : sendTree(file.path, utf8) };
  }

  /** Download a file someone offered. One at a time per person. */
  download(peerId: string, packetNo: number, file: FileEntry, dir: string, onProgress: (bytes: number) => void, signal: AbortSignal): Promise<string> {
    const previous = this.downloadQueues.get(peerId) ?? Promise.resolve();
    const job = previous
      .catch(() => {})
      .then(() => {
        signal.throwIfAborted();
        return this.downloadNow(peerId, packetNo, file, dir, onProgress, signal);
      });
    this.downloadQueues.set(peerId, job.catch(() => {}));
    return job;
  }

  private async downloadNow(peerId: string, offerNo: number, file: FileEntry, dir: string, onProgress: (bytes: number) => void, signal: AbortSignal) {
    const peer = this.peers.get(peerId);
    if (!peer) throw new Error('This person is not online');
    const key = peer.security === 'none' ? null : await this.keyOf(peer);
    if (peer.security !== 'none' && !key) throw new Error('Could not set up encryption with this person');
    const kind = mode(file.attr) === FileAttr.DIR ? 'dir' : 'file';
    const canEncryptFile = !!key && has(peer.options, Opt.CAPFILEENC);
    const isImage = mode(file.attr) === FileAttr.CLIPBOARD;
    const format = kind === 'dir' || (canEncryptFile && !isImage) ? 'tree' : 'raw';
    const packetNo = this.nextPacketNo();
    const utf8 = has(peer.options, Opt.CAPUTF8);

    let command = (format === 'raw' ? Cmd.GETFILEDATA : Cmd.GETDIRFILES) | (utf8 ? Opt.UTF8 : 0);
    let body = `${offerNo.toString(16)}:${file.fileId.toString(16)}:${format === 'raw' ? '0:' : ''}`;
    let cipher;
    if (key) {
      command |= Opt.ENCRYPT;
      if (canEncryptFile) {
        const fileKey = randomBytes(32);
        command |= Opt.ENCFILE;
        body += `${FILE_CAPA.toString(16)}:${fileKey.toString('hex')}:${packetNo.toString(16)}`;
        cipher = fileCipher(fileKey, packetNo);
      }
      body = encryptBody(Buffer.from(`${body}\0`), packetNo, key, this.o.key);
    }

    const socket = connect({ host: peer.address, port: peer.port });
    this.sockets.add(socket);
    // The error itself surfaces when the data is read.
    socket.on('error', () => {});
    const abort = () => socket.destroy(new Error('Cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    socket.setTimeout(SOCKET_TIMEOUT_MS, () => socket.destroy(new Error('The connection timed out')));
    try {
      socket.write(encodePacket({ packetNo, user: this.user, host: this.host, command, sections: [body] }));
      let input: Readable = socket;
      if (cipher) {
        const decrypt = cipher;
        // Pass connection problems on, so a waiting read fails instead of hanging.
        socket.on('error', (e) => decrypt.destroy(e));
        input = socket.pipe(decrypt);
      }
      return await receive(input, {
        format, kind, dir, utf8, name: file.name, size: file.size, mtime: file.mtime, onData: onProgress,
      });
    } finally {
      signal.removeEventListener('abort', abort);
      this.sockets.delete(socket);
      socket.destroy();
    }
  }
}

/** Read one request. Most clients end it with NUL; some just stop sending. */
function readRequest(socket: Socket): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let data = Buffer.alloc(0);
    let idle: NodeJS.Timeout | undefined;
    const finish = (value: Buffer | null) => {
      clearTimeout(idle);
      socket.off('data', onData);
      resolve(value);
    };
    const onData = (chunk: Buffer) => {
      data = Buffer.concat([data, chunk]);
      clearTimeout(idle);
      if (data.length > MAX_PACKET) return finish(null);
      if (data.includes(0)) return finish(data);
      idle = setTimeout(() => finish(data), 300);
    };
    socket.on('data', onData);
    socket.once('close', () => finish(null));
  });
}
