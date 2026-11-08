# Fingerprints (V2 design)

Status: design, agreed in conversation, not built yet. Branch: `V2`.

## The idea

A **fingerprint** is a saved, proven performance of one song: the exact sounds, templates, key, tempo, seed and settings, plus the rendered audio. Load it and it plays exactly as it did when you proved it, with no re-render and no re-testing of kits or instruments. Over time the fingerprints become a collection of songs in different moods, arranged into set lists.

Why: loading a kit today re-renders every Melodic and Rhythmic stem from scratch (about 20 offline renders per kit, nothing kept), which is slow, and a performer wants the same proven sound every time.

It extends what exists. Today `Kit -> Template -> Favorite` (see `lib/kits.js`): a Favorite is a kit plus a melodic and a rhythmic template plus Microcosm settings. A fingerprint is a Favorite plus the things that decide the sound (key, tempo, seed, chart, variations, pad positions) plus the audio.

## What is stored, and where

| Part | Contents | Where | In git? |
| --- | --- | --- | --- |
| Manifest | the recipe (text), checksums of the audio, name, mood tags, parent, the synth version it was proven with | `songs/<id>.json` | yes, a few KB each |
| Audio | every rendered stem layer, lossless, plus the piano-roll notes | `songs/audio/<id>/` | no (git-ignored; back it up, for example to Dropbox) |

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

- A set list is an ordered list of fingerprints (`songs/sets/<name>.json`). The next song is preloaded into memory while the current one plays.
- `npm run check-songs` loads a set list, verifies checksums, decodes everything and reports each song as proven, rebuilt or missing. Run it at soundcheck. It needs no internet.

## Sizes

About 7 MB per stem layer as 16-bit WAV, 21 layers per kit, so about 150 MB per fingerprint uncompressed and roughly 60 to 80 MB as FLAC. A 20-song set is about 1.5 GB. FLAC rather than MP3 or Opus, because lossy codecs break the sample-exact seam where each loop wraps.

## Open questions and risks

- **Encoding FLAC.** Browsers cannot encode FLAC natively. Options: the engine page sends 16-bit WAV to the server, which compresses it with `flac` or `ffmpeg` if installed (otherwise keeps WAV); or a small JavaScript FLAC encoder in the page. Decide after checking what is installed on the performance laptop.
- **Naming.** "Song" in the interface and "fingerprint" as the technical word, or fingerprint everywhere. To confirm.
- **Where the audio lives.** Inside the repo folder (git-ignored) is simplest; a path outside the repo (for example in Dropbox) avoids a second backup step. To confirm.
- **Public mode.** Saved songs and audio are operator-only, like the sound kits: they are never served to the audience.
- **Firefox.** The render and checksum behavior should be checked in Firefox, the default performance browser.

## Build order

1. Save and load a fingerprint: manifest, frozen audio, checksums, rebuild from the recipe.
2. Set lists, preloading and `npm run check-songs`.
3. Going live after the base layer, for faster improvisation.
