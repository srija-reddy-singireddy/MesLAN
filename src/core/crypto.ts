// The IP Messenger encryption scheme: a fresh AES-256 key per message, locked
// with the receiver's RSA-2048 key, plus an RSA signature from the sender.
import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
  sign,
  verify,
} from 'node:crypto';

export const Capa = {
  RSA_2048: 0x00000004,
  AES_256: 0x00100000,
  PACKETNO_IV: 0x00800000,
  BASE64: 0x01000000,
  SIGN_SHA1: 0x20000000,
  SIGN_SHA256: 0x40000000,
} as const;

export const OWN_CAPA =
  Capa.RSA_2048 | Capa.AES_256 | Capa.PACKETNO_IV | Capa.BASE64 | Capa.SIGN_SHA1 | Capa.SIGN_SHA256;
export const FILE_CAPA = Capa.AES_256 | Capa.PACKETNO_IV;

export interface PublicKey {
  capa: number;
  /** Exponent and modulus as big-endian hex. */
  e: string;
  n: string;
}

export interface OwnKey {
  privateKey: KeyObject;
  public: PublicKey;
}

export function generatePrivateKey(): string {
  return generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
}

export function loadPrivateKey(pem: string): OwnKey {
  const privateKey = createPrivateKey(pem);
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' });
  const toHex = (b64: string) => Buffer.from(b64, 'base64url').toString('hex');
  return {
    privateKey,
    public: { capa: OWN_CAPA, e: toHex(jwk.e!).replace(/^0+/, ''), n: toHex(jwk.n!).padStart(512, '0') },
  };
}

export const encodePublicKey = (k: PublicKey) =>
  `${k.capa.toString(16).toUpperCase()}:${k.e.toUpperCase()}-${k.n}`;

export function decodePublicKey(text: string): PublicKey | null {
  const m = /^([0-9a-f]{1,8}):([0-9a-f]{1,8})-([0-9a-f]{512})(:|$)/i.exec(text);
  if (!m) return null;
  return { capa: Number.parseInt(m[1]!, 16), e: m[2]!.toLowerCase(), n: m[3]!.toLowerCase() };
}

function toKeyObject(k: PublicKey): KeyObject {
  const b64 = (h: string) => Buffer.from(h.length % 2 ? `0${h}` : h, 'hex').toString('base64url');
  return createPublicKey({ key: { kty: 'RSA', n: b64(k.n), e: b64(k.e) }, format: 'jwk' });
}

/** The 16-digit key fingerprint that IP Messenger appends to user names. */
export function fingerprint(k: PublicKey): string {
  const sha = createHash('sha1').update(Buffer.from(k.n, 'hex').reverse()).digest().reverse();
  const data = Buffer.concat([sha, Buffer.alloc(4)]);
  const out = Buffer.alloc(8);
  for (let i = 0; i < data.length; i++) out[i % 8]! ^= data[i]!;
  return out.toString('hex');
}

/** Split "name-<0123456789abcdef>" into the name and its key fingerprint. */
export function splitUser(user: string): { name: string; print?: string } {
  const m = /^(.*)-<([0-9a-f]{16})>$/i.exec(user);
  return m ? { name: m[1]!, print: m[2]!.toLowerCase() } : { name: user };
}

export const isUsableKey = (k: PublicKey) =>
  (k.capa & Capa.RSA_2048) !== 0 &&
  (k.capa & Capa.AES_256) !== 0 &&
  (k.capa & (Capa.SIGN_SHA1 | Capa.SIGN_SHA256)) !== 0;

const packetIv = (packetNo: number) => {
  const iv = Buffer.alloc(16);
  iv.write(String(packetNo), 'latin1');
  return iv;
};

export function encryptBody(plain: Buffer, packetNo: number, peer: PublicKey, own: OwnKey): string {
  const signing = peer.capa & Capa.SIGN_SHA256 ? Capa.SIGN_SHA256 : Capa.SIGN_SHA1;
  const capa =
    Capa.RSA_2048 | Capa.AES_256 | signing | (peer.capa & (Capa.PACKETNO_IV | Capa.BASE64));
  const encoding = capa & Capa.BASE64 ? 'base64' : 'hex';
  const key = randomBytes(32);
  const iv = capa & Capa.PACKETNO_IV ? packetIv(packetNo) : Buffer.alloc(16);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  const lockedKey = publicEncrypt({ key: toKeyObject(peer), padding: constants.RSA_PKCS1_PADDING }, key);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  const signature = sign(signing === Capa.SIGN_SHA256 ? 'sha256' : 'sha1', plain, own.privateKey);
  return [
    capa.toString(16).toUpperCase(),
    lockedKey.toString(encoding),
    body.toString(encoding),
    signature.toString(encoding),
  ].join(':');
}

/**
 * Unlock an AES key. Bad padding yields a random key rather than an error, so
 * a sender cannot use our behaviour to learn anything about the padding.
 */
function unlockKey(locked: Buffer, own: OwnKey): Buffer {
  const fallback = randomBytes(32);
  const block = privateDecrypt({ key: own.privateKey, padding: constants.RSA_NO_PADDING }, locked);
  let bad = block[0]! | (block[1]! ^ 2) | block[block.length - 33]!;
  for (let i = 2; i < block.length - 33; i++) bad |= block[i] === 0 ? 1 : 0;
  return bad ? fallback : block.subarray(block.length - 32);
}

export interface Decrypted {
  plain: Buffer;
  /** Whether the message carried a signature made with this key. */
  isSignedBy(key: PublicKey): boolean;
}

export function decryptBody(body: string, packetNo: number, own: OwnKey): Decrypted | null {
  try {
    const [capaHex, lockedKey, data, signature] = body.split(':');
    const capa = Number.parseInt(capaHex ?? '', 16);
    if (!(capa & Capa.RSA_2048) || !(capa & Capa.AES_256) || !lockedKey || !data) return null;
    const encoding = capa & Capa.BASE64 ? 'base64' : 'hex';
    const iv = capa & Capa.PACKETNO_IV ? packetIv(packetNo) : Buffer.alloc(16);
    const key = unlockKey(Buffer.from(lockedKey, encoding), own);
    const decipher = createDecipheriv('aes-256-cbc', key, iv);
    const plain = Buffer.concat([decipher.update(Buffer.from(data, encoding)), decipher.final()]);
    const hash = capa & Capa.SIGN_SHA256 ? 'sha256' : capa & Capa.SIGN_SHA1 ? 'sha1' : null;
    return {
      plain,
      isSignedBy: (k) =>
        hash !== null && !!signature && verify(hash, plain, toKeyObject(k), Buffer.from(signature, encoding)),
    };
  } catch {
    return null;
  }
}

/** Cipher for a file transfer. The same operation encrypts and decrypts. */
export const fileCipher = (key: Buffer, packetNo: number) => createCipheriv('aes-256-ctr', key, packetIv(packetNo));
