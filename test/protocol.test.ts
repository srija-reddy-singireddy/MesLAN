import { expect, test } from 'vitest';
import {
  Cmd, decodeDirHeader, decodeEntryDetails, decodeFileList, decodePacket, encodeDirHeader, encodeEntry,
  encodeFileList, encodePacket, FileAttr, Opt, safeName,
} from '../src/core/protocol';

test('reads the example from the protocol document', () => {
  expect(decodePacket(Buffer.from('1:100:shirouzu:jupiter:32:Hello'))).toEqual({
    packetNo: 100, user: 'shirouzu', host: 'jupiter', command: Cmd.SENDMSG, sections: ['Hello'],
  });
});

test('keeps colons and line breaks in the message', () => {
  const p = { packetNo: 5, user: 'a', host: 'b', command: Cmd.SENDMSG | Opt.UTF8, sections: ['at 10:30:\nनमस्ते 👋'] };
  expect(decodePacket(encodePacket(p))).toEqual(p);
});

test('uses the old Japanese encoding for clients without UTF-8', () => {
  const data = encodePacket({ packetNo: 5, user: 'a', host: 'b', command: Cmd.SENDMSG, sections: ['日本'] });
  expect(data.includes(Buffer.from([0x93, 0xfa, 0x96, 0x7b]))).toBe(true);
  expect(decodePacket(data)?.sections).toEqual(['日本']);
});

test('understands iptux, which marks neither its version nor UTF-8 the usual way', () => {
  const p = decodePacket(Buffer.from('1_iptux 0.8.4:2:root:vm:259:नाम\0\0icon-tux.png\0utf-8\0'));
  expect(p).toMatchObject({ user: 'root', host: 'vm', sections: ['नाम', '', 'icon-tux.png', 'utf-8'] });
  expect(decodePacket(Buffer.from('10:2:root:vm:259:x'))).toBeNull();
});

test('names cannot break the packet apart', () => {
  const data = encodePacket({ packetNo: 5, user: 'a:b', host: 'c\0d', command: Cmd.SENDMSG, sections: ['x'] });
  expect(decodePacket(data)).toMatchObject({ user: 'a;b', host: 'c;d', sections: ['x'] });
});

test.each(['', '1', '1:2:3', '2:1:a:b:32:x', '1:x:a:b:32:x', '1:1:a:b:-5:x', '::::::::'])('ignores junk: %j', (text) => {
  expect(decodePacket(Buffer.from(text))).toBeNull();
});

test('entry packets carry names in both encodings', () => {
  const data = encodeEntry({ packetNo: 1, user: 'u', host: 'h', command: Cmd.BR_ENTRY | Opt.CAPUTF8 }, 'आशा', 'Team', ['ML:1']);
  expect(decodeEntryDetails(data)).toEqual({ UN: 'u', HN: 'h', NN: 'आशा', GN: 'Team', ML: '1' });
  expect(decodePacket(data)?.sections[1]).toBe('Team');
});

test('file lists survive awkward names', () => {
  const files = [
    { fileId: 1, name: 'a:b.txt', size: 5_000_000_000, mtime: 1700000000, attr: FileAttr.REGULAR },
    { fileId: 2, name: 'image.png', size: 10, mtime: 1, attr: FileAttr.CLIPBOARD, clipPos: 12 },
  ];
  expect(decodeFileList(encodeFileList(files))).toEqual(files);
  expect(decodeFileList('garbage\x07:::\x071:x:zz:1:1:\x07')).toEqual([]);
});

test('folder headers state their own length in bytes', () => {
  const entry = { name: 'फ़ाइल.txt', size: 300, mtime: 1700000000, attr: FileAttr.REGULAR };
  const data = encodeDirHeader(entry, true);
  expect(Number.parseInt(data.subarray(0, 4).toString(), 16)).toBe(data.length);
  expect(decodeDirHeader(data, true)).toEqual(entry);
});

test.each([
  ['../../etc/passwd', 'passwd'],
  ['..\\..\\Windows\\evil.dll', 'evil.dll'],
  ['C:\\x', 'x'],
  ['..', 'file'],
  ['.', 'file'],
  ['', 'file'],
  ['a/', 'file'],
  ['CON', '_CON'],
  ['nul.txt', '_nul.txt'],
  ['notes.txt:hidden', 'notes.txt_hidden'],
  ['bad\u202egpj.exe', 'bad_gpj.exe'],
  ['trailing. . ', 'trailing'],
  ['.bashrc', '.bashrc'],
])('makes the name %j safe', (name, expected) => {
  expect(safeName(name)).toBe(expected);
});

test('very long names are shortened but keep their extension', () => {
  const name = safeName(`${'x'.repeat(500)}.pdf`);
  expect(name.length).toBeLessThan(120);
  expect(name.endsWith('.pdf')).toBe(true);
});
