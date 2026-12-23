import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readdir, rm, stat, utimes } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { decodeDirHeader, encodeDirHeader, FileAttr, mode, safeName } from './protocol';

const MAX_DEPTH = 64;
const MAX_HEADER = 8192;

async function* readFileExactly(path: string, size: number, start = 0): AsyncGenerator<Buffer> {
  if (size - start <= 0) return;
  let sent = 0;
  for await (const chunk of createReadStream(path, { start, end: size - 1 })) {
    sent += (chunk as Buffer).length;
    yield chunk as Buffer;
  }
  // The receiver was told the size up front, so a shrunken file breaks the stream.
  if (sent !== size - start) throw new Error(`${basename(path)} changed while it was being sent`);
}

export async function* sendRawFile(path: string, start: number): AsyncGenerator<Buffer> {
  yield* readFileExactly(path, (await stat(path)).size, start);
}

/** Total size of the files sendTree would send. */
export async function treeSize(path: string, depth = 0): Promise<number> {
  const info = depth === 0 ? await stat(path) : await lstat(path);
  if (info.isFile()) return info.size;
  if (!info.isDirectory() || depth >= MAX_DEPTH) return 0;
  let total = 0;
  for (const child of await readdir(path)) total += await treeSize(join(path, child), depth + 1);
  return total;
}

/** Stream a file, or a folder and everything in it, as headers followed by contents. */
export async function* sendTree(path: string, utf8: boolean, name = basename(path), depth = 0): AsyncGenerator<Buffer> {
  // Links inside a shared folder are skipped, so they cannot expose files outside it.
  const info = depth === 0 ? await stat(path) : await lstat(path);
  const mtime = Math.max(0, Math.floor(info.mtimeMs / 1000));
  if (info.isFile()) {
    yield encodeDirHeader({ name, size: info.size, mtime, attr: FileAttr.REGULAR }, utf8);
    yield* readFileExactly(path, info.size);
  } else if (info.isDirectory() && depth < MAX_DEPTH) {
    yield encodeDirHeader({ name, size: 0, mtime, attr: FileAttr.DIR }, utf8);
    for (const child of (await readdir(path)).sort()) {
      yield* sendTree(join(path, child), utf8, child, depth + 1);
    }
    yield encodeDirHeader({ name: '.', size: 0, mtime, attr: FileAttr.RETPARENT }, utf8);
  }
}

/** Pulls exact amounts of data out of a stream. */
class ExactReader {
  private readonly chunks: AsyncIterator<Buffer>;
  private rest: Buffer = Buffer.alloc(0);

  constructor(stream: Readable) {
    this.chunks = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  }

  async some(max: number): Promise<Buffer> {
    while (this.rest.length === 0) {
      const { value, done } = await this.chunks.next();
      if (done) throw new Error('The sender closed the connection early');
      this.rest = value;
    }
    const out = this.rest.subarray(0, max);
    this.rest = this.rest.subarray(out.length);
    return out;
  }

  async exactly(size: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for (let left = size; left > 0; ) {
      const part = await this.some(left);
      parts.push(part);
      left -= part.length;
    }
    return Buffer.concat(parts);
  }

  /** A header starts with its own total length in hex. */
  async header(): Promise<Buffer> {
    let start = Buffer.alloc(0);
    while (start.at(-1) !== 0x3a) {
      if (start.length > 8) throw new Error('Unreadable folder data');
      start = Buffer.concat([start, await this.exactly(1)]);
    }
    const length = Number.parseInt(start.toString('latin1'), 16);
    if (!(length > start.length && length <= MAX_HEADER)) throw new Error('Unreadable folder data');
    return Buffer.concat([start, await this.exactly(length - start.length)]);
  }
}

/** Create something under a name that is not taken yet: "a.txt", "a (1).txt", ... */
async function createUnique<T>(dir: string, name: string, create: (path: string) => Promise<T>) {
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 0; i < 1000; i++) {
    const path = join(dir, i === 0 ? name : `${stem} (${i})${ext}`);
    try {
      return { path, value: await create(path) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error(`Too many files named ${name}`);
}

async function writeFile(reader: ExactReader, dir: string, name: string, size: number, mtime: number, onData: (n: number) => void) {
  // "wx" refuses to open an existing file, so nothing is ever overwritten.
  const { path, value: handle } = await createUnique(dir, safeName(name), (p) => open(p, 'wx'));
  try {
    for (let left = size; left > 0; ) {
      const chunk = await reader.some(left);
      await handle.writeFile(chunk);
      left -= chunk.length;
      onData(chunk.length);
    }
    await handle.close();
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(path, { force: true });
    throw error;
  }
  if (mtime > 0) await utimes(path, mtime, mtime).catch(() => {});
  return path;
}

export interface ReceiveOptions {
  /** 'raw' is bare file contents; 'tree' is the headers-and-contents format. */
  format: 'raw' | 'tree';
  kind: 'file' | 'dir';
  name: string;
  size: number;
  mtime: number;
  dir: string;
  utf8: boolean;
  onData(bytes: number): void;
}

/** Save an incoming file or folder. Returns the path it was saved to. */
export async function receive(stream: Readable, o: ReceiveOptions): Promise<string> {
  const reader = new ExactReader(stream);
  await mkdir(o.dir, { recursive: true });
  if (o.format === 'raw') return writeFile(reader, o.dir, o.name, o.size, o.mtime, o.onData);

  const nextEntry = async () => {
    const entry = decodeDirHeader(await reader.header(), o.utf8);
    if (!entry) throw new Error('Unreadable folder data');
    return entry;
  };

  const first = await nextEntry();
  if (o.kind === 'file') {
    if (mode(first.attr) !== FileAttr.REGULAR || first.size !== o.size) {
      throw new Error('The file is no longer the one that was offered');
    }
    return writeFile(reader, o.dir, o.name, first.size, first.mtime, o.onData);
  }

  if (mode(first.attr) !== FileAttr.DIR) throw new Error('Unreadable folder data');
  // The sender chooses names, so every one is cleaned and folders are tracked
  // here instead of trusting any path in the data.
  const root = await createUnique(o.dir, safeName(o.name), (p) => mkdir(p));
  const open = [root.path];
  try {
    while (open.length > 0) {
      const entry = await nextEntry();
      const here = open.at(-1)!;
      switch (mode(entry.attr)) {
        case FileAttr.RETPARENT:
          open.pop();
          break;
        case FileAttr.DIR:
          if (open.length >= MAX_DEPTH) throw new Error('The folder is nested too deeply');
          open.push((await createUnique(here, safeName(entry.name), (p) => mkdir(p))).path);
          break;
        case FileAttr.REGULAR:
          await writeFile(reader, here, entry.name, entry.size, entry.mtime, o.onData);
          break;
        default:
          // Links and devices are not created, but their contents must be skipped.
          for (let left = entry.size; left > 0; ) left -= (await reader.some(left)).length;
      }
    }
  } catch (error) {
    await rm(root.path, { recursive: true, force: true });
    throw error;
  }
  return root.path;
}
