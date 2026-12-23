import { expect, test } from 'vitest';
import {
  Capa, decodePublicKey, decryptBody, encodePublicKey, encryptBody, fingerprint, OWN_CAPA, splitUser,
} from '../src/core/crypto';
import { newKey } from './helpers/network';

const alice = newKey();
const bob = newKey();
const eve = newKey();
const text = Buffer.from('hello\0');

test.each([
  ['modern clients', OWN_CAPA],
  ['clients without SHA-256', OWN_CAPA & ~Capa.SIGN_SHA256],
  ['clients without base64 or packet IVs', Capa.RSA_2048 | Capa.AES_256 | Capa.SIGN_SHA1],
])('messages round trip for %s', (_, capa) => {
  const opened = decryptBody(encryptBody(text, 77, { ...bob.public, capa }, alice), 77, bob);
  expect(opened?.plain).toEqual(text);
  expect(opened?.isSignedBy(alice.public)).toBe(true);
  expect(opened?.isSignedBy(eve.public)).toBe(false);
});

test('only the receiver can read a message', () => {
  expect(decryptBody(encryptBody(text, 77, bob.public, alice), 77, eve)?.plain).not.toEqual(text);
});

test('a changed message or packet number is noticed', () => {
  const [capa, key, data, signature] = encryptBody(Buffer.from('pay 100 to bob, thanks\0'), 77, bob.public, alice).split(':');
  const bytes = Buffer.from(data!, 'base64');
  bytes[3]! ^= 1;
  const altered = decryptBody([capa, key, bytes.toString('base64'), signature].join(':'), 77, bob);
  expect(altered?.isSignedBy(alice.public) ?? false).toBe(false);
  const renumbered = decryptBody([capa, key, data, signature].join(':'), 78, bob);
  expect(renumbered?.isSignedBy(alice.public) ?? false).toBe(false);
});

test.each(['', 'x', '4:a:b:c', '61900004:!!:!!:!!', '61900004:AAAA:AAAA:AAAA'])('junk is rejected: %j', (body) => {
  expect(decryptBody(body, 1, bob)).toBeNull();
});

test('public keys round trip in the protocol format', () => {
  const encoded = encodePublicKey(alice.public);
  expect(encoded).toMatch(/^[0-9A-F]+:10001-[0-9a-f]{512}$/);
  expect(decodePublicKey(encoded)).toEqual(alice.public);
  expect(decodePublicKey('4:10001-abcd')).toBeNull();
});

test('fingerprints are part of the user name', () => {
  const print = fingerprint(alice.public);
  expect(print).toMatch(/^[0-9a-f]{16}$/);
  expect(splitUser(`asha-<${print}>`)).toEqual({ name: 'asha', print });
  expect(splitUser('asha-<nope>')).toEqual({ name: 'asha-<nope>' });
});
