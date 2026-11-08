// RESONANCE: a small lossless FLAC encoder in plain JavaScript (no dependencies, works offline).
//
// Why: browsers can decode FLAC but cannot encode it, and the fingerprint audio (docs/FINGERPRINTS.md) is stored as FLAC.
// What it does: 16-bit, 1 to 8 channels, fixed block size, per-frame stereo decorrelation (left/right, left/side, right/side, mid/side),
// constant (silence), fixed-predictor (order 0 to 4) and verbatim subframes, partitioned Rice coding. Output is a standard .flac that
// every decoder reads (browsers' decodeAudioData, ffmpeg, flac). It does not use linear prediction (LPC), so files are a little
// larger than the reference encoder's best setting; it is exact (lossless) either way.
//
// Use:  const bytes = ResonanceFlac.encode([left, right], 48000);          // Float32Array channels in -1..1 -> Uint8Array (.flac file)
//       const bytes = ResonanceFlac.encodeAudioBuffer(audioBuffer);        // the same, from a Web Audio AudioBuffer
// Samples are rounded to 16 bits as  round(x * 32768)  (clamped), so a browser decodes them back to exactly  int / 32768.
// ResonanceFlac.quantize(float32Array) returns those integers (Int16Array), the same values the encoder uses.
(function (root) {
  'use strict';

  const CRC8 = new Uint8Array(256), CRC16 = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i; for (let j = 0; j < 8; j++) c = (c & 0x80) ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff; CRC8[i] = c;
    let d = i << 8; for (let j = 0; j < 8; j++) d = (d & 0x8000) ? ((d << 1) ^ 0x8005) & 0xffff : (d << 1) & 0xffff; CRC16[i] = d;
  }
  const crc8 = (a, from, to) => { let c = 0; for (let i = from; i < to; i++) c = CRC8[c ^ a[i]]; return c; };
  const crc16 = (a, from, to) => { let c = 0; for (let i = from; i < to; i++) c = ((c << 8) & 0xffff) ^ CRC16[(c >> 8) ^ a[i]]; return c; };

  class Bits { // a bit writer (most significant bit first)
    constructor(cap) { this.buf = new Uint8Array(cap || 1 << 16); this.len = 0; this.acc = 0; this.n = 0; }
    grow(k) { if (this.len + k > this.buf.length) { const nb = new Uint8Array(Math.max(this.buf.length * 2, this.len + k)); nb.set(this.buf); this.buf = nb; } }
    put(v, bits) { // 0 <= bits <= 24, 0 <= v < 2^bits
      this.acc = (this.acc << bits) | v; this.n += bits;
      if (this.n >= 8) { this.grow(4); while (this.n >= 8) { this.n -= 8; this.buf[this.len++] = (this.acc >>> this.n) & 0xff; } this.acc &= (1 << this.n) - 1; }
    }
    put32(v, bits) { if (bits > 24) { this.put(Math.floor(v / 2 ** (bits - 16)) & ((1 << (bits - 16)) - 1), bits - 16); this.put(v & 0xffff, 16); } else this.put(v & ((1 << bits) - 1), bits); } // v may be negative (two's complement) or up to 32 bits
    unary(q) { while (q >= 23) { this.put(0, 23); q -= 23; } this.put(1, q + 1); } // q zeros then a one
    align() { if (this.n) this.put(0, 8 - this.n); }
  }

  const zig = (r) => ((r << 1) ^ (r >> 31)) >>> 0;
  const log2floor = (x) => (x < 1 ? 0 : 31 - Math.clz32(Math.floor(x)));

  /** quantize floats (-1..1) to 16-bit integers: the same rounding is used everywhere, so the decoded floats are exactly int/32768 */
  function quantize(f) { const o = new Int16Array(f.length); for (let i = 0; i < f.length; i++) { const v = Math.round(f[i] * 32768); o[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v; } return o; }

  // ---- analysing one subframe (how many bits would it take, and how) ----
  const scratch = []; for (let i = 0; i < 5; i++) scratch.push(null);
  function res(n) { if (!scratch[0] || scratch[0].length < n) for (let i = 0; i < 5; i++) scratch[i] = new Int32Array(n); return scratch; }

  function riceBest(r, p, n) { // best partitioning of residuals r[p..n-1] -> { bits, po, ks }
    let maxPo = 0; while (maxPo < 6 && n % (2 << maxPo) === 0 && (n >> (maxPo + 1)) > 4) maxPo++;
    const parts = 1 << maxPo, sz = n >> maxPo;
    const sum = new Float64Array(parts), cnt = new Float64Array(parts);
    for (let i = p; i < n; i++) { const j = (i / sz) | 0; sum[j] += zig(r[i]); cnt[j]++; }
    let best = null;
    let s = sum, c = cnt;
    for (let po = maxPo; po >= 0; po--) {
      let bits = 4 + 2, ks = new Uint8Array(1 << po);
      for (let j = 0; j < (1 << po); j++) {
        const S = s[j], C = c[j]; let k = 0, cost = 0;
        if (C > 0) {
          const k0 = Math.min(30, log2floor(S / C)), k1 = Math.max(0, k0 - 1);
          const c0 = C * (k0 + 1) + S / 2 ** k0, c1 = C * (k1 + 1) + S / 2 ** k1;
          if (c1 < c0) { k = k1; cost = c1; } else { k = k0; cost = c0; }
        }
        ks[j] = k; bits += 5 + cost;
      }
      if (!best || bits < best.bits) best = { bits, po, ks };
      if (po > 0) { const ns = new Float64Array(1 << (po - 1)), nc = new Float64Array(1 << (po - 1)); for (let j = 0; j < ns.length; j++) { ns[j] = s[2 * j] + s[2 * j + 1]; nc[j] = c[2 * j] + c[2 * j + 1]; } s = ns; c = nc; }
    }
    return best;
  }

  /** plan one subframe: x (Int32Array, n samples, bps bits each) -> { kind, order, bits, rice } */
  function plan(x, n, bps) {
    let same = true; for (let i = 1; i < n; i++) if (x[i] !== x[0]) { same = false; break; }
    if (same) return { kind: 'const', bits: 8 + bps };
    let bestPlan = { kind: 'verbatim', bits: 8 + n * bps };
    const R = res(n); R[0].set(x.subarray(0, n));
    const sums = [];
    for (let o = 0; o <= 4; o++) {
      if (o > 0 && n <= o + 1) break;
      if (o > 0) { const a = R[o - 1], b = R[o]; for (let i = o; i < n; i++) b[i] = a[i] - a[i - 1]; }
      let t = 0; const b = R[o]; for (let i = o; i < n; i++) t += b[i] < 0 ? -b[i] : b[i];
      sums.push([t, o]);
    }
    sums.sort((a, b) => a[0] - b[0]);
    for (const [, o] of sums.slice(0, 2)) {
      const rb = riceBest(R[o], o, n), bits = 8 + o * bps + rb.bits;
      if (bits < bestPlan.bits) bestPlan = { kind: 'fixed', order: o, bits, rice: rb };
    }
    return bestPlan;
  }

  function writeSub(w, x, n, bps, pl) {
    if (pl.kind === 'const') { w.put(0, 8); w.put32(x[0], bps); return; }
    if (pl.kind === 'verbatim') { w.put(1 << 1, 8); for (let i = 0; i < n; i++) w.put32(x[i], bps); return; }
    const o = pl.order; w.put((8 + o) << 1, 8);
    const R = res(n); R[0].set(x.subarray(0, n)); for (let k = 1; k <= o; k++) { const a = R[k - 1], b = R[k]; for (let i = k; i < n; i++) b[i] = a[i] - a[i - 1]; }
    const r = R[o]; for (let i = 0; i < o; i++) w.put32(x[i], bps);
    const { po, ks } = pl.rice; w.put(1, 2); w.put(po, 4);
    const sz = n >> po; let i = o;
    for (let j = 0; j < (1 << po); j++) {
      const k = ks[j]; w.put(k, 5); const end = (j + 1) * sz;
      for (; i < end; i++) { const u = zig(r[i]); const q = u >>> k; w.unary(q); if (k) { if (k > 24) w.put32(u & ((2 ** k) - 1), k); else w.put(u & ((1 << k) - 1), k); } }
    }
  }

  function utf8Number(v) { // the frame number, coded like UTF-8
    if (v < 0x80) return [v];
    const nb = v < 0x800 ? 2 : v < 0x10000 ? 3 : v < 0x200000 ? 4 : v < 0x4000000 ? 5 : 6, out = [];
    out.push(((0xff << (8 - nb)) & 0xff) | Math.floor(v / 2 ** (6 * (nb - 1))));
    for (let i = 1; i < nb; i++) out.push(0x80 | (Math.floor(v / 2 ** (6 * (nb - 1 - i))) & 0x3f));
    return out;
  }

  /** channels: array of Float32Array (same length); sampleRate in Hz; opts.blockSize (default 4096). Returns the .flac file as a Uint8Array. */
  function encode(channels, sampleRate, opts) {
    const nch = channels.length; if (nch < 1 || nch > 8) throw new Error('FLAC: 1 to 8 channels');
    const total = channels[0].length; for (const c of channels) if (c.length !== total) throw new Error('FLAC: channels differ in length');
    if (!(sampleRate > 0 && sampleRate < 1048576)) throw new Error('FLAC: bad sample rate');
    const BS = (opts && opts.blockSize) || 4096, bps = 16;
    const q = channels.map(quantize);
    const out = new Bits(Math.max(1 << 16, total * nch));
    const sizes = []; let minF = 1e9, maxF = 0;
    const X = []; for (let c = 0; c < nch; c++) X.push(new Int32Array(BS));
    const M = new Int32Array(BS), S = new Int32Array(BS);
    let frame = 0;
    for (let pos = 0; pos < total; pos += BS, frame++) {
      const n = Math.min(BS, total - pos);
      for (let c = 0; c < nch; c++) { const a = X[c], s = q[c]; for (let i = 0; i < n; i++) a[i] = s[pos + i]; }
      let assign = nch - 1, subs; // channel assignment code (0..7 independent; 8 left/side, 9 right/side, 10 mid/side)
      if (nch === 2) {
        const L = X[0], Rr = X[1]; for (let i = 0; i < n; i++) { S[i] = L[i] - Rr[i]; M[i] = (L[i] + Rr[i]) >> 1; }
        const pL = plan(L, n, bps), pR = plan(Rr, n, bps), pM = plan(M, n, bps), pS = plan(S, n, bps + 1);
        const opts4 = [[pL.bits + pR.bits, 1, [[L, pL, bps], [Rr, pR, bps]]], [pL.bits + pS.bits, 8, [[L, pL, bps], [S, pS, bps + 1]]], [pS.bits + pR.bits, 9, [[S, pS, bps + 1], [Rr, pR, bps]]], [pM.bits + pS.bits, 10, [[M, pM, bps], [S, pS, bps + 1]]]];
        opts4.sort((a, b) => a[0] - b[0]); assign = opts4[0][1]; subs = opts4[0][2];
      } else { subs = []; for (let c = 0; c < nch; c++) subs.push([X[c], plan(X[c], n, bps), bps]); }
      // frame header
      const h = [0xff, 0xf8];
      const bsCode = n === 4096 ? 12 : n <= 256 ? 6 : 7;
      h.push((bsCode << 4) | 0, (assign << 4) | 0);
      h.push(...utf8Number(frame));
      if (bsCode === 6) h.push(n - 1); else if (bsCode === 7) h.push((n - 1) >> 8, (n - 1) & 0xff);
      h.push(crc8(h, 0, h.length));
      const start = out.len; out.grow(h.length); for (const b of h) out.buf[out.len++] = b;
      for (const [x, pl, b] of subs) writeSub(out, x, n, b, pl);
      out.align(); out.grow(2);
      const cc = crc16(out.buf, start, out.len); out.buf[out.len++] = cc >> 8; out.buf[out.len++] = cc & 0xff;
      const fs = out.len - start; sizes.push(fs); if (fs < minF) minF = fs; if (fs > maxF) maxF = fs;
    }
    // stream header: "fLaC" + STREAMINFO (34 bytes)
    const head = new Uint8Array(4 + 4 + 34); head.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34]);
    const dv = new DataView(head.buffer); let o = 8;
    const sbs = Math.max(16, Math.min(BS, total || BS)); dv.setUint16(o, sbs); dv.setUint16(o + 2, sbs); o += 4; // the stream header declares at least 16; the last block may be shorter
    dv.setUint8(o, minF >> 16); dv.setUint16(o + 1, minF & 0xffff); dv.setUint8(o + 3, maxF >> 16); dv.setUint16(o + 4, maxF & 0xffff); o += 6;
    // 20 bits sample rate, 3 bits channels-1, 5 bits bps-1, 36 bits total samples
    dv.setUint32(o, (sampleRate << 12) | ((nch - 1) << 9) | ((bps - 1) << 4) | (Math.floor(total / 2 ** 32) & 0xf)); dv.setUint32(o + 4, total >>> 0); // the MD5 signature (16 bytes) stays zero: "unknown"
    const file = new Uint8Array(head.length + out.len); file.set(head); file.set(out.buf.subarray(0, out.len), head.length);
    return file;
  }

  function encodeAudioBuffer(buf, opts) { const ch = []; for (let c = 0; c < buf.numberOfChannels; c++) ch.push(buf.getChannelData(c)); return encode(ch, buf.sampleRate, opts); }

  const api = { encode, encodeAudioBuffer, quantize };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.ResonanceFlac = api;
})(typeof window !== 'undefined' ? window : globalThis);
