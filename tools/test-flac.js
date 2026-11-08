#!/usr/bin/env node
// Self-test for public/flac-encoder.js:  npm run test-flac
// Encodes a set of tricky signals, decodes the files again with a small independent decoder written for this test (it checks every
// frame's CRC-8 and CRC-16 and rebuilds every sample), and requires the samples to be identical. If ffmpeg happens to be installed it
// also asks ffmpeg to decode each file as a second opinion (it is not needed).
const fs = require('fs'), os = require('os'), path = require('path'), { execSync } = require('child_process');
const F = require('../public/flac-encoder.js');

const T8 = new Uint8Array(256), T16 = new Uint16Array(256);
for (let i = 0; i < 256; i++) { let c = i; for (let j = 0; j < 8; j++) c = (c & 0x80) ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff; T8[i] = c; let d = i << 8; for (let j = 0; j < 8; j++) d = (d & 0x8000) ? ((d << 1) ^ 0x8005) & 0xffff : (d << 1) & 0xffff; T16[i] = d; }
const c8 = (a, s, e) => { let c = 0; for (let i = s; i < e; i++) c = T8[c ^ a[i]]; return c; };
const c16 = (a, s, e) => { let c = 0; for (let i = s; i < e; i++) c = ((c << 8) & 0xffff) ^ T16[(c >> 8) ^ a[i]]; return c; };

function decode(b) {
  const fail = (m) => { throw new Error(m); };
  if (String.fromCharCode(b[0], b[1], b[2], b[3]) !== 'fLaC') fail('no fLaC marker');
  let p = 4, last = false, info = null;
  while (!last) { last = !!(b[p] & 0x80); const type = b[p] & 0x7f, len = (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]; if (type === 0) { const dv = new DataView(b.buffer, b.byteOffset + p + 4, len); const w = dv.getUint32(10); info = { sr: w >>> 12, ch: ((w >> 9) & 7) + 1, bps: ((w >> 4) & 31) + 1, total: (w & 15) * 2 ** 32 + dv.getUint32(14) }; } p += 4 + len; }
  if (!info) fail('no STREAMINFO');
  const out = []; for (let c = 0; c < info.ch; c++) out.push(new Int32Array(info.total));
  let done = 0;
  while (done < info.total) {
    const start = p; let bit = p * 8;
    const rd = (n) => { let v = 0; for (let i = 0; i < n; i++, bit++) v = v * 2 + ((b[bit >> 3] >> (7 - (bit & 7))) & 1); return v; };
    const rs = (n) => { const v = rd(n); return v >= 2 ** (n - 1) ? v - 2 ** n : v; };
    if (rd(14) !== 0x3ffe) fail('bad frame sync at byte ' + start); rd(1); rd(1);
    const bsc = rd(4), src = rd(4), asg = rd(4), ssc = rd(3); rd(1);
    if (src !== 0 || ssc !== 0) fail('unexpected rate/size code'); // this encoder always takes them from STREAMINFO
    let first = rd(8), nb = 0; if (first >= 0xc0) { nb = first >= 0xfc ? 5 : first >= 0xf8 ? 4 : first >= 0xf0 ? 3 : first >= 0xe0 ? 2 : 1; for (let i = 0; i < nb; i++) rd(8); }
    const n = bsc === 12 ? 4096 : bsc === 6 ? rd(8) + 1 : bsc === 7 ? rd(16) + 1 : fail('block size code ' + bsc);
    const hdrEnd = bit >> 3; if (rd(8) !== c8(b, start, hdrEnd)) fail('header CRC-8 mismatch');
    const chans = asg < 8 ? asg + 1 : 2; const subs = [];
    for (let c = 0; c < chans; c++) {
      const bps = info.bps + ((asg === 8 && c === 1) || (asg === 9 && c === 0) || (asg === 10 && c === 1) ? 1 : 0); const x = new Int32Array(n);
      rd(1); const type = rd(6); if (rd(1)) fail('wasted bits not supported');
      if (type === 0) { const v = rs(bps); x.fill(v); }
      else if (type === 1) for (let i = 0; i < n; i++) x[i] = rs(bps);
      else if (type >= 8 && type <= 12) {
        const o = type - 8; for (let i = 0; i < o; i++) x[i] = rs(bps);
        const method = rd(2); if (method > 1) fail('rice method'); const po = rd(4), pb = method ? 5 : 4;
        for (let j = 0; j < (1 << po); j++) {
          const k = rd(pb), end = (j + 1) * (n >> po); for (let i = j === 0 ? o : j * (n >> po); i < end; i++) { let q = 0; while (!rd(1)) q++; const u = q * 2 ** k + (k ? rd(k) : 0); const r = u % 2 ? -(u + 1) / 2 : u / 2;
            let pred = 0; if (o === 1) pred = x[i - 1]; else if (o === 2) pred = 2 * x[i - 1] - x[i - 2]; else if (o === 3) pred = 3 * x[i - 1] - 3 * x[i - 2] + x[i - 3]; else if (o === 4) pred = 4 * x[i - 1] - 6 * x[i - 2] + 4 * x[i - 3] - x[i - 4]; x[i] = pred + r; }
        }
      } else fail('subframe type ' + type);
      subs.push(x);
    }
    if (bit & 7) bit += 8 - (bit & 7); const end = bit >> 3; if (rd(16) !== c16(b, start, end)) fail('frame CRC-16 mismatch');
    for (let i = 0; i < n; i++) {
      if (asg < 8) for (let c = 0; c < chans; c++) out[c][done + i] = subs[c][i];
      else { const a = subs[0][i], s = subs[1][i]; let L, R; if (asg === 8) { L = a; R = a - s; } else if (asg === 9) { L = a + s; R = s; } else { const m = (a * 2) | (s & 1); L = (m + s) >> 1; R = (m - s) >> 1; } out[0][done + i] = L; out[1][done + i] = R; }
    }
    done += n; p = end + 2;
  }
  return { info, channels: out };
}

let seed = 7; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;
const mk = (name, n, fn) => { const L = new Float32Array(n), R = new Float32Array(n); for (let i = 0; i < n; i++) { const [a, b] = fn(i); L[i] = a; R[i] = b; } return [name, [L, R]]; };
const cases = [
  mk('silence', 100000, () => [0, 0]),
  mk('sine + noise', 200001, (i) => [0.5 * Math.sin(i * 0.05) + 0.01 * rnd(), 0.4 * Math.sin(i * 0.05 + 1) + 0.01 * rnd()]),
  mk('full-scale white noise', 50000, () => [rnd(), rnd()]),
  mk('clipping square wave (over full scale)', 30000, (i) => [i % 200 < 100 ? 1.5 : -1.5, i % 200 < 100 ? -1 : 1]),
  mk('identical channels', 70000, (i) => { const v = 0.3 * Math.sin(i * 0.01); return [v, v]; }),
  mk('7 samples', 7, (i) => [i / 10, -i / 10]),
  mk('exactly one block', 4096, (i) => [Math.sin(i * 0.1), Math.cos(i * 0.1)]),
  mk('one block and one sample', 4097, (i) => [Math.sin(i * 0.1), Math.cos(i * 0.1)]),
  mk('decaying tail into silence', 90000, (i) => { const e = Math.exp(-i / 9000); return [0.8 * e * Math.sin(i * 0.07), 0.8 * e * Math.sin(i * 0.071)]; }),
];
let bad = 0, haveFfmpeg = true; try { execSync('ffmpeg -version', { stdio: 'ignore' }); } catch { haveFfmpeg = false; }
for (const [name, ch] of cases) {
  let note = '', ok = true, bytes;
  try {
    bytes = F.encode(ch, 48000); const d = decode(bytes);
    if (d.info.total !== ch[0].length || d.info.ch !== 2 || d.info.sr !== 48000 || d.info.bps !== 16) throw new Error('stream info wrong');
    for (let c = 0; c < 2; c++) { const q = F.quantize(ch[c]); for (let i = 0; i < q.length; i++) if (d.channels[c][i] !== q[i]) throw new Error(`sample ${i} of channel ${c}: ${d.channels[c][i]} instead of ${q[i]}`); }
    if (haveFfmpeg) { const f = path.join(os.tmpdir(), 'resonance-flac-test.flac'); fs.writeFileSync(f, bytes); try { execSync(`ffmpeg -v error -y -i "${f}" -f null -`, { stdio: 'pipe' }); note = ' (ffmpeg agrees)'; } catch (e) { throw new Error('ffmpeg rejected the file: ' + String(e.stderr).slice(0, 100)); } }
  } catch (e) { ok = false; note = ' ' + e.message; }
  if (!ok) bad++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(40)}${bytes ? ' ' + (bytes.length / 1024).toFixed(0).padStart(5) + ' KB (' + Math.round(100 * bytes.length / (ch[0].length * 4)) + '% of WAV)' : ''}${note}`);
}
console.log(bad ? `\n${bad} FAILED` : '\nALL PASS: every file decodes to exactly the samples that went in.');
process.exit(bad ? 1 : 0);
