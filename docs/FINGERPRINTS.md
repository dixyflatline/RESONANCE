# Fingerprints (V2 design)

Status: design, agreed in conversation, not built yet. Branch: `V2`.

Decided: the interface says **fingerprint** everywhere. The word **song** is kept free for a later layer (song structure), which will be designed after this one. The audio lives inside the repo folder, git-ignored.

## The idea

A **fingerprint** is a saved, proven performance state: the exact sounds, templates, key, tempo, seed and settings, plus the rendered audio. Load it and it plays exactly as it did when you proved it, with no re-render and no re-testing of kits or instruments. Over time the fingerprints become a collection in different moods, arranged into set lists (and later into songs, once the song structure is designed).

Why: loading a kit today re-renders every Melodic and Rhythmic stem from scratch (about 20 offline renders per kit, nothing kept), which is slow, and a performer wants the same proven sound every time.

It extends what exists. Today `Kit -> Template -> Favorite` (see `lib/kits.js`): a Favorite is a kit plus a melodic and a rhythmic template plus Microcosm settings. A fingerprint is a Favorite plus the things that decide the sound (key, tempo, seed, chart, variations, pad positions) plus the audio.

## What is stored, and where

| Part | Contents | Where | In git? |
| --- | --- | --- | --- |
| Manifest | the recipe (text), checksums of the audio, name, mood tags, parent, the synth version it was proven with | `fingerprints/<id>.json` | yes, a few KB each |
| Audio | every rendered stem layer, lossless, plus the piano-roll notes | `fingerprints/audio/<id>/` | no (git-ignored; back it up, for example to Dropbox) |

A manifest never contains audio, so a repo backup stays tiny and the text alone can rebuild a fingerprint.

Sketch of a manifest:

```json
{
  "format": 1,
  "id": "peace-desert-a",
  "name": "Peace desert",
  "mood": ["calm", "desert"],
  "parent": null,
  "created": "2026-11-08",
  "recipe": {
    "favorite": { "kit": "...", "melodic": "melodic-synth", "rhythmic": "world-percussion", "mix": {}, "micro": {} },
    "pack": "layers", "tempo": 50, "beatsPerBar": 4, "key": "D", "mode": "minor", "seed": 1,
    "chart": null, "varSeeds": {}, "xy": {}, "settings": {}, "sampleRate": 48000
  },
  "audio": { "stems": [{ "name": "Arp", "layers": ["arp-0.flac", "arp-1.flac", "arp-2.flac"], "sha256": ["...", "...", "..."] }] },
  "provenance": { "synthCommit": "<git commit of public/synth.js>", "browser": "Firefox 1xx" }
}
```

Saved fingerprints are immutable. "Save as new" writes a new file with `parent` pointing to the original, so git keeps the history.

## Loading

1. **Proven audio found and checksums match:** play it. Nothing is rendered.
2. **Audio missing or damaged:** rebuild from the recipe and say so on screen.
3. **Rebuilt audio differs from the recorded checksums** (a different browser or CPU can differ in the last decimals; a changed `synth.js` can differ on purpose): flag "rebuilt, listen before the show" and let the performer accept it as the new proven copy. A rebuild is equivalent, not bit-identical. To rebuild exactly, check out the recorded `synthCommit` first.

## Performing

- Instant changes need no render: XY pads, mute, volume, effects, the on/off buttons.
- Changes that re-render: a new variation, another kit, a new key or tempo. These are the slow ones, so they should go live after the base layer and render the two complexity layers in the background.
- When an improvisation works, **Save as new fingerprint** captures the live state and its audio.

## Set lists and checks

- A set list is an ordered list of fingerprints (`fingerprints/sets/<name>.json`). The next fingerprint is preloaded into memory while the current one plays.
- `npm run check-fingerprints` loads a set list, verifies checksums, decodes everything and reports each fingerprint as proven, rebuilt or missing. Run it at soundcheck. It needs no internet.

## Sizes

Measured with the encoder below on real rendered stems (38-second stereo loops, 48 kHz): FLAC is 16% to 35% of the 16-bit WAV size, about 1 to 2.6 MB per stem layer. A fingerprint has about 21 layers, so roughly 30 to 50 MB, and a set of 20 fingerprints is roughly 0.6 to 1 GB. FLAC rather than MP3 or Opus, because lossy codecs break the sample-exact seam where each loop wraps.

Saving a fingerprint encodes each layer in about 0.4 s (measured on a slow 2-core test machine, so faster on the performance laptop). Loading decodes each layer in about 0.1 to 0.2 s, which is what replaces the 6 to 22 s render of each layer.

## The FLAC encoder (built)

`public/flac-encoder.js` is a dependency-free lossless FLAC encoder, so nothing has to be installed (no ffmpeg or flac) and it works offline at a venue. `ResonanceFlac.encodeAudioBuffer(audioBuffer)` returns the bytes of a `.flac` file. Samples are rounded to 16 bits as `round(x * 32768)`, which is the only loss (the render is 32-bit float, 16-bit is the stored precision).

- Tested with `npm run test-flac`: nine tricky signals (silence, noise, clipping, one-sample blocks) are encoded and decoded again with an independent decoder in the test, which also checks every frame's checksum. Samples must come back identical. If ffmpeg is installed it is used as a second opinion. On the development machine ffmpeg also decoded real rendered stems with zero differences.
- Browsers decode the files with `decodeAudioData`. **A browser's decoded floats are not guaranteed to equal `int / 32768` exactly**: Chromium, for example, divides positive 16-bit samples by 32767, which differs by less than one 16-bit step (below -90 dB, inaudible) on loud positive samples. So checksums in a manifest are over the **stored file bytes** (SHA-256 of the `.flac`), never over decoded audio. Firefox has not been checked yet.
- It uses fixed predictors, not the heavier linear prediction of the reference encoder, so files are a little larger than `flac -8` would make them.

## Open questions and risks

Resolved: naming (fingerprint), where the audio lives (in the repo, git-ignored), and FLAC encoding (a built-in JavaScript encoder, see above).

- **Public mode.** Saved fingerprints and their audio are operator-only, like the sound kits: they are never served to the audience.
- **Firefox.** The render and checksum behavior should be checked in Firefox, the default performance browser.

## Build order

1. Save and load a fingerprint: manifest, frozen audio, checksums, rebuild from the recipe.
2. Set lists, preloading and `npm run check-fingerprints`.
3. Going live after the base layer, for faster improvisation.
