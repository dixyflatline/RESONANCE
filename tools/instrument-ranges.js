#!/usr/bin/env node
// The playable range of real instruments (MIDI note numbers, concert pitch), used for recorded voices: a note outside the range is moved
// by whole octaves into it, so a flute never plays below its lowest note and a sample is never stretched past the notes it was recorded for.
//
//   node tools/instrument-ranges.js          add "range" to every voice of soundkits/*/kit.json that has a known instrument name and none yet
//   node tools/instrument-ranges.js --force  set them again
//
// tools/sf2-extract.js uses rangeFor() for each new voice (--range 52-84 overrides it, --range none leaves the voice without a range).
// Besides this range, the engine also keeps a voice inside the keys its recordings cover (the zones), see sampleNote in public/synth.js.
const fs = require('fs');
const path = require('path');

const RANGES = [ /* [name pattern, lowest, highest], the first match wins */
  [/english ?horn|cor anglais/i, 52, 84], [/oboe/i, 58, 93], [/pan ?flute/i, 60, 96], [/shakuhachi/i, 55, 91], [/ocarina|whistle/i, 69, 96], [/piccolo/i, 74, 108], [/flute/i, 60, 96], [/clarinet/i, 50, 91],
  [/contra ?bassoon/i, 22, 55], [/bassoon/i, 34, 75], [/french horn|^horn/i, 35, 77], [/post ?horn|fanfare|cornet|flugel|trumpet/i, 55, 82], [/trombone/i, 40, 70],
  [/violin/i, 55, 100], [/viola/i, 48, 88], [/cello/i, 36, 84], [/(arco|pizz|dark)[^a-z]*bass|double bass|contrabass/i, 28, 67],
  [/irish harp/i, 29, 96], [/harp/i, 24, 103], [/koto/i, 43, 81], [/dulcimer/i, 48, 88],
  [/vibe/i, 53, 89], [/marimba/i, 45, 96], [/tubular/i, 60, 77], [/celesta/i, 60, 108], [/steel ?drum/i, 52, 88],
  [/shenai|mizmar/i, 58, 91], [/er-?hu|rebab|dulcet bow/i, 55, 96], [/oud/i, 40, 81], [/shamisen/i, 52, 88], [/santur|psaltry|psaltines|cimbalon|svkiyaki/i, 48, 93], [/sitar|fragrant tar|^tar$/i, 48, 88],
  [/ney|suling|siku|panpipe/i, 55, 96], [/bagpipe|chanter/i, 65, 86], [/bali reeds|uduhachi/i, 55, 91], [/mbira|kalimba|belafon|likembe|afro mallets/i, 48, 93],
  [/male choir/i, 40, 67], [/femme choir|female choir/i, 57, 86],
  [/glocken/i, 79, 108], [/tubular/i, 60, 77], [/music ?box/i, 60, 96], [/tinker|magic bells|bell ensemble/i, 72, 108], [/light mallet/i, 53, 96], [/bass/i, 28, 67], /* bass guitar E1 to about G4 */
  [/b3|organ|hammond/i, 36, 96], [/wurli|rhodes|tine ?ep|electric piano|e\.? ?piano/i, 28, 100],
];
const rangeFor = (name) => { const r = RANGES.find(([re]) => re.test(String(name || ''))); return r ? [r[1], r[2]] : null; };
module.exports = { RANGES, rangeFor };

if (require.main === module) {
  const dir = path.join(__dirname, '..', 'soundkits'), force = process.argv.includes('--force'); let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = e.isDirectory() ? path.join(dir, e.name, 'kit.json') : null; if (!f || !fs.existsSync(f)) continue;
    const k = JSON.parse(fs.readFileSync(f, 'utf8')); let ch = false;
    for (const [slot, v] of Object.entries(k.voices || {})) {
      if (!v || typeof v !== 'object' || v.voice !== 'sample' || (v.range && !force)) continue;
      const r = rangeFor(v.name); if (r) { v.range = r; ch = true; n++; console.log(`${e.name}/${slot}: ${v.name} -> ${r[0]}-${r[1]}`); }
    }
    if (ch) fs.writeFileSync(f, JSON.stringify(k, null, 2) + '\n');
  }
  console.log(n + ' voice(s) updated');
}
