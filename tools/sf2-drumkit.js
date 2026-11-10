#!/usr/bin/env node
// SoundFont drum kit (.sf2) -> RESONANCE drum kit, no dependencies.
//
//   node tools/sf2-drumkit.js <file.sf2> <kit-id> ["Kit name"]
//
// Cuts every recording of the soundfont's first preset out as a mono 16-bit WAV in drumkits/<kit-id>/ and writes drumkits/<kit-id>/kit.json:
// { name, source, pads: [{ key, keyLo, keyHi, name, file, root, rate, ms }] }, one pad per key zone, in key order. A drum kit plays the pad for a note
// by key; the recording is repitched from `root` only when asked to. Stereo samples are written as the left channel. Loop points are ignored (drums are one-shots).
// Licence: these are your own purchased samples. drumkits/ is git-ignored on purpose; do not publish them.
const fs = require('fs'), path = require('path');
const [, , file, id, nameArg] = process.argv;
if (!file || !/^[a-z0-9-]{1,48}$/.test(id || '')) { console.error('usage: node tools/sf2-drumkit.js <file.sf2> <kit-id> ["Kit name"]'); process.exit(1); }
const b = fs.readFileSync(file), tag = (o) => b.toString('latin1', o, o + 4), cstr = (o, n) => b.toString('latin1', o, o + n).split('\0')[0].trim();
if (tag(0) !== 'RIFF' || tag(8) !== 'sfbk') { console.error('not a .sf2 file'); process.exit(1); }
let smpl = null; const pd = {};
(function walk(o, end) { while (o + 8 <= end) { const cid = tag(o), sz = b.readUInt32LE(o + 4), s = o + 8; if (cid === 'LIST') { const ty = tag(s); if (ty === 'sdta' || ty === 'pdta') walk(s + 4, s + sz); } else if (cid === 'smpl') smpl = s; else if (['phdr', 'pbag', 'pgen', 'inst', 'ibag', 'igen', 'shdr'].includes(cid)) pd[cid] = { o: s, n: sz }; o = s + sz + (sz & 1); } })(12, b.length);
const rec = (k, size, fn) => { const r = []; for (let i = 0; i + size <= pd[k].n; i += size) r.push(fn(pd[k].o + i)); return r; };
const phdr = rec('phdr', 38, (o) => ({ name: cstr(o, 20), bag: b.readUInt16LE(o + 24) })), inst = rec('inst', 22, (o) => ({ name: cstr(o, 20), bag: b.readUInt16LE(o + 20) }));
const bag = (k) => rec(k, 4, (o) => ({ gen: b.readUInt16LE(o) })), gen = (k) => rec(k, 4, (o) => ({ op: b.readUInt16LE(o), lo: b[o + 2], hi: b[o + 3], v: b.readInt16LE(o + 2), u: b.readUInt16LE(o + 2) }));
const pbag = bag('pbag'), pgen = gen('pgen'), ibag = bag('ibag'), igen = gen('igen');
const shdr = rec('shdr', 46, (o) => ({ name: cstr(o, 20), start: b.readUInt32LE(o + 20), end: b.readUInt32LE(o + 24), rate: b.readUInt32LE(o + 36), pitch: b[o + 40], corr: b.readInt8(o + 41) })).slice(0, -1);
const zones = (bags, gens, from, to) => { const out = []; for (let z = from; z < to; z++) { const g = {}; for (let i = bags[z].gen; i < bags[z + 1].gen; i++) g[gens[i].op] = gens[i]; out.push(g); } return out; };
const rng = (g, op) => (g && g[op] ? [g[op].lo, g[op].hi] : null), isect = (a, c) => { const x = a || [0, 127], y = c || [0, 127], lo = Math.max(x[0], y[0]), hi = Math.min(x[1], y[1]); return lo <= hi ? [lo, hi] : null; };
const pz = zones(pbag, pgen, phdr[0].bag, phdr[1].bag), pg = pz.length && !pz[0][41] ? pz[0] : null, regions = [];
for (const z of pz) {
  if (!z[41]) continue; const ins = inst[z[41].u], iz = zones(ibag, igen, ins.bag, inst[z[41].u + 1].bag), ig = iz.length && !iz[0][53] ? iz[0] : null, pkey = isect(rng(pg, 43), rng(z, 43));
  for (const q of iz) { if (!q[53]) continue; const key = isect(isect(rng(ig, 43), rng(q, 43)), pkey), get = (op) => q[op] || (ig && ig[op]) || null; if (!key) continue; const s = shdr[q[53].u]; regions.push({ key, s, sample: q[53].u, root: get(58) && get(58).v >= 0 ? get(58).v : s.pitch, vel: isect(isect(rng(ig, 44), rng(q, 44)), isect(rng(pg, 44), rng(z, 44))) || [0, 127] }); }
}
regions.sort((a, c) => a.key[0] - c.key[0] || a.vel[0] - c.vel[0]);
const dir = path.join(__dirname, '..', 'drumkits', id); fs.mkdirSync(dir, { recursive: true });
const NOTE = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'], nn = (n) => NOTE[n % 12] + (Math.floor(n / 12) - 1), slug = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'sample';
const wav = (pcm, rate) => { const h = Buffer.alloc(44), d = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength); h.write('RIFF', 0); h.writeUInt32LE(36 + d.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(d.length, 40); return Buffer.concat([h, d]); };
const written = new Map(), pads = [];
for (const r of regions) {
  if (!written.has(r.sample)) {
    const s = r.s, n = Math.max(1, s.end - s.start), pcm = new Int16Array(n); for (let i = 0; i < n; i++) pcm[i] = b.readInt16LE(smpl + (s.start + i) * 2);
    const fn = `${String(r.sample).padStart(3, '0')}-${slug(s.name)}.wav`; fs.writeFileSync(path.join(dir, fn), wav(pcm, s.rate || 22050)); written.set(r.sample, { fn, ms: Math.round(n / (s.rate || 22050) * 1000), rate: s.rate });
  }
  const w = written.get(r.sample);
  pads.push({ key: r.key[0], keyLo: r.key[0], keyHi: r.key[1], note: nn(r.key[0]), name: r.s.name, file: w.fn, root: r.root, rate: w.rate, ms: w.ms, ...(r.vel[0] > 0 || r.vel[1] < 127 ? { vel: r.vel } : {}) });
}
fs.writeFileSync(path.join(dir, 'kit.json'), JSON.stringify({ name: nameArg || id, source: path.basename(file), pads }, null, 2) + '\n');
console.log(`${id}: ${pads.length} pads, ${written.size} recordings -> drumkits/${id}/`);
