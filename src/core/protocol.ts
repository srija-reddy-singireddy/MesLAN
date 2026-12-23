// IP Messenger wire format. Packets are text: "1:packetNo:user:host:command:body",
// followed by optional sections separated by NUL bytes.
import { isUtf8 } from 'node:buffer';
import iconv from 'iconv-lite';

export const DEFAULT_PORT = 2425;
export const MAX_PACKET = 32 * 1024;

export const Cmd = {
  BR_ENTRY: 0x01,
  BR_EXIT: 0x02,
  ANSENTRY: 0x03,
  BR_ABSENCE: 0x04,
  SENDMSG: 0x20,
  RECVMSG: 0x21,
  READMSG: 0x30,
  ANSREADMSG: 0x32,
  GETINFO: 0x40,
  SENDINFO: 0x41,
  GETFILEDATA: 0x60,
  RELEASEFILES: 0x61,
  GETDIRFILES: 0x62,
  GETPUBKEY: 0x72,
  ANSPUBKEY: 0x73,
} as const;

// The low byte of a command is the command itself; the rest are option flags.
// Some bits mean different things in entry, message and file commands.
export const Opt = {
  ABSENCE: 0x00000100, // entry
  SENDCHECK: 0x00000100, // message
  SECRET: 0x00000200, // message
  BROADCAST: 0x00000400, // message
  MULTICAST: 0x00000800, // message
  ENCFILE: 0x00000800, // file request
  AUTORET: 0x00002000,
  PASSWORD: 0x00008000,
  CAPFILEENC: 0x00040000, // entry
  READCHECK: 0x00100000,
  FILEATTACH: 0x00200000,
  ENCRYPT: 0x00400000,
  UTF8: 0x00800000,
  CAPUTF8: 0x01000000,
  ENCEXTMSG: 0x04000000,
  CLIPBOARD: 0x08000000,
} as const;

export const FileAttr = { REGULAR: 0x01, DIR: 0x02, RETPARENT: 0x03, CLIPBOARD: 0x20 } as const;
const ATTR_CLIPBOARD_POS = 0x08;
const ATTR_MTIME = 0x14;
const ATTR_CREATED = 0x16;

export const mode = (command: number) => command & 0xff;
export const has = (command: number, flag: number) => (command & flag) !== 0;

export interface Packet {
  packetNo: number;
  user: string;
  host: string;
  command: number;
  /** Text sections after the header. */
  sections: string[];
}

const stripNul = (s: string) => s.replaceAll('\0', '');
/** ':' separates header fields, so names cannot contain it. */
export const cleanName = (s: string) => s.replace(/[:\0\n\x07]/g, ';').trim();

export function encodeText(text: string, utf8: boolean): Buffer {
  return utf8 ? Buffer.from(text, 'utf8') : iconv.encode(text, 'cp932');
}

export function decodeText(data: Buffer, utf8: boolean): string {
  if (utf8) return data.toString('utf8');
  // Some clients send UTF-8 without setting the flag. Real CP932 text is
  // practically never valid UTF-8, so checking tells the two apart.
  return isUtf8(data) ? data.toString('utf8') : iconv.decode(data, 'cp932');
}

export function joinSections(sections: string[], utf8: boolean): Buffer {
  return encodeText(sections.map((s) => `${stripNul(s)}\0`).join(''), utf8);
}

export function splitSections(data: Buffer, utf8: boolean): string[] {
  const out: string[] = [];
  let start = 0;
  while (start < data.length) {
    let end = data.indexOf(0, start);
    if (end < 0) end = data.length;
    out.push(decodeText(data.subarray(start, end), utf8));
    start = end + 1;
  }
  return out;
}

export function encodePacket(p: Packet): Buffer {
  const utf8 = has(p.command, Opt.UTF8);
  const header = `1:${p.packetNo}:${cleanName(p.user)}:${cleanName(p.host)}:${p.command >>> 0}:`;
  return Buffer.concat([
    encodeText(header, utf8),
    joinSections(p.sections.length ? p.sections : [''], utf8),
  ]);
}

export function decodePacket(data: Buffer): Packet | null {
  const fields: Buffer[] = [];
  let start = 0;
  while (fields.length < 5) {
    const end = data.indexOf(0x3a, start);
    if (end < 0) return null;
    fields.push(data.subarray(start, end));
    start = end + 1;
  }
  const [version, no, user, host, cmd] = fields as [Buffer, Buffer, Buffer, Buffer, Buffer];
  // Some clients add their own name to the version, as in "1_iptux 0.8.4".
  if (!/^1(\D|$)/.test(version.toString('latin1'))) return null;
  if (!/^\d{1,10}$/.test(no.toString('latin1')) || !/^\d{1,10}$/.test(cmd.toString('latin1'))) return null;
  const command = Number(cmd.toString('latin1'));
  const utf8 = has(command, Opt.UTF8);
  return {
    packetNo: Number(no.toString('latin1')),
    command,
    user: decodeText(user, utf8),
    host: decodeText(host, utf8),
    sections: splitSections(data.subarray(start), utf8),
  };
}

/**
 * Entry packets carry the nickname and group in the legacy encoding, then the
 * same details again as UTF-8 "KEY:value" lines for clients that support them.
 */
export function encodeEntry(p: Omit<Packet, 'sections'>, nick: string, group: string, extra: string[] = []): Buffer {
  const line = (s: string) => s.replace(/[\0\n]/g, ' ');
  const details = [
    `UN:${cleanName(p.user)}`,
    `HN:${cleanName(p.host)}`,
    `NN:${line(nick)}`,
    `GN:${line(group)}`,
    ...extra,
  ];
  return Buffer.concat([
    encodePacket({ ...p, sections: [line(nick), line(group)] }),
    Buffer.from(`\n${details.join('\n')}\0`, 'utf8'),
  ]);
}

export function decodeEntryDetails(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  const start = data.indexOf('\0\n');
  if (start < 0) return out;
  let end = data.indexOf(0, start + 1);
  if (end < 0) end = data.length;
  for (const line of data.subarray(start + 2, end).toString('utf8').split('\n')) {
    const m = /^([A-Z]{2}):(.*)$/.exec(line);
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}

export interface FileEntry {
  fileId: number;
  name: string;
  size: number;
  /** Seconds since 1970. */
  mtime: number;
  attr: number;
  /** Character position of an inline image in the message text. */
  clipPos?: number;
}

export function encodeFileList(files: FileEntry[]): string {
  return files
    .map((f) => {
      const pos = f.clipPos === undefined ? '' : `:${ATTR_CLIPBOARD_POS.toString(16)}=${f.clipPos.toString(16)}`;
      const name = f.name.replace(/[\x07\0]/g, '_').replaceAll(':', '::');
      return `${f.fileId}:${name}:${f.size.toString(16)}:${f.mtime.toString(16)}:${f.attr.toString(16)}${pos}:\x07`;
    })
    .join('');
}

/** Split on ':', where '::' stands for a literal ':' inside a field. */
function splitFields(s: string): string[] {
  return s.replaceAll('::', '\0').split(':').map((f) => f.replaceAll('\0', ':'));
}

const hex = (s: string | undefined) => (s && /^[0-9a-f]{1,13}$/i.test(s) ? Number.parseInt(s, 16) : Number.NaN);

export function decodeFileList(list: string): FileEntry[] {
  const out: FileEntry[] = [];
  for (const item of list.split('\x07')) {
    const f = splitFields(item);
    const entry: FileEntry = {
      fileId: Number(f[0] || Number.NaN),
      name: f[1] ?? '',
      size: hex(f[2]),
      mtime: hex(f[3]) || 0,
      attr: hex(f[4]),
    };
    if (!entry.name || ![entry.fileId, entry.size, entry.attr].every(Number.isSafeInteger)) continue;
    for (const ext of f.slice(5)) {
      const [key, value] = ext.split('=');
      const pos = hex(value);
      if (hex(key) === ATTR_CLIPBOARD_POS && Number.isSafeInteger(pos)) entry.clipPos = pos;
    }
    out.push(entry);
  }
  return out;
}

export interface DirEntry {
  name: string;
  size: number;
  mtime: number;
  attr: number;
}

export function encodeDirHeader(e: DirEntry, utf8: boolean): Buffer {
  const name = e.name.replace(/[:\0]/g, ';');
  const time = e.mtime.toString(16);
  // Both times are always sent, because some clients rely on finding two.
  const times = `${ATTR_MTIME.toString(16)}=${time}:${ATTR_CREATED.toString(16)}=${time}`;
  const rest = encodeText(`:${name}:${e.size.toString(16)}:${e.attr.toString(16)}:${times}:`, utf8);
  return Buffer.concat([Buffer.from((rest.length + 4).toString(16).padStart(4, '0')), rest]);
}

export function decodeDirHeader(header: Buffer, utf8: boolean): DirEntry | null {
  const f = splitFields(decodeText(header, utf8));
  const entry = { name: f[1] ?? '', size: hex(f[2]), attr: hex(f[3]), mtime: 0 };
  if (!entry.name || !Number.isSafeInteger(entry.size) || !Number.isSafeInteger(entry.attr)) return null;
  for (const ext of f.slice(4)) {
    const [key, value] = ext.split('=');
    if (hex(key) === ATTR_MTIME) entry.mtime = hex(value) || 0;
  }
  return entry;
}

/**
 * Make a file name received from the network safe to create inside a chosen
 * folder on Windows, macOS and Linux.
 */
export function safeName(name: string): string {
  let s = name.split(/[/\\]/).pop() ?? '';
  s = s.replace(/[\x00-\x1f\x7f<>:"|?*\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '_');
  const dot = s.lastIndexOf('.');
  const ext = dot > 0 ? s.slice(dot).slice(0, 20) : '';
  s = s.slice(0, dot > 0 ? dot : undefined).slice(0, 80) + ext;
  s = s.replace(/[. ]+$/, '').replace(/^ +/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)) s = `_${s}`;
  return s === '' ? 'file' : s;
}
