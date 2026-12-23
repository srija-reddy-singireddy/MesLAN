import { randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { encryptBody, fingerprint } from '../src/core/crypto';
import { Messenger } from '../src/core/messenger';
import { Cmd, decodePacket, encodeDirHeader, encodeFileList, encodePacket, FileAttr, joinSections, mode, Opt } from '../src/core/protocol';
import { type Member, newKey, newPort, startAll, stopAll, until } from './helpers/network';

let running: Member[] = [];
afterEach(async () => {
  await stopAll(running);
  running = [];
});
const start = async (...args: Parameters<typeof startAll>) => (running = await startAll(...args));

const received = (m: Member, conversation: string) => m.app.messages(conversation).filter((x) => x.from !== 'me');
const deliveredTo = (m: Member, conversation: string, peer: string) => m.app.messages(conversation).at(-1)?.delivery?.[peer];

test('people find each other, chat, and see delivery and read receipts', async () => {
  const [asha, ben] = (await start(['Asha', 'Ben'])) as [Member, Member];
  asha.app.openDirect(ben.id);
  await asha.app.send(ben.id, 'नमस्ते Ben 👋\nsecond line');
  const m = await until(() => received(ben, asha.id)[0], 'the message');
  expect(m).toMatchObject({ text: 'नमस्ते Ben 👋\nsecond line', fromName: 'Asha', encrypted: true });
  await until(() => deliveredTo(asha, ben.id, ben.id) === 'delivered', 'delivery');
  ben.app.markRead(asha.id);
  await until(() => deliveredTo(asha, ben.id, ben.id) === 'read', 'the read receipt');
  expect(asha.app.state().peers[0]).toMatchObject({ security: 'encrypted', isMeslan: true, status: 'online' });
});

test('long messages arrive whole, and too-long ones are refused', async () => {
  const [asha, ben] = (await start(['Asha', 'Ben'])) as [Member, Member];
  asha.app.openDirect(ben.id);
  const text = 'long '.repeat(3000);
  await asha.app.send(ben.id, text);
  await until(() => received(ben, asha.id)[0]?.text === text, 'the long message');
  await expect(asha.app.send(ben.id, 'x'.repeat(20_000))).rejects.toThrow('too long');
});

test('status changes and leaving are noticed', async () => {
  const [asha, ben] = (await start(['Asha', 'Ben'])) as [Member, Member];
  ben.app.updateSettings({ away: true, name: 'Benjamin', group: 'Design' });
  await until(() => asha.app.state().peers[0]?.status === 'away', 'away status');
  expect(asha.app.state().peers[0]).toMatchObject({ name: 'Benjamin', group: 'Design' });
  await ben.app.stop();
  await until(() => asha.app.state().peers[0]?.status === 'offline', 'offline status');
});

test('a message to someone who has gone is marked failed and can be sent again', async () => {
  const [asha, ben] = (await start(['Asha', 'Ben'])) as [Member, Member];
  asha.app.openDirect(ben.id);
  await ben.app.stop();
  const m = await asha.app.send(ben.id, 'are you there?');
  await until(() => deliveredTo(asha, ben.id, ben.id) === 'failed', 'the failure');
  ben.app = new Messenger(ben.options);
  await ben.app.start();
  asha.app.resend(ben.id, m.id);
  await until(() => deliveredTo(asha, ben.id, ben.id) === 'delivered', 'delivery');
  expect(received(ben, asha.id)).toHaveLength(1);
});

test('traffic on the network is unreadable, and lost packets are sent again', async () => {
  const [asha, ben] = (await start(['Asha', 'Ben'])) as [Member, Member];
  // Sits between the two, drops every other packet, and records everything.
  const captured: Buffer[] = [];
  const relayPort = newPort();
  const relay = createSocket('udp4');
  let count = 0;
  relay.on('message', (data, from) => {
    captured.push(data);
    if (mode(decodePacket(data)?.command ?? 0) === Cmd.SENDMSG && count++ % 2 === 0) return;
    relay.send(data, from.port === asha.port ? ben.port : asha.port, '127.0.0.1');
  });
  await new Promise<void>((ok) => relay.bind(relayPort, '127.0.0.1', ok));
  try {
    asha.app.updateSettings({ extraAddresses: [`127.0.0.1:${relayPort}`] });
    ben.app.updateSettings({ extraAddresses: [`127.0.0.1:${relayPort}`] });
    await until(() => asha.app.state().peers[0] && captured.length >= 4, 'traffic through the relay');
    await new Promise((ok) => setTimeout(ok, 200));
    asha.app.openDirect(ben.id);
    await asha.app.send(ben.id, 'the secret recipe');
    await until(() => received(ben, asha.id)[0]?.text === 'the secret recipe', 'the message');
    await until(() => deliveredTo(asha, ben.id, ben.id) === 'delivered', 'delivery');
    const messages = captured.filter((d) => mode(decodePacket(d)?.command ?? 0) === Cmd.SENDMSG);
    expect(messages.length).toBeGreaterThanOrEqual(2);
    expect(Buffer.concat(captured).includes('secret')).toBe(false);
    expect(Buffer.concat(captured).includes(Buffer.from('the secret recipe').toString('base64').slice(0, 12))).toBe(false);
  } finally {
    relay.close();
  }
});

test('files, folders and pictures arrive identical and never overwrite', async () => {
  const [asha, ben] = (await start(['Asha', 'Ben'])) as [Member, Member];
  const src = join(asha.dir, 'src');
  const folder = join(src, 'Project');
  mkdirSync(join(folder, 'deep', 'empty'), { recursive: true });
  const big = randomBytes(5_000_000);
  writeFileSync(join(src, 'big.bin'), big);
  writeFileSync(join(folder, 'notes – résumé.txt'), 'hello');
  writeFileSync(join(folder, 'zero'), '');
  writeFileSync(join(folder, 'deep', 'data.bin'), big.subarray(0, 100_000));
  writeFileSync(join(asha.dir, 'private.txt'), 'private');
  if (process.platform !== 'win32') symlinkSync(join(asha.dir, 'private.txt'), join(folder, 'link'));
  mkdirSync(ben.options.downloadDir, { recursive: true });
  writeFileSync(join(ben.options.downloadDir, 'big.bin'), 'already here');

  asha.app.openDirect(ben.id);
  const picture = randomBytes(50_000);
  await asha.app.send(ben.id, 'files', [join(src, 'big.bin'), folder], [picture]);
  const m = await until(() => received(ben, asha.id)[0], 'the offer');
  const files = () => received(ben, asha.id)[0]!.attachments;
  expect(files().map((a) => [a.name.split('-')[0], a.kind])).toEqual([['image', 'image'], ['big.bin', 'file'], ['Project', 'dir']]);

  // Pictures come by themselves; files wait to be asked for.
  await until(() => files()[0]!.state === 'done', 'the picture');
  expect(readFileSync(files()[0]!.path!)).toEqual(picture);
  expect(files()[1]!.state).toBe('offered');

  await Promise.all(files().slice(1).map((a) => ben.app.download(asha.id, m.id, a.id)));
  expect(files().map((a) => a.state)).toEqual(['done', 'done', 'done']);
  expect(files()[1]!.path).toBe(join(ben.options.downloadDir, 'big (1).bin'));
  expect(readFileSync(files()[1]!.path!)).toEqual(big);
  expect(readFileSync(join(ben.options.downloadDir, 'big.bin'), 'utf8')).toBe('already here');
  const copy = files()[2]!.path!;
  expect(readdirSync(copy).sort()).toEqual(['deep', 'notes – résumé.txt', 'zero']);
  expect(readdirSync(join(copy, 'deep')).sort()).toEqual(['data.bin', 'empty']);
  expect(readFileSync(join(copy, 'deep', 'data.bin'))).toEqual(big.subarray(0, 100_000));
});

test('files are only given to the people they were sent to', async () => {
  const [asha, ben, eve] = (await start(['Asha', 'Ben', 'Eve'])) as [Member, Member, Member];
  const path = join(asha.dir, 'plan.txt');
  writeFileSync(path, 'top secret plan');
  asha.app.openDirect(ben.id);
  const sent = await asha.app.send(ben.id, '', [path]);
  await until(() => received(ben, asha.id)[0], 'the offer');
  const file = sent.attachments[0]!;

  // Eve knows every detail of the offer and signs with her own valid key.
  const ask = (command: number, body: string, packetNo: number) =>
    new Promise<Buffer>((ok) => {
      const parts: Buffer[] = [];
      const socket = connect(asha.port, '127.0.0.1');
      socket.on('data', (d: Buffer) => parts.push(d));
      socket.on('error', () => {});
      socket.on('close', () => ok(Buffer.concat(parts)));
      const user = eve.app.state().me.id;
      socket.write(encodePacket({ packetNo, user, host: eve.options.host, command, sections: [body] }));
    });
  const want = `${sent.packetNo.toString(16)}:${file.fileId.toString(16)}:0:`;
  expect(await ask(Cmd.GETFILEDATA | Opt.UTF8, want, 1)).toHaveLength(0);
  const signed = encryptBody(Buffer.from(`${want}\0`), 2, asha.options.key.public, eve.options.key);
  expect(await ask(Cmd.GETFILEDATA | Opt.UTF8 | Opt.ENCRYPT, signed, 2)).toHaveLength(0);
});

test('a hostile sender cannot write outside the download folder', async () => {
  const [asha] = (await start(['Asha'])) as [Member];
  const port = newPort();
  const evil = createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', () => {
      const entry = (name: string, attr: number, size = 0) => encodeDirHeader({ name, attr, size, mtime: 0 }, true);
      socket.end(Buffer.concat([
        entry('../../up', FileAttr.DIR),
        entry('..', FileAttr.DIR),
        entry('../../../escaped.txt', FileAttr.REGULAR, 4), Buffer.from('evil'),
        entry('.', FileAttr.RETPARENT),
        entry('/etc/absolute', FileAttr.REGULAR, 4), Buffer.from('evil'),
        entry('.', FileAttr.RETPARENT),
      ]));
    });
  });
  const udp = createSocket('udp4');
  await new Promise<void>((ok) => evil.listen(port, '127.0.0.1', ok));
  await new Promise<void>((ok) => udp.bind(port, '127.0.0.1', ok));
  try {
    const list = encodeFileList([{ fileId: 1, name: '../../../up', size: 0, mtime: 0, attr: FileAttr.DIR }]);
    udp.send(encodePacket({ packetNo: 9, user: 'old', host: 'pc', command: Cmd.SENDMSG | Opt.UTF8 | Opt.FILEATTACH, sections: ['hi', list] }), asha.port, '127.0.0.1');
    const m = await until(() => received(asha, 'old@pc')[0], 'the offer');
    expect(m.encrypted).toBe(false);
    await asha.app.download('old@pc', m.id, m.attachments[0]!.id);
    const saved = received(asha, 'old@pc')[0]!.attachments[0]!;
    expect(saved).toMatchObject({ state: 'done', path: join(asha.options.downloadDir, 'up') });
    expect(readdirSync(saved.path!).sort()).toEqual(['absolute', 'file']);
    expect(readdirSync(join(saved.path!, 'file'))).toEqual(['escaped.txt']);
    expect(readdirSync(asha.dir).sort()).toEqual(['data', 'downloads']);
  } finally {
    evil.close();
    udp.close();
  }
});

test('files can still be downloaded after the sender restarts', async () => {
  const [asha, ben] = (await start(['Asha', 'Ben'])) as [Member, Member];
  const path = join(asha.dir, 'plan.txt');
  writeFileSync(path, 'the plan');
  asha.app.openDirect(ben.id);
  await asha.app.send(ben.id, '', [path]);
  const m = await until(() => received(ben, asha.id)[0], 'the offer');
  await asha.app.stop();
  asha.app = new Messenger(asha.options);
  await asha.app.start();
  await until(() => asha.app.state().peers.length, 'Ben to be found');
  await ben.app.download(asha.id, m.id, m.attachments[0]!.id);
  expect(readFileSync(received(ben, asha.id)[0]!.attachments[0]!.path!, 'utf8')).toBe('the plan');
});

test('a transfer that breaks off leaves nothing behind', async () => {
  const [asha] = (await start(['Asha'])) as [Member];
  const port = newPort();
  const server = createServer((s) => s.on('error', () => {}).once('data', () => s.end('only a bit')));
  const udp = createSocket('udp4');
  await new Promise<void>((ok) => server.listen(port, '127.0.0.1', ok));
  await new Promise<void>((ok) => udp.bind(port, '127.0.0.1', ok));
  try {
    const list = encodeFileList([{ fileId: 1, name: 'a.txt', size: 1000, mtime: 0, attr: FileAttr.REGULAR }]);
    udp.send(encodePacket({ packetNo: 9, user: 'old', host: 'pc', command: Cmd.SENDMSG | Opt.UTF8 | Opt.FILEATTACH, sections: ['hi', list] }), asha.port, '127.0.0.1');
    const m = await until(() => received(asha, 'old@pc')[0], 'the offer');
    await asha.app.download('old@pc', m.id, m.attachments[0]!.id);
    expect(received(asha, 'old@pc')[0]!.attachments[0]!.state).toBe('failed');
    expect(readdirSync(asha.options.downloadDir)).toEqual([]);
  } finally {
    server.close();
    udp.close();
  }
});

test('an impersonator is kept apart until their key is accepted', async () => {
  const [asha, ben] = (await start(['Asha', 'Ben'])) as [Member, Member];
  asha.app.openDirect(ben.id);
  await asha.app.send(ben.id, 'hi');
  await until(() => deliveredTo(asha, ben.id, ben.id) === 'delivered', 'delivery');
  await ben.app.stop();

  const fake = new Messenger({ ...ben.options, dataDir: join(ben.dir, 'other'), key: newKey() });
  await fake.start();
  ben.app = fake;
  const stranger = await until(() => asha.app.state().peers.find((p) => p.security === 'changed'), 'the warning');
  expect(stranger.id).not.toBe(ben.id);

  // Messages to an unconfirmed identity are not sent.
  asha.app.openDirect(stranger.id);
  await asha.app.send(stranger.id, 'secret');
  await until(() => deliveredTo(asha, stranger.id, stranger.id) === 'failed', 'the refusal');
  // Messages from it do not appear in the real person's conversation.
  await until(() => fake.state().peers.length, 'the fake to find Asha');
  fake.openDirect(asha.id);
  await fake.send(asha.id, 'it is me, Ben');
  await until(() => received(asha, stranger.id).length, 'the message');
  expect(received(asha, ben.id)).toHaveLength(0);

  asha.app.trust(stranger.id);
  expect(asha.app.state().peers).toMatchObject([{ id: ben.id, security: 'encrypted' }]);
  await asha.app.send(ben.id, 'welcome back');
  await until(() => deliveredTo(asha, ben.id, ben.id) === 'delivered', 'delivery');
});

test('forged, forwarded and repeated messages are dropped', async () => {
  const [asha, ben] = (await start(['Asha', 'Ben'])) as [Member, Member];
  asha.app.openDirect(ben.id);
  await asha.app.send(ben.id, 'real');
  await until(() => received(ben, asha.id).length === 1, 'the message');
  const user = asha.app.state().me.id;
  const send = async (command: number, packetNo: number, body: string) => {
    const s = createSocket('udp4');
    const data = encodePacket({ packetNo, user, host: asha.options.host, command: command | Opt.UTF8, sections: [body] });
    await new Promise<void>((ok) => s.send(data, ben.port, '127.0.0.1', () => ok()));
    s.close();
  };
  const secure = Cmd.SENDMSG | Opt.ENCRYPT | Opt.ENCEXTMSG;
  const inner = (to: string, no: number) => joinSections(['forged', '', '', JSON.stringify({ to, no })], true);
  const toBen = fingerprint(ben.options.key.public);
  await send(Cmd.SENDMSG, 1, 'forged in plain text');
  await send(secure, 2, encryptBody(inner(toBen, 2), 2, ben.options.key.public, newKey()));
  await send(secure, 3, encryptBody(inner('0123456789abcdef', 3), 3, ben.options.key.public, asha.options.key));
  await send(secure, 4, encryptBody(inner(toBen, 5), 4, ben.options.key.public, asha.options.key));
  await new Promise((ok) => setTimeout(ok, 500));
  expect(ben.app.state().conversations.map((c) => c.id)).toEqual([asha.id]);
  expect(received(ben, asha.id)).toHaveLength(1);
});

test('three people share a group chat', async () => {
  const [asha, ben, chen] = (await start(['Asha', 'Ben', 'Chen'])) as [Member, Member, Member];
  const group = asha.app.createGroup('Lunch', [ben.id, chen.id]);
  await asha.app.send(group, 'pizza?');
  await until(() => received(ben, group).length && received(chen, group).length, 'the group message');
  expect(ben.app.state().conversations[0]).toMatchObject({ kind: 'group', title: 'Lunch', unread: 1 });
  expect(ben.app.state().conversations[0]!.members.sort()).toEqual([asha.id, chen.id]);
  await chen.app.send(group, 'yes!');
  await until(() => received(asha, group).length && received(ben, group).length === 2, 'the reply');
  expect(received(asha, group)[0]).toMatchObject({ fromName: 'Chen', text: 'yes!' });
  await until(() => Object.values(chen.app.messages(group).at(-1)!.delivery!).every((s) => s === 'delivered'), 'delivery');
});

test('chats survive a restart and can be searched', async () => {
  const [asha, ben] = (await start(['Asha', 'Ben'])) as [Member, Member];
  asha.app.openDirect(ben.id);
  await asha.app.send(ben.id, 'The Blue Folder is ready');
  await asha.app.send(ben.id, 'something else');
  await until(() => deliveredTo(asha, ben.id, ben.id) === 'delivered', 'delivery');
  await asha.app.stop();
  asha.app = new Messenger(asha.options);
  await asha.app.start();
  expect(asha.app.messages(ben.id).map((m) => m.text)).toEqual(['The Blue Folder is ready', 'something else']);
  expect(asha.app.search('folder BLUE')).toMatchObject([{ title: 'Ben', message: { text: 'The Blue Folder is ready' } }]);
  expect(asha.app.search('missing')).toEqual([]);
  asha.app.deleteConversation(ben.id);
  expect(asha.app.search('folder')).toEqual([]);
});

test('a busy port is explained instead of crashing', async () => {
  const [asha] = (await start(['Asha'])) as [Member];
  const second = new Messenger({ ...asha.options, dataDir: join(asha.dir, 'second') });
  await second.start();
  expect(second.state().networkError).toContain('already in use');
  await second.stop();
});
