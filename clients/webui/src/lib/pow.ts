// Registration proof of work (vibe-topics #72): the pure solver, shared
// by the Web Worker and the tests. The BFF signs a challenge, and the
// browser finds n such that sha256(salt + n) equals it (the ALTCHA
// protocol). No DOM or network here.

import { type CaptchaChallenge, isChallenge } from './challenge'

// The challenge's shape and checks live in challenge.ts, so the main
// bundle can use them without pulling in this solver (#49 review R2 F7).
export { type CaptchaChallenge, encodeProof, isChallenge, MAX_NUMBER } from './challenge'

// A synchronous SHA-256 for short inputs. crypto.subtle.digest is one
// awaited call per hash, and at ~40µs of async overhead each, the
// default 100k search took up to 4s. This loop needs no await, and
// pow.test.ts checks it against crypto.subtle.
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])
const IV = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19])
const W = new Uint32Array(64)
const H = new Uint32Array(8)

// compress runs one 64-byte block at off through the state in h.
function compress(h: Uint32Array, view: DataView, off: number): void {
  for (let i = 0; i < 16; i++) W[i] = view.getUint32(off + i * 4)
  for (let i = 16; i < 64; i++) {
    const a = W[i - 15], b = W[i - 2]
    const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3)
    const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10)
    W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0
  }
  let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7]
  for (let i = 0; i < 64; i++) {
    const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
    const t1 = (hh + S1 + ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0
    const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
    const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) | 0
    hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0
  }
  h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh
}

// pad writes SHA-256 padding for a message of total bytes, whose last
// partial block starts at the beginning of view: 0x80, zeros, then the
// bit length as a 64-bit big-endian. It returns the padded length.
function pad(view: DataView, used: number, total: number): number {
  const len = used + 9 <= 64 ? 64 : 128
  for (let i = used; i < len; i++) view.setUint8(i, 0)
  view.setUint8(used, 0x80)
  view.setUint32(len - 4, total * 8)
  view.setUint32(len - 8, Math.floor((total * 8) / 2 ** 32))
  return len
}

// sha256 is the plain one-shot hash, kept simple as the oracle that
// pow.test.ts checks the solver's midstate path against.
export function sha256(msg: Uint8Array): Uint8Array {
  const full = msg.length - (msg.length % 64)
  const view = new DataView(msg.buffer, msg.byteOffset, msg.byteLength)
  H.set(IV)
  for (let off = 0; off < full; off += 64) compress(H, view, off)
  const tail = new Uint8Array(128)
  tail.set(msg.subarray(full))
  const tv = new DataView(tail.buffer)
  const len = pad(tv, msg.length - full, msg.length)
  for (let off = 0; off < len; off += 64) compress(H, tv, off)
  const out = new Uint8Array(32)
  const ov = new DataView(out.buffer)
  for (let i = 0; i < 8; i++) ov.setUint32(i * 4, H[i])
  return out
}

// Hasher hashes salt + n for successive n without allocating. The salt
// is fixed, so its full 64-byte blocks are compressed once (the
// midstate); each candidate then costs only its last one or two blocks,
// written into a reused buffer. The padding is rewritten only when the
// digit count changes.
export class Hasher {
  private readonly mid = new Uint32Array(8)
  private readonly tail = new Uint8Array(128)
  private readonly view = new DataView(this.tail.buffer)
  private readonly rem: number
  private readonly saltLen: number
  private digits = 0
  private limit = 0 // 10 ** digits: n at or above it needs another digit
  private blocks = 0
  readonly state = new Uint32Array(8)

  constructor(salt: Uint8Array) {
    const full = salt.length - (salt.length % 64)
    const sv = new DataView(salt.buffer, salt.byteOffset, salt.byteLength)
    this.mid.set(IV)
    for (let off = 0; off < full; off += 64) compress(this.mid, sv, off)
    this.tail.set(salt.subarray(full))
    this.rem = salt.length - full
    this.saltLen = salt.length
  }

  // hash leaves sha256(salt + String(n)) in state, as eight big-endian
  // words. n must be a non-negative integer.
  hash(n: number): void {
    if (n >= this.limit || n < this.limit / 10) {
      let d = 1
      while (n >= 10 ** d) d++
      this.digits = d
      this.limit = 10 ** d
      this.blocks = pad(this.view, this.rem + d, this.saltLen + d) / 64
    }
    const d = this.digits
    for (let i = this.rem + d - 1, m = n; i >= this.rem; i--, m = Math.floor(m / 10)) this.tail[i] = 48 + (m % 10)
    this.state.set(this.mid)
    for (let b = 0; b < this.blocks; b++) compress(this.state, this.view, b * 64)
  }
}

// solve returns the number that solves ch, or null if none up to
// maxnumber does (or ch is not a valid challenge). It compares digest
// words, never hex strings, to keep the loop cheap. It is synchronous
// and CPU-bound, which is why the web UI runs it in a Worker.
export function solve(ch: CaptchaChallenge): number | null {
  if (!isChallenge(ch)) return null
  const target = new Uint32Array(8)
  for (let i = 0; i < 8; i++) target[i] = parseInt(ch.challenge.slice(i * 8, i * 8 + 8), 16)
  const h = new Hasher(new TextEncoder().encode(ch.salt))
  const st = h.state
  for (let n = 0; n <= ch.maxnumber; n++) {
    h.hash(n)
    if (st[0] === target[0] && st[1] === target[1] && st[2] === target[2] && st[3] === target[3] &&
        st[4] === target[4] && st[5] === target[5] && st[6] === target[6] && st[7] === target[7]) return n
  }
  return null
}
