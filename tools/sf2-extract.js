#!/usr/bin/env node
// SoundFont (.sf2) -> RESONANCE sample voice, no dependencies.
//
//   node tools/sf2-extract.js list <file.sf2> [filter]            list the presets of a soundfont (optionally only names containing `filter`)
//   node tools/sf2-extract.js voice <file.sf2> "<preset>" --kit <kit-id> --slot <chords|bass|arp|melodyA|melodyB> [--gain 1] [--loop auto|yes|no] [--name "Kit name"] [--range lo-hi|none] [--transpose semitones]
//
// `voice` cuts the preset's recorded notes out of the soundfont, writes each as a mono 16-bit WAV in soundkits/<kit-id>/ and adds a voice for
// <slot> to soundkits/<kit-id>/kit.json (created when missing). The voice is a set of key zones: each zone is one recording that plays a range of keys
// (repitched from its root note), with the soundfont's loop points when the recording sustains. Other slots of the kit are left as they are.
//
// Each recording's pitch is checked on the audio (the looped part) and its root note corrected when it is more than 6 cents off (--tune no switches that off).
// Only what the engine uses is read: key and velocity ranges, root key, tuning, loop points and loop mode. The soundfont's own envelopes and filters are
// not applied (the engine gives every note its own short fade). Stereo samples are written as the left channel only.
// Licence: the extracted WAVs are your purchased samples. soundkits/sf-*/ is git-ignored on purpose; do not publish them.
const fs = require('fs');
const path = require('path');

// ---------- SF2 reader ----------
function chunks(b, off, end) {
  const out = [];
  while (off + 8 <= end) { const id = b.toString('latin1', off, off + 4), size = b.readUInt32LE(off + 4); out.push({ id, off: off + 8, size }); off += 8 + size + (size & 1); }
  return out;
}
const cstr = (b, o, n) => b.toString('latin1', o, o + n).split('\0')[0].trim();

function readSf2(file) {
  const b = fs.readFileSync(file);
  if (b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'sfbk') throw new Error('not a SoundFont 2 file (.sf2): ' + file);
  const sf = { smpl: null, info: {}, phdr: [], pbag: [], pgen: [], inst: [], ibag: [], igen: [], shdr: [] };
  for (const c of chunks(b, 12, b.length)) {
    if (c.id !== 'LIST') continue;
    const type = b.toString('latin1', c.off, c.off + 4);
    for (const s of chunks(b, c.off + 4, c.off + c.size)) {
      if (type === 'sdta' && s.id === 'smpl') sf.smpl = b.subarray(s.off, s.off + s.size);
      else if (type === 'INFO') sf.info[s.id] = cstr(b, s.off, s.size);
      else if (type === 'pdta') {
        const rec = (size, fn) => { const out = []; for (let i = 0; i + size <= s.size; i += size) out.push(fn(s.off + i)); return out; };
        if (s.id === 'phdr') sf.phdr = rec(38, (o) => ({ name: cstr(b, o, 20), preset: b.readUInt16LE(o + 20), bank: b.readUInt16LE(o + 22), bag: b.readUInt16LE(o + 24) }));
        else if (s.id === 'pbag') sf.pbag = rec(4, (o) => ({ gen: b.readUInt16LE(o) }));
        else if (s.id === 'pgen') sf.pgen = rec(4, (o) => ({ op: b.readUInt16LE(o), lo: b.readUInt8(o + 2), hi: b.readUInt8(o + 3), s: b.readInt16LE(o + 2), u: b.readUInt16LE(o + 2) }));
        else if (s.id === 'inst') sf.inst = rec(22, (o) => ({ name: cstr(b, o, 20), bag: b.readUInt16LE(o + 20) }));
        else if (s.id === 'ibag') sf.ibag = rec(4, (o) => ({ gen: b.readUInt16LE(o) }));
        else if (s.id === 'igen') sf.igen = rec(4, (o) => ({ op: b.readUInt16LE(o), lo: b.readUInt8(o + 2), hi: b.readUInt8(o + 3), s: b.readInt16LE(o + 2), u: b.readUInt16LE(o + 2) }));
        else if (s.id === 'shdr') sf.shdr = rec(46, (o) => ({ name: cstr(b, o, 20), start: b.readUInt32LE(o + 20), end: b.readUInt32LE(o + 24), startLoop: b.readUInt32LE(o + 28), endLoop: b.readUInt32LE(o + 32), rate: b.readUInt32LE(o + 36), pitch: b.readUInt8(o + 40), correction: b.readInt8(o + 41), type: b.readUInt16LE(o + 44) }));
      }
    }
  }
  if (!sf.smpl) throw new Error('no 16-bit sample data in ' + file + ' (an .sf3 / compressed soundfont is not supported)');
  return sf;
}

/** The zones of a bag list: [{ gens: Map(op -> gen), global: bool }] for bag indices [from, to) */
function zonesOf(bags, gens, from, to, terminal) {
  const out = [];
  for (let i = from; i < to; i++) {
    const g = new Map(); for (let k = bags[i].gen; k < bags[i + 1].gen; k++) g.set(gens[k].op, gens[k]);
    out.push({ gens: g, global: !g.has(terminal) });
  }
  return out;
}
const GEN = { startOff: 0, endOff: 1, startLoopOff: 2, endLoopOff: 3, startCoarse: 4, endCoarse: 12, startLoopCoarse: 45, endLoopCoarse: 50, instrument: 41, keyRange: 43, velRange: 44, coarse: 51, fine: 52, sampleId: 53, sampleModes: 54, rootKey: 58 };

/** The playable zones of a preset: [{ lo, hi, sample (shdr), root, loopStart, loopEnd (sample frames or null), looped }] */
function presetZones(sf, pi) {
  const preset = sf.phdr[pi], next = sf.phdr[pi + 1];
  const pz = zonesOf(sf.pbag, sf.pgen, preset.bag, next.bag, GEN.instrument), pGlobal = pz.find((z) => z.global);
  const out = [];
  for (const z of pz.filter((x) => !x.global)) {
    const inst = sf.inst[z.gens.get(GEN.instrument).u], instNext = sf.inst[sf.inst.indexOf(inst) + 1];
    const iz = zonesOf(sf.ibag, sf.igen, inst.bag, instNext.bag, GEN.sampleId), iGlobal = iz.find((x) => x.global);
    for (const w of iz.filter((x) => !x.global)) {
      const get = (op, d) => (w.gens.has(op) ? w.gens.get(op) : iGlobal && iGlobal.gens.has(op) ? iGlobal.gens.get(op) : d);
      const pget = (op) => (z.gens.has(op) ? z.gens.get(op) : pGlobal && pGlobal.gens.has(op) ? pGlobal.gens.get(op) : null);
      const kr = get(GEN.keyRange, { lo: 0, hi: 127 }), pkr = pget(GEN.keyRange) || { lo: 0, hi: 127 };
      const vr = get(GEN.velRange, { lo: 0, hi: 127 }), pvr = pget(GEN.velRange) || { lo: 0, hi: 127 };
      const lo = Math.max(kr.lo, pkr.lo), hi = Math.min(kr.hi, pkr.hi);
      if (lo > hi) continue;
      const sh = sf.shdr[w.gens.get(GEN.sampleId).u]; if (!sh || sh.end - sh.start < 8) continue;
      const num = (op) => { const g = get(op, null), p = pget(op); return (g ? g.s : 0) + (p ? p.s : 0); };
      const rk = get(GEN.rootKey, null), root = (rk && rk.s >= 0 ? rk.s : sh.pitch === 255 ? 60 : sh.pitch);
      const cents = sh.correction + num(GEN.fine) + 100 * num(GEN.coarse); /* positive = the recording sounds that much higher than its root */
      const start = sh.start + num(GEN.startOff) + 32768 * num(GEN.startCoarse), end = sh.end + num(GEN.endOff) + 32768 * num(GEN.endCoarse);
      const ls = sh.startLoop + num(GEN.startLoopOff) + 32768 * num(GEN.startLoopCoarse), le = sh.endLoop + num(GEN.endLoopOff) + 32768 * num(GEN.endLoopCoarse);
      const mode = get(GEN.sampleModes, { u: 0 }).u & 3, looped = (mode === 1 || mode === 3) && le - ls > 16 && le <= end;
      out.push({ lo, hi, velLo: Math.max(vr.lo, pvr.lo), velHi: Math.min(vr.hi, pvr.hi), sh, root: root + cents / 100, start, end, loopStart: looped ? ls - start : null, loopEnd: looped ? le - start : null, looped });
    }
  }
  return out;
}

/** One zone per key (the first that covers it at a medium-hard velocity); neighbouring keys of the same zone are joined. */
function flatten(zones, vel = 96) {
  const hit = (k) => zones.find((z) => z.lo <= k && k <= z.hi && z.velLo <= vel && vel <= z.velHi) || zones.find((z) => z.lo <= k && k <= z.hi);
  const out = []; let cur = null;
  for (let k = 0; k <= 127; k++) {
    const z = hit(k);
    if (!z) { cur = null; continue; }
    if (cur && cur.z === z) cur.hi = k; else { cur = { z, lo: k, hi: k }; out.push(cur); }
  }
  return out;
}

// ---------- tuning check ----------
/** The tuning error, in cents, of what the engine will actually play for this zone (the looped part, or the start of a one-shot) against its root note:
 *  positive = it sounds higher than the root says. Measured on the audio itself, because a short loop that does not hold a whole number of cycles plays a little off pitch. */
function tuningError(smpl, z) {
  const rate = z.sh.rate, f0 = 440 * Math.pow(2, (z.root - 69) / 12); if (f0 * 2.2 > rate) return 0;
  const n0 = z.start, len = z.end - z.start, at = (i) => smpl.readInt16LE((n0 + i) * 2) / 32768, N = Math.min(Math.round(rate * 0.5), 20000), x = new Float32Array(N);
  if (z.looped && z.loopEnd - z.loopStart > 8) { const a = z.loopStart, l = z.loopEnd - z.loopStart; for (let i = 0; i < N; i++) x[i] = at(a + (i % l)); }
  else { const a = Math.min(Math.round(rate * 0.05), Math.max(0, len - N)); for (let i = 0; i < N && a + i < len; i++) x[i] = at(a + i); }
  const mag = (f) => { let re = 0, im = 0; for (let i = 0; i < N; i++) { const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N), a = 2 * Math.PI * f * i / rate; re += x[i] * w * Math.cos(a); im += x[i] * w * Math.sin(a); } return Math.hypot(re, im); };
  let best = -1, bc = 0;
  for (let c = -100; c <= 100; c += 4) { const f = f0 * Math.pow(2, c / 1200); let m = mag(f); if (f * 2 < rate / 2) m += 0.6 * mag(2 * f); if (f * 3 < rate / 2) m += 0.4 * mag(3 * f); if (m > best) { best = m; bc = c; } }
  for (let c = bc - 3; c <= bc + 3; c += 1) { const f = f0 * Math.pow(2, c / 1200); let m = mag(f); if (f * 2 < rate / 2) m += 0.6 * mag(2 * f); if (f * 3 < rate / 2) m += 0.4 * mag(3 * f); if (m > best) { best = m; bc = c; } }
  return bc;
}

// ---------- WAV writer ----------
function wavOf(smpl, start, end, rate) {
  const n = end - start, buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  smpl.copy(buf, 44, start * 2, end * 2);
  return buf;
}

// ---------- CLI ----------
const slug = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const SLOTS = ['chords', 'bass', 'arp', 'melodyA', 'melodyB'];
const { rangeFor } = require('./instrument-ranges');

function main() {
  const [cmd, file, preset] = process.argv.slice(2);
  if (!cmd || !file || !['list', 'voice'].includes(cmd)) { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 8).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(cmd ? 1 : 0); }
  const sf = readSf2(path.resolve(file));
  const presets = sf.phdr.slice(0, -1);
  if (cmd === 'list') {
    const f = (preset || '').toLowerCase();
    presets.forEach((p, i) => { if (!f || p.name.toLowerCase().includes(f)) console.log(`${String(i).padStart(3)}  bank ${p.bank} preset ${p.preset}  ${p.name}`); });
    return;
  }
  const pi = /^\d+$/.test(preset || '') ? Number(preset) : presets.findIndex((p) => p.name.toLowerCase() === String(preset).toLowerCase());
  if (pi < 0 || !presets[pi]) throw new Error(`no preset "${preset}" (try: list ${file} ${String(preset).slice(0, 4)})`);
  const slot = arg('slot'), kitId = arg('kit');
  if (!SLOTS.includes(slot) || !kitId || !/^[a-z0-9-]+$/.test(kitId)) throw new Error('need --slot one of ' + SLOTS.join(', ') + ' and --kit <id> (lower case letters, digits, -)');
  const flat = flatten(presetZones(sf, pi));
  if (!flat.length) throw new Error('the preset has no playable recordings');
  const dir = path.join(__dirname, '..', 'soundkits', kitId); fs.mkdirSync(dir, { recursive: true });
  const kitFile = path.join(dir, 'kit.json');
  const kit = fs.existsSync(kitFile) ? JSON.parse(fs.readFileSync(kitFile, 'utf8')) : { name: arg('name', kitId), description: 'Voices cut from soundfonts (tools/sf2-extract.js). Personal samples: not for redistribution.', order: 60, rules: { lowSplit: true, followProg: true, upperRub: true, subOctave: false, registerSplit: true }, voices: {} };
  if (arg('name')) kit.name = arg('name');
  const loopMode = arg('loop', 'auto'), zones = [], done = new Map();
  for (const { z, lo, hi } of flat) {
    const id = `${slot}-${slug(presets[pi].name)}-${z.sh.name ? slug(z.sh.name) : 's'}-${z.start}`;
    const name = id + '.wav';
    if (!done.has(name)) { fs.writeFileSync(path.join(dir, name), wavOf(sf.smpl, z.start, z.end, z.sh.rate)); done.set(name, true); }
    const looped = loopMode === 'yes' ? z.looped : loopMode === 'no' ? false : z.looped;
    let root = z.root;
    if (arg('tune', 'auto') !== 'no') { const err = tuningError(sf.smpl, { ...z, looped: looped }); if (process.argv.includes('--verbose')) console.log('  tuning', z.sh.name, 'root', z.root, 'err', err, 'looped', looped, 'rate', z.sh.rate, 'loop', z.loopStart, z.loopEnd); if (Math.abs(err) >= 6) root += err / 100; } /* the root note the recording really sounds at */
    const zone = { file: name, root: Math.round(root * 1000) / 1000, lo, hi };
    if (looped) { zone.loopStart = z.loopStart / z.sh.rate; zone.loopEnd = z.loopEnd / z.sh.rate; /* full precision: a short loop rounded to 0.1 ms plays several cents out of tune */ }
    zones.push(zone);
  }
  const loopCount = zones.filter((z) => z.loopEnd).length;
  const vname = arg('voice-name', presets[pi].name), rg = arg('range') === 'none' ? null : arg('range') ? arg('range').split('-').map(Number) : rangeFor(vname); /* the instrument's own range: notes outside it are moved by octaves */
  kit.voices[slot] = { voice: 'sample', name: vname, ...(rg && rg.length === 2 && rg[0] < rg[1] ? { range: rg } : {}), ...(arg('transpose') ? { transpose: Number(arg('transpose')) } : {}), ...(arg('feel') ? { feel: arg('feel') } : {}), ...(arg('attack') != null ? { attack: Number(arg('attack')) } : {}), ...(arg('release') != null ? { release: Number(arg('release')) } : {}), gain: Number(arg('gain', 1)), loop: loopCount > zones.length / 2, zones };
  fs.writeFileSync(kitFile, JSON.stringify(kit, null, 2) + '\n');
  console.log(`${presets[pi].name}: ${zones.length} recording(s), ${loopCount} looped -> soundkits/${kitId}/ (${slot})`);
  for (const z of zones) console.log(`  keys ${z.lo}-${z.hi} root ${z.root}${z.loopEnd ? ` loop ${z.loopStart}-${z.loopEnd}s` : ' one-shot'}  ${z.file}`);
}
try { main(); } catch (e) { console.error('Error: ' + e.message); process.exit(1); }
