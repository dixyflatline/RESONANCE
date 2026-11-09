/* Fingerprint schema: the version, the table of performance parameters, and the migrations that bring an old fingerprint up to date.
   Works in the browser (window.FpSchema) and in node (tools/fp-compat.js).

   A fingerprint's recipe has two parts:
   - the AUDIO fields at the top level (base, picks, tempo, tempoOverride, beatsPerBar, timeSel, key, seed, varSeeds, lush, custom, xmlName, micro).
     They decide how stems are rendered (the render key), so they are frozen: never rename or reinterpret one, or every saved fingerprint would stop being "proven".
   - recipe.play: the PERFORMANCE parameters (what is on, pads, mixer ceilings, quantize, runs, fades, brightness, volume, ...). Adding one never touches the audio.

   To add a parameter: add a line to PLAY below (with the version it appeared in), and its get/set in engine.js. Saving and loading both follow this table.
   To move or rename one: bump V, add a migration for the old version, keep the old key readable. Old files on disk are never edited; they are migrated in memory on load,
   and a re-save writes the current version. Unknown keys in play are kept and written back, so a newer fingerprint survives an older app.
   miss: what loading does when the fingerprint has no value for the parameter: 'keep' = leave the current setting alone; 'default' = apply dflt. */
(function (root, factory) { if (typeof module === 'object' && module.exports) module.exports = factory(); else root.FpSchema = factory(); })(typeof self !== 'undefined' ? self : this, function () {
  const V = 2; /* recipe.v: 1 = flat (no play section), 2 = audio fields + play section */
  const PLAY_V = 1; /* recipe.play.v: bump when a play parameter changes meaning */
  const PLAY = {
    active:   { since: 1, miss: 'keep' },            /* instruments that are on, by name */
    xy:       { since: 1, miss: 'keep' },            /* pads: { instrument name: {x, y, v} } (old files: by id) */
    ceil:     { since: 1, miss: 'default', dflt: {} }, /* mixer ceilings: { instrument name: 0..1 } */
    quantize: { since: 2, miss: 'keep' },
    runs:     { since: 2, miss: 'keep' },
    fadeIn:   { since: 2, miss: 'keep' },
    fadeOut:  { since: 2, miss: 'keep' },
    /* (master volume and brightness are not saved: a song change must not move them. A fingerprint that has them keeps them as unknown settings.) */
    chordInst: { since: 2, miss: 'keep' },
    xmlRead:  { since: 2, miss: 'keep' },
    xmlGrain: { since: 2, miss: 'keep' }
  };
  /* from version n to n + 1: take a recipe, return the new one (never mutate the input) */
  const MIGRATIONS = {
    1: (r) => { const play = { v: PLAY_V }; for (const k of ['active', 'xy', 'ceil']) if (r[k] !== undefined) play[k] = r[k]; const o = { ...r, v: 2, play }; for (const k of ['active', 'xy', 'ceil']) delete o[k]; return o; }
  };
  /* manifest in, { manifest, from, newer } out. Never throws on odd input: a recipe it cannot read is returned as it is. */
  function migrate(m) {
    if (!m || typeof m.recipe !== 'object' || !m.recipe) return { manifest: m, from: null, newer: false };
    let r = m.recipe; const from = Number(r.v) || 1; let v = from;
    while (v < V) { const f = MIGRATIONS[v]; if (!f) break; r = f(r); v = Number(r.v) || v + 1; }
    if (!r.play || typeof r.play !== 'object') r = { ...r, play: { v: PLAY_V } };
    return { manifest: { ...m, recipe: r }, from, newer: from > V };
  }
  const unknownPlay = (play) => { const o = {}; if (play) for (const k of Object.keys(play)) if (k !== 'v' && !PLAY[k]) o[k] = play[k]; return o; };
  return { V, PLAY_V, PLAY, MIGRATIONS, migrate, unknownPlay };
});
