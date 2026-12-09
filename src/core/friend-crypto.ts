/**
 * Friends (round 7): the persistent identity, friend codes, mailbox topics and the sealed envelopes.
 *
 * Identity. One ECDSA P-256 key (signatures — the same algorithm, SPKI encoding and `fingerprint()` as the room
 * identity of room-p2p.ts / room-relay.ts) plus one ECDH P-256 key (encryption), created once per browser profile /
 * desktop install and kept in local storage (`khod:friends.id.v1`, JWK). The room identity itself stays per page
 * load on purpose: two tabs of one profile must be two different seats in a game.
 *
 * Friend code KHOD-XXXX-XXXX = the first 40 bits of the fingerprint (design/social.ts). It only *finds* a person:
 * the friend request carries the full public keys and is signed, and both sides see the «Ромб» avatar drawn from
 * the full fingerprint.
 *
 * Topics on the public relay brokers (`khod/f1/…`), all opaque:
 * - request inbox of a code: `khod/f1/<id>/r/<sender tag>`; id and an AES-GCM key come from PBKDF2(code) (the
 *   sender knows nothing but the code). Retained, so a request reaches a friend who is offline right now.
 * - mailbox of a fingerprint: `khod/f1/<sha256(fp)>/{s|e}/<pair tag>`; `s` = retained friendship state (accept /
 *   remove: latest per pair), `e` = events (presence pings, invitations, answers), never retained.
 *   The pair tag is a hash of both fingerprints: an observer cannot tell who writes to whom.
 * Envelope (mailbox): ECIES — an ephemeral ECDH key + the recipient's ECDH key → HKDF → AES-256-GCM, AAD = topic.
 * Inside: the sender's public keys and a body signed with its ECDSA key over `khod-friends/2|<topic>|<ECDH key>|<body>`
 * (the signature binds the recipient's topic, so a message cannot be moved to someone else's mailbox, and the
 * sender's ECDH key, so nobody can re-wrap a request with their own key — BUG-049).
 */
import { FRIEND_CODE_ALPHABET, formatFriendCode, friendCodeFromFingerprint, parseFriendCode } from '../../design/social.ts';
import { fingerprint, PEER_RE } from './room-p2p.ts';
import type { KeyValueStore } from './storage.ts';

export { formatFriendCode, friendCodeFromFingerprint, parseFriendCode, FRIEND_CODE_ALPHABET };

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = () => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('Браузер не поддерживает защищённые соединения (WebCrypto)');
  return s;
};

export function b64url(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function unb64url(s: string): Uint8Array<ArrayBuffer> | null {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const t = s.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}
async function sha256hex(s: string, bytes = 16): Promise<string> {
  const d = new Uint8Array(await subtle().digest('SHA-256', enc.encode(s) as BufferSource));
  return [...d.subarray(0, bytes)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// ------------------------------------------------------------------ identity

export interface FriendIdentity {
  /** ECDSA P-256 public key, SPKI base64url */
  pub: string;
  /** ECDH P-256 public key, SPKI base64url */
  dh: string;
  /** fingerprint of `pub` (k + 22 chars), the same function as the room identity */
  fp: string;
  /** 8-char friend code body */
  code: string;
  sign(data: string): Promise<string>;
  /** raw ECDH with someone's public key (base64url SPKI) */
  agree(theirDh: CryptoKey): Promise<ArrayBuffer>;
}

interface StoredIdentity {
  v: 1;
  pub: string;
  dh: string;
  sk: JsonWebKey;
  dk: JsonWebKey;
}
export const IDENTITY_KEY = 'friends.id.v1';
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;

async function fromStored(s: StoredIdentity): Promise<FriendIdentity> {
  const sk = await subtle().importKey('jwk', s.sk, ECDSA, false, ['sign']);
  const dk = await subtle().importKey('jwk', s.dk, ECDH, false, ['deriveBits']);
  const fp = fingerprint(s.pub);
  return {
    pub: s.pub,
    dh: s.dh,
    fp,
    code: friendCodeFromFingerprint(fp),
    async sign(data) {
      return b64url(new Uint8Array(await subtle().sign({ name: 'ECDSA', hash: 'SHA-256' }, sk, enc.encode(data) as BufferSource)));
    },
    agree(theirDh) {
      return subtle().deriveBits({ name: 'ECDH', public: theirDh }, dk, 256);
    },
  };
}
function validStored(x: unknown): x is StoredIdentity {
  const s = x as StoredIdentity;
  return !!s && s.v === 1 && typeof s.pub === 'string' && typeof s.dh === 'string' && !!s.sk && typeof s.sk === 'object' && !!s.dk && typeof s.dk === 'object';
}

export async function createIdentityRecord(): Promise<StoredIdentity> {
  const s = subtle();
  const sig = await s.generateKey(ECDSA, true, ['sign', 'verify']);
  const dh = await s.generateKey(ECDH, true, ['deriveBits']);
  return {
    v: 1,
    pub: b64url(new Uint8Array(await s.exportKey('spki', sig.publicKey))),
    dh: b64url(new Uint8Array(await s.exportKey('spki', dh.publicKey))),
    sk: await s.exportKey('jwk', sig.privateKey),
    dk: await s.exportKey('jwk', dh.privateKey),
  };
}

/** The persistent identity of this profile: loaded from the store, created on first use. */
export async function loadIdentity(store: KeyValueStore): Promise<FriendIdentity> {
  const read = (): StoredIdentity | null => {
    try {
      const v = JSON.parse(store.get(IDENTITY_KEY) ?? 'null');
      return validStored(v) ? v : null;
    } catch {
      return null;
    }
  };
  let s = read();
  if (s) {
    try {
      return await fromStored(s);
    } catch {
      /* damaged record → a new identity */
    }
  }
  s = await createIdentityRecord();
  store.set(IDENTITY_KEY, JSON.stringify(s));
  // two tabs created one at the same moment: the one that is stored wins
  const again = read();
  return fromStored(again ?? s);
}

// ------------------------------------------------------------------ keys of others

const keyCache = new Map<string, Promise<CryptoKey | null>>();
function importPub(spki: string, alg: typeof ECDSA | typeof ECDH, usages: KeyUsage[]): Promise<CryptoKey | null> {
  const k = alg.name + '|' + spki;
  let p = keyCache.get(k);
  if (!p) {
    const raw = unb64url(spki);
    p = raw && raw.length >= 60 && raw.length <= 120 ? subtle().importKey('spki', raw as BufferSource, alg, false, usages).catch(() => null) : Promise.resolve(null);
    if (keyCache.size > 500) keyCache.clear();
    keyCache.set(k, p);
  }
  return p;
}
export async function verifySig(pub: string, sig: string, data: string): Promise<boolean> {
  const key = await importPub(pub, ECDSA, ['verify']);
  const raw = unb64url(sig);
  if (!key || !raw) return false;
  try {
    return await subtle().verify({ name: 'ECDSA', hash: 'SHA-256' }, key, raw as BufferSource, enc.encode(data) as BufferSource);
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ topics

export const TOPIC_ROOT = 'khod/f1';
/** order-independent hash of two fingerprints (16 bytes hex) */
export const pairTag = (a: string, b: string) => sha256hex(`khod-friends/v1 pair|${a < b ? a : b}|${a < b ? b : a}`);
/** mailbox topic prefix of a fingerprint */
export const mailboxPrefix = async (fp: string) => `${TOPIC_ROOT}/${await sha256hex('khod-friends/v1 mailbox|' + fp)}`;
/** tag of a request sender on the code inbox */
export const requestTag = (fp: string) => sha256hex('khod-friends/v1 req|' + fp);

export const CODE_KDF_ITERATIONS = 100_000;
const codeCache = new Map<string, Promise<{ prefix: string; key: CryptoKey }>>();
/** Request inbox of a friend code: topic prefix + AES-GCM key from PBKDF2 (slow on purpose, memoized). */
export function codeInbox(code8: string, iterations = CODE_KDF_ITERATIONS): Promise<{ prefix: string; key: CryptoKey }> {
  const ck = `${iterations}|${code8}`;
  let p = codeCache.get(ck);
  if (!p) {
    p = (async () => {
      const s = subtle();
      const pw = await s.importKey('raw', enc.encode('KHOD-' + code8) as BufferSource, 'PBKDF2', false, ['deriveBits']);
      const base = await s.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('khod-friends/v1 code salt') as BufferSource, iterations }, pw, 256);
      const hk = await s.importKey('raw', base, 'HKDF', false, ['deriveBits', 'deriveKey']);
      const salt = new Uint8Array(0);
      const tid = new Uint8Array(await s.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('khod-friends/v1 inbox') as BufferSource }, hk, 128));
      const key = await s.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('khod-friends/v1 inbox key') as BufferSource }, hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      return { prefix: `${TOPIC_ROOT}/${[...tid].map((x) => x.toString(16).padStart(2, '0')).join('')}`, key };
    })();
    codeCache.set(ck, p);
    p.catch(() => codeCache.delete(ck));
  }
  return p;
}

// ------------------------------------------------------------------ envelopes

/** what a verified message tells the receiver */
export interface Opened {
  /** sender's ECDSA key, ECDH key, fingerprint */
  pub: string;
  dh: string;
  fp: string;
  body: Record<string, unknown>;
}
/** raw payloads bigger than this are dropped unread */
export const MAX_FRIEND_PAYLOAD = 6000;
const TOKEN = /^[A-Za-z0-9_-]{16,200}$/;
/**
 * Signed data: the topic, the sender's ECDH key and the body. The ECDH key must be inside the signature (BUG-049):
 * the code inbox key is known to anyone with the code, so an unsigned `d` could be swapped by a third person and
 * everything sealed for «the friend» would be readable by her.
 */
const sigData = (topic: string, d: string, b: string) => `khod-friends/2|${topic}|${d}|${b}`;

async function aesSeal(key: CryptoKey, topic: string, plain: string): Promise<Uint8Array> {
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(topic) as BufferSource }, key, enc.encode(plain) as BufferSource));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return out;
}
async function aesOpen(key: CryptoKey, topic: string, raw: Uint8Array): Promise<string | null> {
  if (raw.length < 12 + 16) return null;
  try {
    return dec.decode(await subtle().decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12) as BufferSource, additionalData: enc.encode(topic) as BufferSource }, key, raw.subarray(12) as BufferSource));
  } catch {
    return null;
  }
}
async function inner(me: FriendIdentity, topic: string, body: Record<string, unknown>): Promise<string> {
  const b = JSON.stringify(body);
  return JSON.stringify({ s: me.pub, d: me.dh, b, g: await me.sign(sigData(topic, me.dh, b)) });
}
/** parse + verify the signed inner part */
async function openInner(topic: string, text: string | null): Promise<Opened | null> {
  if (!text) return null;
  let m: unknown;
  try {
    m = JSON.parse(text);
  } catch {
    return null;
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const { s, d, b, g } = m as Record<string, unknown>;
  if (typeof s !== 'string' || !TOKEN.test(s) || typeof d !== 'string' || !TOKEN.test(d) || typeof g !== 'string' || !TOKEN.test(g) || typeof b !== 'string' || b.length > 3000) return null;
  let body: unknown;
  try {
    body = JSON.parse(b);
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (!(await verifySig(s, g, sigData(topic, d, b)))) return null;
  const fp = fingerprint(s);
  if (!PEER_RE.test(fp)) return null;
  return { pub: s, dh: d, fp, body: body as Record<string, unknown> };
}

async function eciesKey(shared: ArrayBuffer, info: string): Promise<CryptoKey> {
  const hk = await subtle().importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(info) as BufferSource }, hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** Seal a body for the owner of `theirDh` (mailbox). Payload: `e1.<ephemeral pub>.<iv‖ciphertext>`. */
export async function sealFor(me: FriendIdentity, theirDh: string, topic: string, body: Record<string, unknown>): Promise<string> {
  const them = await importPub(theirDh, ECDH, []);
  if (!them) throw new Error('bad key');
  const s = subtle();
  const eph = await s.generateKey(ECDH, true, ['deriveBits']);
  const shared = await s.deriveBits({ name: 'ECDH', public: them }, eph.privateKey, 256);
  const ephPub = b64url(new Uint8Array(await s.exportKey('spki', eph.publicKey)));
  const key = await eciesKey(shared, 'khod-friends/v1 ecies|' + ephPub + '|' + theirDh);
  return `e1.${ephPub}.${b64url(await aesSeal(key, topic, await inner(me, topic, body)))}`;
}
/** Open a mailbox payload addressed to `me`. Null for junk, wrong recipient, tampering or a bad signature. */
export async function openMine(me: FriendIdentity, topic: string, payload: string): Promise<Opened | null> {
  if (typeof payload !== 'string' || payload.length > MAX_FRIEND_PAYLOAD || !payload.startsWith('e1.')) return null;
  const parts = payload.split('.');
  if (parts.length !== 3 || !TOKEN.test(parts[1])) return null;
  const eph = await importPub(parts[1], ECDH, []);
  const raw = unb64url(parts[2]);
  if (!eph || !raw) return null;
  let shared: ArrayBuffer;
  try {
    shared = await me.agree(eph);
  } catch {
    return null;
  }
  const key = await eciesKey(shared, 'khod-friends/v1 ecies|' + parts[1] + '|' + me.dh);
  return openInner(topic, await aesOpen(key, topic, raw));
}

/** Seal a friend request for the code inbox (symmetric key from the code). Payload: `r1.<iv‖ciphertext>`. */
export async function sealRequest(me: FriendIdentity, key: CryptoKey, topic: string, body: Record<string, unknown>): Promise<string> {
  return 'r1.' + b64url(await aesSeal(key, topic, await inner(me, topic, body)));
}
export async function openRequest(key: CryptoKey, topic: string, payload: string): Promise<Opened | null> {
  if (typeof payload !== 'string' || payload.length > MAX_FRIEND_PAYLOAD || !payload.startsWith('r1.')) return null;
  const raw = unb64url(payload.slice(3));
  if (!raw) return null;
  return openInner(topic, await aesOpen(key, topic, raw));
}

/** «KHOD-7F3K-Q9ZD» of a fingerprint */
export const codeOf = (fp: string) => friendCodeFromFingerprint(fp);
export const displayCode = (fp: string) => formatFriendCode(friendCodeFromFingerprint(fp));
