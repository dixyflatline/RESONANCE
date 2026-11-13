/* Drum voice -> pad for the drum kits (public/midi.html and groove.html carry the same rules; the engine uses this copy).
   A kit answers by pad name, by General MIDI / XG key, or by hand (its saved map). */
window.DrumMap = (() => {
const VOICES = [['kick', 'Kick'], ['snare', 'Snare'], ['snareRim', 'Snare rim'], ['stick', 'Side stick'], ['clap', 'Clap'], ['hatClosed', 'Hi-hat closed'], ['hatPedal', 'Hi-hat pedal'], ['hatOpen', 'Hi-hat open'], ['tomHi', 'Tom high'], ['tomMid', 'Tom mid'], ['tomLow', 'Tom low'], ['crash', 'Crash'], ['ride', 'Ride'], ['rideBell', 'Ride bell']];
const GMKEY = { kick: 36, snare: 38, snareRim: 40, stick: 37, clap: 39, hatClosed: 42, hatPedal: 44, hatOpen: 46, tomLow: 43, tomMid: 45, tomHi: 48, crash: 49, ride: 51, rideBell: 53 }; /* the General MIDI note of each voice: a kit built on a GM or XG layout answers on these keys */
const RE = { kick: /kick|kik|\bbd\b|bass ?drum|808/i, snare: /snr|snare/i, snareRim: /rim|rimshot|elec/i, stick: /stick|xstick|cross/i, clap: /clap/i, hatClosed: /closed|clsd|hat/i, hatPedal: /pedal|foot/i, hatOpen: /open|opn/i, tomHi: /tom.*(hi|high|1)|(hi|high).*tom/i, tomMid: /tom.*(mid|2)|mid.*tom/i, tomLow: /tom.*(lo|low|floor|3)|(lo|low|floor).*tom/i, crash: /crash|china|splash/i, ride: /ride/i, rideBell: /ride.*bell|bell.*ride|\bbell\b/i };
const FALL = { hatPedal: ['hatClosed'], hatOpen: ['hatClosed'], hatClosed: [], snareRim: ['snare'], stick: ['snare'], clap: ['snare'], tomHi: ['tomMid', 'tomLow'], tomMid: ['tomHi', 'tomLow'], tomLow: ['tomMid', 'tomHi'], crash: ['ride'], ride: ['crash'], rideBell: ['ride', 'crash'], kick: [], snare: [] };
const kitMode = (kit) => (kit.map && kit.map._mode) || 'name';
function autoPad(kit, voice) { /* the pad this kit gives a voice when nothing is assigned by hand: by General MIDI / XG key, or by the pad's name */
  const mode = kitMode(kit), hit = (v) => {
    if (mode === 'key') { const n = GMKEY[v]; return kit.pads.find((q) => q.keyLo != null ? n >= q.keyLo && n <= q.keyHi : q.key === n) || kit.pads.find((q) => q.key === n); }
    if (mode === 'hand') return null;
    const re = RE[v]; let list = kit.pads.filter((q) => re && re.test(q.name));
    if (v === 'snareRim') list = list.filter((q) => !/conga|bongo|timb|cow|tom/i.test(q.name)); if (v === 'snare') list = list.filter((q) => !RE.snareRim.test(q.name) && !RE.stick.test(q.name)); if (v === 'hatClosed') list = list.filter((q) => !RE.hatOpen.test(q.name) && !RE.hatPedal.test(q.name)); if (v === 'ride') list = list.filter((q) => !RE.rideBell.test(q.name));
    return list[0] || null;
  };
  for (const v of [voice, ...(FALL[voice] || [])]) { const q = hit(v); if (q) return q; } return null;
}
function padFor(kit, voice) { const f = kit.map && kit.map[voice]; const q = f && kit.pads.find((x) => x.file === f); return q || autoPad(kit, voice); }
  return { VOICES, GMKEY, RE, FALL, kitMode, autoPad, padFor };
})();
