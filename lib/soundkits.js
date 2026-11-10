// RESONANCE PoC — sound kits: the SOUND of each melodic role (no dependencies).
//
// The structure is  Kit -> Template -> Favorite:
//   - a KIT (this file) is a collection of voices, one for each melodic role: chords, bass, arp, Melody A and Melody B.
//     A voice is a synth voice (pad, pluck, bell, sub, glide, acid) or a recorded sample, repitched across the keyboard.
//   - a TEMPLATE (a melodic pack, packs/melody-*) decides which notes play: its progression, and for each role a generator
//     (arp pattern, melody style, long lines...). Its stems say which role they play with "slot": "melodyA" etc.
//   - a FAVORITE (kits/ or favorites/, see lib/kits.js) saves a combination: kit + melodic template + rhythmic template + effect settings.
// Any kit plays any template: Melody A's glide lead can play a gospel melody, a house melody or the long ambient lines.
//
// Kits live in soundkits/<id>.json, or in soundkits/<id>/kit.json when they come with recorded samples (the sample files sit beside kit.json):
//   { "name": "Layers", "description": "...", "order": 1,
//     "voices": { "chords": "pad", "bass": "sub", "arp": "pluck", "melodyA": "glide", "melodyB": "acid" } }
// A sample voice is an object: { "voice": "sample", "file": "keys-c4.wav", "root": 60, "gain": 0.9, "loop": false }
// ("root" = the MIDI note the recording plays at; "loop": true sustains it by looping, for pads; false plays it as a one-shot).

const fs = require('fs');
const path = require('path');

const SLOTS = ['chords', 'bass', 'arp', 'bell', 'melodyA', 'melodyB'];
const SLOT_NAMES = { chords: 'Chords', bass: 'Bass', arp: 'Arp', bell: 'Bell', melodyA: 'Melody A', melodyB: 'Melody B' };
const VOICE_NAMES = { pad: 'Warm pad', pluck: 'Pluck', bell: 'Bell', sub: 'Sub bass', glide: 'Glide lead', acid: 'Acid line', sample: 'Recorded sample', solina: 'Solina strings', fmep: 'FM electric piano', fmbell: 'FM bell keys', fmkoto: 'FM plucked string', fmbass: 'FM bass', odbass: 'Analog bass', odlead: 'Analog lead', odpluck: 'Analog pluck', odpad: 'Analog pad' };
const LEAD = ['pluck', 'bell', 'pad', 'solina', 'fmep', 'fmbell', 'fmkoto', 'odlead', 'odpluck', 'odpad', 'glide', 'acid', 'sample'];
const ALLOWED = { chords: ['pad', 'solina', 'odpad', 'fmep', 'fmbell', 'pluck', 'bell', 'sample'], bass: ['sub', 'fmbass', 'odbass', 'pluck', 'acid', 'glide', 'sample'], arp: LEAD, bell: LEAD, melodyA: LEAD, melodyB: LEAD };
const DEFAULT_VOICE = { chords: 'pad', bass: 'sub', arp: 'pluck', bell: 'bell', melodyA: 'pluck', melodyB: 'pluck' };
const { aboutFor } = require('./packs');
const AUDIO_EXT = new Set(['.wav', '.mp3', '.ogg', '.flac', '.m4a']);

const slug = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);

/** One slot's voice from the file: a string, or { voice, file, root, gain, loop }. -> { voice, ... } or null (with a warning pushed) */
function cleanVoice(slot, raw, id, folder, warnings) {
  const o = typeof raw === 'string' ? { voice: raw } : raw && typeof raw === 'object' ? raw : null;
  if (!o) return null;
  const voice = String(o.voice || '');
  if (!ALLOWED[slot].includes(voice)) { warnings.push(`${SLOT_NAMES[slot]}: "${voice}" is not a voice for this role (use ${ALLOWED[slot].filter((v) => v !== 'sample').join(', ')}, or sample)`); return null; }
  if (voice !== 'sample') return { voice };
  /* a recording is one file, or a set of key zones: { file, root, lo, hi, loopStart, loopEnd } (loop points in seconds of the file; see tools/sf2-extract.js) */
  const list = Array.isArray(o.zones) && o.zones.length ? o.zones : [{ file: o.file, root: o.root, lo: 0, hi: 127 }];
  const zones = [];
  for (const z of list) {
    const rel = String(z && z.file || '');
    const fp = folder && rel ? path.normalize(path.join(folder, rel)) : null;
    if (!fp || !fp.startsWith(folder + path.sep) || !fs.existsSync(fp) || !AUDIO_EXT.has(path.extname(fp).toLowerCase())) { warnings.push(`${SLOT_NAMES[slot]}: sample file missing or not audio (${rel || 'no "file"'}); it needs a folder kit (soundkits/<id>/kit.json)`); continue; }
    const num = (v, d, lo, hi) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.max(lo, Math.min(hi, Number(v))) : d);
    const zone = { file: rel, url: '/soundkits/' + encodeURIComponent(id) + '/' + rel.split('/').map(encodeURIComponent).join('/'), root: num(z.root, 60, 0, 127), lo: num(z.lo, 0, 0, 127), hi: num(z.hi, 127, 0, 127) };
    if (z.loopEnd != null && Number(z.loopEnd) > Number(z.loopStart || 0)) { zone.loopStart = Math.max(0, Number(z.loopStart) || 0); zone.loopEnd = Number(z.loopEnd); }
    zones.push(zone);
  }
  if (!zones.length) return null;
  const first = zones[0];
  return { voice, name: String(o.name || '').slice(0, 40), file: first.file, url: first.url, root: first.root, zones, range: Array.isArray(o.range) && o.range.length === 2 && Number(o.range[0]) < Number(o.range[1]) ? [Math.max(0, Math.round(Number(o.range[0]))), Math.min(127, Math.round(Number(o.range[1])))] : undefined, transpose: Number.isFinite(Number(o.transpose)) ? Math.max(-48, Math.min(48, Math.round(Number(o.transpose)))) : undefined, feel: ['strings', 'pad', 'organ', 'keys'].includes(o.feel) ? o.feel : undefined, attack: Number.isFinite(Number(o.attack)) ? Math.max(0, Math.min(3, Number(o.attack))) : undefined, release: Number.isFinite(Number(o.release)) ? Math.max(0, Math.min(5, Number(o.release))) : undefined, gain: Number.isFinite(Number(o.gain)) ? Math.max(0, Math.min(2, Number(o.gain))) : 1, loop: !!o.loop };
}

/** Note rules a kit asks for (all on by default): lowSplit = with a Bass and a Sub, the Sub keeps to root and fifth and the Bass drops its 3rd (they share the low register);
 *  followProg = the Sub plays the melodic template's chords; registerSplit = with a Bass and a Sub, the Sub keeps to F1-F2 (44-87 Hz) and the Bass to F#2-F#3 (93-185 Hz), so they are an octave or more apart;
 *  humanize = recorded chord voices are played like a player (held common tones, rolled chords, swell, drift, vibrato) instead of struck on the bar;
 *  subOctave = the Sub's quiet octave-up touch on its pulses (off: nothing sits just above the Sub to rub with a low melody); upperRub = Bells, Shimmer and Arp notes that would rub (within a third of a critical band, measured in Hz) move an octave or are left out. */
const RULE_KEYS = ['lowSplit', 'followProg', 'upperRub', 'subOctave', 'registerSplit', 'humanize'];
function cleanRules(r) { const out = {}; if (r && typeof r === 'object') for (const k of RULE_KEYS) if (typeof r[k] === 'boolean') out[k] = r[k]; return out; }

function readSoundKit(file, id, folder) {
  try {
    const k = JSON.parse(fs.readFileSync(file, 'utf8')), warnings = [], voices = {};
    for (const slot of SLOTS) { const v = cleanVoice(slot, k.voices && k.voices[slot], id, folder, warnings); if (v) voices[slot] = v; }
    return { id, name: String(k.name || id), description: String(k.description || ''), category: k.category ? String(k.category).slice(0, 40) : null, voices, rules: cleanRules(k.rules), warnings, folder: folder || null, order: Number.isFinite(Number(k.order)) ? Number(k.order) : 100 };
  } catch (e) { return null; }
}

/** All kits in `dir`. -> [kit] sorted by order, then name */
function scanSoundKits(dir) {
  let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith('.')); } catch { /* none yet */ }
  const out = [];
  for (const e of ents) {
    if (e.isFile() && e.name.endsWith('.json')) { const k = readSoundKit(path.join(dir, e.name), e.name.slice(0, -5), null); if (k) out.push(k); }
    else if (e.isDirectory()) { const folder = path.join(dir, e.name), f = path.join(folder, 'kit.json'); if (fs.existsSync(f)) { const k = readSoundKit(f, e.name, folder); if (k) out.push(k); } }
  }
  return out.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
}

/** Save a kit made of plain synth voices: { name, description, voices: { slot: voice name } }. A kit that has a folder keeps its samples (they are kept as they were). -> the kit */
function saveSoundKit(dir, { name, description, voices }) {
  const id = slug(name); if (!id) return null;
  const old = scanSoundKits(dir).find((k) => k.id === id), out = {};
  for (const slot of SLOTS) {
    const v = voices && voices[slot];
    if (v && typeof v === 'string' && v !== 'sample' && ALLOWED[slot].includes(v)) out[slot] = v;
    else if (old && old.voices[slot] && old.voices[slot].voice === 'sample') out[slot] = { voice: 'sample', name: old.voices[slot].name || undefined, attack: old.voices[slot].attack, feel: old.voices[slot].feel, range: old.voices[slot].range, transpose: old.voices[slot].transpose, release: old.voices[slot].release, file: old.voices[slot].file, root: old.voices[slot].root, gain: old.voices[slot].gain, loop: old.voices[slot].loop, zones: old.voices[slot].zones.map((z) => ({ file: z.file, root: z.root, lo: z.lo, hi: z.hi, loopStart: z.loopStart, loopEnd: z.loopEnd })) };
    else out[slot] = DEFAULT_VOICE[slot];
  }
  const body = JSON.stringify({ name: String(name).slice(0, 60), description: String(description || '').slice(0, 300), order: old ? old.order : 50, ...(old && Object.keys(old.rules).length ? { rules: old.rules } : {}), voices: out }, null, 2) + '\n';
  const file = old && old.folder ? path.join(old.folder, 'kit.json') : path.join(dir, id + '.json');
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body);
  return scanSoundKits(dir).find((k) => k.id === id) || null;
}

/** Save the voices that are playing as a kit: the base kit's voices with some roles swapped for the voices in `mix` ("<kit id>:<slot>" or "synth:<voice>").
 *  A recording is copied into the new kit's own folder (soundkits/<id>/<slot>/...) so the kit stands alone. -> the kit, or null */
function saveMixKit(dir, { name, description, base, mix }) {
  const id = slug(name); if (!id) return null;
  const kits = scanSoundKits(dir), baseKit = kits.find((k) => k.id === base) || null, old = kits.find((k) => k.id === id);
  const folder = path.join(dir, id), out = {};
  const src = {};
  for (const slot of SLOTS) {
    const key = mix && mix[slot] ? String(mix[slot]) : '', m = SYNTH_KEY.exec(key);
    if (m) { if (ALLOWED[slot].includes(m[1]) && m[1] !== 'sample') src[slot] = { v: { voice: m[1] }, kit: null }; continue; }
    if (key) { const [kid, ks] = key.split(':'), k = kits.find((x) => x.id === kid); if (k && k.voices[ks]) { src[slot] = { v: k.voices[ks], kit: k, name: k.voices[ks].name || k.name }; continue; } }
    if (baseKit && baseKit.voices[slot]) src[slot] = { v: baseKit.voices[slot], kit: baseKit, name: baseKit.voices[slot].name };
  }
  const tmpFiles = [];
  for (const slot of SLOTS) {
    const x = src[slot]; if (!x) { out[slot] = DEFAULT_VOICE[slot]; continue; }
    if (x.v.voice !== 'sample') { out[slot] = x.v.voice; continue; }
    if (!x.kit || !x.kit.folder) { out[slot] = DEFAULT_VOICE[slot]; continue; }
    const zones = (x.v.zones || []).map((z, i) => {
      const from = path.join(x.kit.folder, z.file), rel = slot + '/' + (i + '-' + path.basename(z.file));
      tmpFiles.push([from, path.join(folder, rel)]);
      const o = { file: rel, root: z.root, lo: z.lo, hi: z.hi }; if (z.loopEnd != null) { o.loopStart = z.loopStart; o.loopEnd = z.loopEnd; } return o;
    });
    const v = x.v, o = { voice: 'sample', name: x.name || v.name || undefined, zones };
    for (const k of ['range', 'transpose', 'feel', 'attack', 'release', 'gain', 'loop']) if (v[k] !== undefined) o[k] = v[k];
    out[slot] = o;
  }
  for (const [from, to] of tmpFiles) { if (path.resolve(from) === path.resolve(to)) continue; fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); }
  const hasSamples = tmpFiles.length > 0, rules = (old && Object.keys(old.rules).length ? old.rules : baseKit && Object.keys(baseKit.rules || {}).length ? baseKit.rules : null);
  const body = JSON.stringify({ name: String(name).slice(0, 60), description: String(description || '').slice(0, 300), order: old ? old.order : 50, ...(rules ? { rules } : {}), voices: out }, null, 2) + '\n';
  const file = hasSamples || (old && old.folder) ? path.join(folder, 'kit.json') : path.join(dir, id + '.json');
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body);
  return scanSoundKits(dir).find((k) => k.id === id) || null;
}

/** Remove a kit that is a single .json file (a kit with a folder of samples is removed by deleting the folder). -> true when removed */
function deleteSoundKit(dir, id) {
  if (!/^[a-z0-9-]+$/.test(String(id))) return false;
  try { fs.unlinkSync(path.join(dir, id + '.json')); return true; } catch { return false; }
}

/** Give the stems that name a slot the kit's voice for it. Stems without a slot, or slots the kit does not name, are left as they are. */
function applyToStems(stems, kit) {
  if (!kit) return stems;
  return stems.map((s) => {
    const v = s.slot && kit.voices[s.slot];
    if (!v) return s;
    const n = { ...s, voice: v.voice }; n.about = aboutFor({ ...s, about: '', voice: v.voice });
    n.voiceName = v.name || VOICE_NAMES[v.voice] || v.voice; /* what the engine page shows under the stem's name: the sample's name ("Mini Moog 1"), or the synth voice */
    delete n.voiceUrl; delete n.voiceRoot; delete n.voiceGain; delete n.voiceLoop; delete n.voiceZones; delete n.voiceAttack; delete n.voiceFeel; delete n.voiceRange; delete n.voiceTranspose; delete n.voiceRelease;
    if (v.voice === 'sample') { n.voiceUrl = v.url; n.voiceRoot = v.root; n.voiceGain = v.gain; n.voiceLoop = v.loop; if (v.feel) n.voiceFeel = v.feel; if (v.range) n.voiceRange = v.range; if (v.transpose) n.voiceTranspose = v.transpose; if (v.attack != null) n.voiceAttack = v.attack; if (v.release != null) n.voiceRelease = v.release; if (v.zones && v.zones.length > 1 || (v.zones && v.zones[0].loopEnd != null)) n.voiceZones = v.zones.map((z) => ({ url: z.url, root: z.root, lo: z.lo, hi: z.hi, loopStart: z.loopStart, loopEnd: z.loopEnd })); }
    return n;
  });
}

/** Categories only help to find a sound in the voice picker: they do not bind a sound to an instrument. A kit can name its own ("category" in kit.json);
 *  otherwise it is guessed from the kit's id and the voice's name (first rule that matches wins). */
const CATEGORIES = ['Keys', 'Bass', 'Plucked & strummed', 'Strings & orchestra', 'Brass & horns', 'Winds & flutes', 'Voices & choir', 'Synth leads', 'Pads & atmospheres', 'Bells & mallets', 'World & ethnic', 'Other'];
const CAT_RULES = [
  [/contrabassoon|bassoon|flute|ney|suling|shaku|kiyaki|recorder|ocarina|pipe|reed|shenai|mizmar|oboe|clarinet|piccolo|flaut|whistle/, 'Winds & flutes'],
  [/bass|^sf-bs-/, 'Bass'],
  [/bell|celesta|glock|marimba|vibe|tubular|chime|bowl|bonang|tibet|gong|music ?box|tinker|xylo/, 'Bells & mallets'],
  [/piano|rhodes|wurli|tine|organ|clav|harpsi|keys/, 'Keys'],
  [/choir|voice|ooh|aah|vox|human/, 'Voices & choir'],
  [/horn|brass|trumpet|trombone|tuba|sax|brstr/, 'Brass & horns'],
  [/guitar|pluck|harp\b|banjo|koto|cimbalon|sitar|mandolin|ukulele|lute|oud|zither|dulcimer/, 'Plucked & strummed'],
  [/str\d|strings?\b|violin|cello|viola|chamber|orch|ensemble|bow/, 'Strings & orchestra'],
  [/moog|saw|lead|synth|sync|prophet|square|obx|emu|minimoog/, 'Synth leads'],
  [/pad|drone|atmos|dawn|lotus|desert|asiatic|hanoi|siam|warm|glass|space|swell/, 'Pads & atmospheres'],
];
function categoryOf(kit, voiceName) {
  if (kit.category) return kit.category;
  const text = (kit.id + ' ' + (voiceName || '') + ' ' + kit.name).toLowerCase();
  for (const [re, cat] of CAT_RULES) if (re.test(text)) return cat;
  return /^sf-x-/.test(kit.id) ? 'World & ethnic' : 'Other';
}
/** The voices that can be mixed into any role (the voice picker): every recorded voice of every kit, as "<kit id>:<slot>", and the plain synth voices as "synth:<voice>".
 *  -> [{ key, kit, name, sample, from, cat }]; `cat` = the category it is filed under in the picker (a search aid only: any voice can play any role). */
function voiceLibrary(kits) {
  const out = [];
  for (const k of kits) for (const slot of SLOTS) {
    const v = k.voices[slot]; if (!v || v.voice !== 'sample') continue;
    out.push({ key: k.id + ':' + slot, kit: k.name, name: v.name || (k.name + ' ' + SLOT_NAMES[slot]), sample: true, from: slot, cat: categoryOf(k, v.name) });
  }
  return out;
}
const SYNTH_KEY = /^synth:([a-z]+)$/;
/** Clean a mix { slot: "<kit id>:<slot>" | "synth:<voice>" } against the kits that exist. -> a plain object (maybe empty) */
function cleanMix(mix, kits) {
  const out = {}; if (!mix || typeof mix !== 'object') return out;
  for (const slot of SLOTS) {
    const key = String(mix[slot] || ''); if (!key) continue;
    const m = SYNTH_KEY.exec(key);
    if (m) { if (m[1] !== 'sample' && ALLOWED[slot].includes(m[1])) out[slot] = key; continue; }
    const [kid, ks] = key.split(':'), k = kits.find((x) => x.id === kid);
    if (k && SLOTS.includes(ks) && k.voices[ks] && k.voices[ks].voice === 'sample') out[slot] = key;
  }
  return out;
}
/** The kit that is really played: `base` (a kit or null) with some roles swapped for the voices in `mix`. -> a kit (id of the base, or "mix") */
function mixKit(base, mix, kits) {
  const keys = Object.keys(mix || {}); if (!keys.length) return base;
  const voices = { ...(base ? base.voices : {}) };
  for (const slot of keys) {
    const m = SYNTH_KEY.exec(mix[slot]);
    if (m) { voices[slot] = { voice: m[1] }; continue; }
    const [kid, ks] = mix[slot].split(':'), k = kits.find((x) => x.id === kid); if (k && k.voices[ks]) voices[slot] = k.voices[ks].voice === 'sample' && !k.voices[ks].name ? { ...k.voices[ks], name: k.name } : k.voices[ks];
  }
  return { ...(base || { id: 'mix', name: 'Mixed voices', description: '', warnings: [], folder: null, order: 100, rules: {} }), voices };
}

/** What the browser needs. */
const publicSoundKit = (k) => ({ id: k.id, name: k.name, description: k.description, voices: Object.fromEntries(SLOTS.map((s) => [s, k.voices[s] ? k.voices[s].voice : null])), voiceNames: Object.fromEntries(SLOTS.filter((s) => k.voices[s] && k.voices[s].name).map((s) => [s, k.voices[s].name])), warnings: k.warnings, editable: !k.folder });

module.exports = { CATEGORIES, categoryOf, SLOTS, SLOT_NAMES, VOICE_NAMES, ALLOWED, DEFAULT_VOICE, scanSoundKits, saveSoundKit, saveMixKit, deleteSoundKit, applyToStems, publicSoundKit, voiceLibrary, cleanMix, mixKit, slug };
