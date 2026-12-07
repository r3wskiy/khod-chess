/**
 * Seat tokens for online play: a per-game secret and a hash chain (Lamport style).
 *
 * At seat creation a player draws a random secret S and publishes link 0 = H^N(S) (N = CHAIN_LEN).
 * Every time the player opens the game in a new document (reload, new tab) it publishes the next link
 * H^(N−i)(S) with a larger index i. Anyone can verify that a link with index i is a preimage of an earlier
 * link j < i (`H^(i−j)(link_i) = link_j`), but only the holder of S can produce a link with an index that
 * has never been published. Copying a published link gives at most the same index, never a larger one.
 *
 * H = SHA-256 truncated to 128 bits. The implementation is synchronous (presence handling is synchronous).
 */

export const CHAIN_LEN = 1024;
export const LINK_RE = /^[0-9a-f]{32}$/;

// ------------------------------------------------------------ SHA-256 (sync, small inputs)

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
  0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
  0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const W = new Uint32Array(64);

/** SHA-256 of a byte array → 32 bytes. */
export function sha256(msg: Uint8Array): Uint8Array {
  const len = msg.length;
  const blocks = Math.ceil((len + 9) / 64);
  const buf = new Uint8Array(blocks * 64);
  buf.set(msg);
  buf[len] = 0x80;
  const bits = len * 8;
  const dv = new DataView(buf.buffer);
  dv.setUint32(buf.length - 4, bits >>> 0);
  dv.setUint32(buf.length - 8, Math.floor(bits / 2 ** 32));
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a, h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  for (let b = 0; b < blocks; b++) {
    for (let t = 0; t < 16; t++) W[t] = dv.getUint32(b * 64 + t * 4);
    for (let t = 16; t < 64; t++) {
      const x = W[t - 15];
      const y = W[t - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      W[t] = (W[t - 16] + s0 + W[t - 7] + s1) | 0;
    }
    let a = h0, bb = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let t = 0; t < 64; t++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[t] + W[t]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & bb) ^ (a & c) ^ (bb & c);
      const t2 = (S0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = bb;
      bb = a;
      a = (t1 + t2) | 0;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + bb) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((v, i) => ov.setUint32(i * 4, v >>> 0));
  return out;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
function unhex(s: string): Uint8Array {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}
/** One chain step: first 16 bytes of SHA-256, as 32 hex chars. */
function step(v: string): string {
  return hex(sha256(unhex(v)).subarray(0, 16));
}
function stepN(v: string, n: number): string {
  for (let i = 0; i < n; i++) v = step(v);
  return v;
}

// ------------------------------------------------------------ chain API

/** A fresh 128-bit secret (hex). */
export function newSecret(): string {
  const b = new Uint8Array(16);
  try {
    globalThis.crypto.getRandomValues(b);
  } catch {
    for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
  }
  return hex(b);
}

const linkCache = new Map<string, string>();
/** Link `i` (0 = the commitment) of the chain of `secret`: H^(CHAIN_LEN − i)(secret). */
export function chainLink(secret: string, i: number): string {
  if (!LINK_RE.test(secret) || !Number.isInteger(i) || i < 0 || i >= CHAIN_LEN) throw new Error('bad chain link');
  const key = secret + ':' + i;
  let v = linkCache.get(key);
  if (!v) {
    v = stepN(secret, CHAIN_LEN - i);
    if (linkCache.size > 64) linkCache.clear();
    linkCache.set(key, v);
  }
  return v;
}

const verifyCache = new Map<string, boolean>();
/**
 * Is (`i`, `v`) a later link of the chain whose link `anchorI` is `anchorV`? Requires i > anchorI.
 * Equal indices are never "later": a copied link does not prove anything.
 */
export function isLaterLink(anchorI: number, anchorV: string, i: number, v: string): boolean {
  if (!Number.isInteger(i) || !Number.isInteger(anchorI) || i <= anchorI || i >= CHAIN_LEN || anchorI < 0) return false;
  if (!LINK_RE.test(v) || !LINK_RE.test(anchorV)) return false;
  const key = `${anchorI}:${anchorV}:${i}:${v}`;
  const hit = verifyCache.get(key);
  if (hit !== undefined) return hit;
  const ok = stepN(v, i - anchorI) === anchorV;
  if (verifyCache.size > 256) verifyCache.clear();
  verifyCache.set(key, ok);
  return ok;
}
