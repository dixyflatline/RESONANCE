#!/usr/bin/env node
/* Fingerprint compatibility check: every fingerprint on disk (fingerprints/*.json) and every fixture (tools/fixtures/fp/*.json) must migrate to the current
   schema without throwing and come out well formed. Run it after changing public/fp-schema.js:  node tools/fp-compat.js */
const fs = require('fs'), path = require('path'), S = require('../public/fp-schema.js');
const dirs = [path.join(__dirname, '..', 'fingerprints'), path.join(__dirname, 'fixtures', 'fp')];
let n = 0, bad = 0; const fail = (f, why) => { bad++; console.log(`FAIL ${f}: ${why}`); };
for (const d of dirs) { if (!fs.existsSync(d)) continue; for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.json'))) {
  n++; let m; try { m = JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')); } catch (e) { fail(f, 'not json'); continue; }
  try {
    const o = S.migrate(m), r = o.manifest.recipe;
    if (!r || (Number(r.v) || 0) < S.V) fail(f, `recipe.v is ${r && r.v}, expected ${S.V}`);
    else if (!r.play || typeof r.play !== 'object') fail(f, 'no play section');
    else if (['active', 'xy', 'ceil'].some((k) => k in r)) fail(f, 'legacy top-level play fields left behind');
    else { const again = S.migrate(o.manifest); if (JSON.stringify(again.manifest) !== JSON.stringify(o.manifest)) fail(f, 'migration is not idempotent'); else console.log(`ok   ${f} (v${o.from} -> v${r.v}, play keys: ${Object.keys(r.play).filter((k) => k !== 'v').join(',') || 'none'})`); }
  } catch (e) { fail(f, 'threw ' + e.message); }
} }
/* odd inputs never throw */
for (const x of [null, {}, { recipe: null }, { recipe: { v: 99, play: { zzz: 1 } } }, { recipe: { v: 'x' } }]) { try { S.migrate(x); } catch (e) { fail('odd input ' + JSON.stringify(x), e.message); } }
const nw = S.migrate({ recipe: { v: S.V + 5, play: { future: { a: 1 } } } }); if (!nw.newer || JSON.stringify(S.unknownPlay(nw.manifest.recipe.play)) !== '{"future":{"a":1}}') fail('newer version', 'a newer file must be flagged and its unknown keys kept');
console.log(`${n} fingerprint file(s) checked, ${bad} problem(s)`); process.exit(bad ? 1 : 0);
