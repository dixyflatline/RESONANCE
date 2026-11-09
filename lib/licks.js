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

function quantizeSeconds(notes) { /* seconds -> beats: find the tempo whose 16th grid fits the onsets best */
  let best = null;
  for (let T = 70; T <= 220; T++) {
    const g = 60 / T / 4; let err = 0;
    for (const n of notes) { const x = n[0] / g; err += Math.abs(x - Math.round(x)); }
    err = err / notes.length + Math.abs(T - 130) * 0.0004;
    if (!best || err < best.err) best = { T, err };
  }
  const T = best.T, g = 60 / T / 4, out = [];
  notes.forEach((n, i) => {
    const s = Math.round(n[0] / g), nxt = notes[i + 1] ? Math.round(notes[i + 1][0] / g) : Infinity;
    let l = Math.max(1, Math.round(n[1] / g)); if (s + l > nxt) l = Math.max(1, nxt - s);
    if (out.length && s <= out[out.length - 1][0] * 4) return; // two notes on one grid slot: keep the first
    out.push([s / 4, l / 4, n[2]]);
  });
  return { tempo: T, notes: out };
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
    const q = quantizeSeconds(l.notes), F = FAMS[fam];
    out.push({ id: `${set[0]}-${fam}-${i}`, set, fam, src: l.src || '', tempo: q.tempo, chord: F.chord, chordRoot: F.root, chordTones: F.tones, notes: place(q.notes, F.base) });
  }
  return out;
}
function fromBlues(data) {
  return (data.licks || []).map((l) => {
    const F = FAMS.blues, c = BLUES_CHORD[l.chord] || BLUES_CHORD.I;
    const notes = (l.notes || []).filter((n) => n[3] !== 0).map((n) => [Math.round(n[0] * 4) / 4, Math.max(0.25, Math.round(n[1] * 4) / 4), n[2]]);
    return notes.length ? { id: `b-${l.id}`, set: 'blues', fam: 'blues', src: l.source || '', tempo: 100, chord: c[0], chordRoot: c[1], chordTones: F.tones, notes: place(notes, F.base) } : null;
  }).filter(Boolean);
}
function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }

let cache = null;
function library(root) {
  if (cache) return cache;
  const simple = readJson(path.join(root, 'public', 'licks.json')), blues = readJson(path.join(root, 'public', 'blues-licks.json'));
  const full = readJson(process.env.LICKS_FULL || path.join(root, '..', 'data', 'licks-full.json'));
  const licks = [...(simple ? fromWj('simple', simple) : []), ...(full ? fromWj('full', full) : []), ...(blues ? fromBlues(blues) : [])];
  const sets = {}; for (const l of licks) sets[l.set] = (sets[l.set] || 0) + 1;
  cache = { sets, fams: Object.fromEntries(Object.entries(FAMS).map(([k, v]) => [k, { label: v.label, chord: v.chord }])), licks };
  return cache;
}
const reload = () => { cache = null; };

/* favorites (licks/favorites.json) and the repository the engine can use later (licks/repository.json) */
const favFile = (root) => path.join(root, 'licks', 'favorites.json'), repoFile = (root) => path.join(root, 'licks', 'repository.json');
function favorites(root) { const d = readJson(favFile(root)); return Array.isArray(d && d.ids) ? d.ids : []; }
function saveFavorites(root, ids) { fs.mkdirSync(path.join(root, 'licks'), { recursive: true }); fs.writeFileSync(favFile(root), JSON.stringify({ ids }, null, 1) + '\n'); }
function exportRepository(root) {
  const lib = library(root), favs = new Set(favorites(root)), picked = lib.licks.filter((l) => favs.has(l.id));
  fs.mkdirSync(path.join(root, 'licks'), { recursive: true });
  const f = repoFile(root); if (fs.existsSync(f)) { try { fs.copyFileSync(f, path.join(root, 'licks', 'repository.prev.json')); } catch { /* the old copy is just a courtesy */ } }
  const doc = { about: 'RESONANCE licks repository: the favorites from the Lick manager. Notes: [beat, length in beats, MIDI note], in C major (major, dominant, blues) or A minor (minor, half-diminished, diminished); the chord is what the lick was auditioned over.', exportedAt: new Date().toISOString(), licks: picked };
  fs.writeFileSync(f, JSON.stringify(doc, null, 1) + '\n');
  return { count: picked.length, file: 'licks/repository.json' };
}
module.exports = { library, reload, favorites, saveFavorites, exportRepository, FAMS };
