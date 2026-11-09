// RESONANCE PoC — the lick library for the Lick manager (public/licks.html).
// Reads the licks the engine already plays (public/licks.json = the simple set, public/blues-licks.json) and, when present, the full Weimar
// Jazz Database set (../data/licks-full.json, or the file named by LICKS_FULL), and returns them in one shape:
//   { id, set, fam, src, tempo, chord, chordRoot, chordTones, notes: [[beat, length in beats, MIDI note], ...] }
// Everything is normalised: beats on a 16th grid, pitches in C major (major, dominant, blues) or A minor (minor, half-diminished, diminished),
// moved by whole octaves so the lick sits on the treble staff. No dependencies.
const fs = require('fs');
const path = require('path');

const FAMS = {
  maj:   { label: 'Major',           base: 60, chord: 'Cmaj7', root: 0, tones: [0, 4, 7, 11] },
  dom:   { label: 'Dominant',        base: 60, chord: 'C7',    root: 0, tones: [0, 4, 7, 10] },
  blues: { label: 'Blues',           base: 60, chord: 'C7',    root: 0, tones: [0, 4, 7, 10] },
  min:   { label: 'Minor',           base: 57, chord: 'Am7',   root: 9, tones: [0, 3, 7, 10] },
  hdim:  { label: 'Half-diminished', base: 57, chord: 'Aø7',   root: 9, tones: [0, 3, 6, 10] },
  dim:   { label: 'Diminished',      base: 57, chord: 'A°7',   root: 9, tones: [0, 3, 6, 9] },
};
const BLUES_CHORD = { I: ['C7', 0], IV: ['F7', 5], V: ['G7', 7] }; // a blues lick's pitches are relative to the key note; the chord may be IV or V

const RAW = new Map(); // lick id -> { fam, lick } in the shape public/licks.json uses, for the export
function quantizeBeats(notes) { /* the files give times in beats; snap onsets and lengths to a 16th-note grid for the sheet music */
  const out = [];
  notes.forEach((n, i) => {
    const s = Math.round(n[0] * 4), nxt = notes[i + 1] ? Math.round(notes[i + 1][0] * 4) : Infinity;
    let l = Math.max(1, Math.round(n[1] * 4)); if (s + l > nxt) l = Math.max(1, nxt - s);
    if (out.length && s <= out[out.length - 1][0] * 4) return; // two notes on one grid slot: keep the first
    out.push([s / 4, l / 4, n[2]]);
  });
  return out;
}
function place(notes, base) { /* pitches above the key note -> MIDI, moved by octaves to sit around the middle of the treble staff */
  const m = notes.map((n) => base + n[2]), sorted = [...m].sort((a, b) => a - b), med = sorted[Math.floor(sorted.length / 2)];
  const shift = 12 * Math.round((67 - med) / 12);
  return notes.map((n, i) => [n[0], n[1], m[i] + shift]);
}
function fromWj(set, data) {
  const out = [];
  for (const fam of Object.keys(FAMS)) for (const [i, l] of ((data.licks || {})[fam] || []).entries()) {
    if (!l.notes || !l.notes.length) continue;
    const q = quantizeBeats(l.notes), F = FAMS[fam], id = `${set[0]}-${fam}-${i}`;
    RAW.set(id, { fam, lick: l });
    out.push({ id, set, fam, src: l.src || '', tempo: 120, chord: F.chord, chordRoot: F.root, chordTones: F.tones, notes: place(q, F.base) });
  }
  return out;
}
function fromBlues(data) {
  return (data.licks || []).map((l) => {
    const F = FAMS.blues, c = BLUES_CHORD[l.chord] || BLUES_CHORD.I;
    const notes = (l.notes || []).filter((n) => n[3] !== 0).map((n) => [Math.round(n[0] * 4) / 4, Math.max(0.25, Math.round(n[1] * 4) / 4), n[2]]);
    const id = `b-${l.id}`, first = notes.length ? notes[0][0] : 0;
    if (notes.length && c[1] === 0) RAW.set(id, { fam: 'dom', lick: { fam: 'dom', score: 0, lead: first, notes: notes.map((n) => [n[0] - first, n[1], n[2], 1]), src: l.source || '' } }); // only the I-chord licks can join the dominant licks
    return notes.length ? { id, set: 'blues', fam: 'blues', src: l.source || '', tempo: 100, chord: c[0], chordRoot: c[1], chordTones: F.tones, notes: place(notes, F.base) } : null;
  }).filter(Boolean);
}
function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }

let cache = null;
const origFile = (root) => path.join(root, 'licks', 'licks-original.json'); /* the untouched simple set, kept before the first export so lick ids stay stable */
function library(root) {
  if (cache) return cache;
  const simple = readJson(origFile(root)) || readJson(path.join(root, 'public', 'licks.json')), blues = readJson(path.join(root, 'public', 'blues-licks.json'));
  const full = readJson(process.env.LICKS_FULL || path.join(root, '..', 'data', 'licks-full.json'));
  const licks = [...(simple ? fromWj('simple', simple) : []), ...(full ? fromWj('full', full) : []), ...(blues ? fromBlues(blues) : [])];
  const sets = {}; for (const l of licks) sets[l.set] = (sets[l.set] || 0) + 1;
  cache = { sets, fams: Object.fromEntries(Object.entries(FAMS).map(([k, v]) => [k, { label: v.label, chord: v.chord }])), licks };
  return cache;
}
const reload = () => { cache = null; };

/* favorites (licks/favorites.json), exported into public/licks.json */
const favFile = (root) => path.join(root, 'licks', 'favorites.json');
function favorites(root) { const d = readJson(favFile(root)); return Array.isArray(d && d.ids) ? d.ids : []; }
function saveFavorites(root, ids) { fs.mkdirSync(path.join(root, 'licks'), { recursive: true }); fs.writeFileSync(favFile(root), JSON.stringify({ ids }, null, 1) + '\n'); }
const MIN_FAVS = 4; /* fewer favorites than this in a family would make the template repeat the same few licks, so that family keeps its old licks */
function exportLicks(root) { /* the favorites become the licks the melodic template picks from (public/licks.json); a family with no favorite keeps its old licks */
  const pub = path.join(root, 'public', 'licks.json'), orig = origFile(root);
  fs.mkdirSync(path.join(root, 'licks'), { recursive: true });
  if (!fs.existsSync(orig) && fs.existsSync(pub)) fs.copyFileSync(pub, orig);
  library(root);
  const old = (readJson(orig) || readJson(pub) || {}), byFam = {}; let count = 0, skipped = 0;
  for (const id of new Set(favorites(root))) { const r = RAW.get(id); if (!r) { skipped++; continue; } (byFam[r.fam] = byFam[r.fam] || []).push(r.lick); count++; }
  const licks = {}, kept = [];
  for (const fam of Object.keys(FAMS)) { if (fam === 'blues') continue; if (byFam[fam] && byFam[fam].length >= MIN_FAVS) licks[fam] = byFam[fam]; else { licks[fam] = (old.licks || {})[fam] || []; if (licks[fam].length) kept.push(fam); } }
  fs.writeFileSync(pub + '.tmp', JSON.stringify({ source: ((old.source || '').split(' · favorites')[0]) + ' · favorites chosen in the Lick manager', licks }));
  fs.renameSync(pub + '.tmp', pub);
  return { count, skipped, kept, minFavs: MIN_FAVS, file: 'public/licks.json' };
}
module.exports = { library, reload, favorites, saveFavorites, exportLicks, FAMS };
