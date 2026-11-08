'use strict';
/* Fingerprints: a saved, proven performance state.
   fingerprints/<id>.json        the manifest: the recipe (text), the audio checksums, name, mood, parent. Goes into git.
   fingerprints/audio/<id>/*.flac the frozen audio (git-ignored). The manifest says which file belongs to which stem and its SHA-256.
   A manifest is immutable once saved; "save as new" makes a new id with `parent` pointing at the old one.
   The one exception is the `audio` section, which can be replaced when a rebuilt copy has been listened to and accepted. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FILE_RE = /^[A-Za-z0-9_-]{1,60}\.flac$/;
const MAX_FILE = 80 * 1024 * 1024;
const MAX_MANIFEST = 400 * 1024;

const slug = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);

function create(root) {
  const dir = root;
  const audioDir = (id) => path.join(dir, 'audio', id);
  const manifestPath = (id) => path.join(dir, id + '.json');
  const ensure = () => fs.mkdirSync(path.join(dir, 'audio'), { recursive: true });
  const atomic = (file, data) => { const tmp = file + '.' + process.pid + '.tmp'; fs.writeFileSync(tmp, data); fs.renameSync(tmp, file); };

  function read(id) {
    if (!ID_RE.test(id)) return null;
    try { return JSON.parse(fs.readFileSync(manifestPath(id), 'utf8')); } catch { return null; }
  }
  /* 'ok' = every file is there at the right size; 'partial'; 'missing'. (The engine checks the SHA-256 itself when it loads.) */
  function audioState(m) {
    const files = Object.entries((m.audio && m.audio.files) || {});
    if (!files.length) return 'missing';
    let have = 0;
    for (const [f, info] of files) { try { if (fs.statSync(path.join(audioDir(m.id), f)).size === info.bytes) have++; } catch { /* absent */ } }
    return have === files.length ? 'ok' : have ? 'partial' : 'missing';
  }
  function list() {
    ensure();
    const out = [];
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const m = read(f.slice(0, -5)); if (!m) continue;
      out.push({ id: m.id, name: m.name, mood: m.mood || '', parent: m.parent || null, created: m.created, audio: audioState(m), stems: Object.keys((m.audio && m.audio.stems) || {}).length });
    }
    return out.sort((a, b) => String(b.created).localeCompare(String(a.created)));
  }
  function freshId(name) {
    const base = slug(name) || 'fingerprint'; let id = base, n = 2;
    while (fs.existsSync(manifestPath(id))) id = `${base}-${n++}`;
    return id;
  }
  function checkAudioSection(a) {
    if (!a || typeof a !== 'object' || !a.files || typeof a.files !== 'object' || !a.stems || typeof a.stems !== 'object') return 'audio section missing';
    for (const [f, info] of Object.entries(a.files)) {
      if (!FILE_RE.test(f)) return 'bad file name';
      if (!info || !/^[0-9a-f]{64}$/.test(info.sha256) || !Number.isInteger(info.bytes) || info.bytes < 1) return 'bad checksum entry';
    }
    for (const s of Object.values(a.stems)) {
      if (!s || typeof s.renderKey !== 'string' || !Array.isArray(s.files) || s.files.some((f) => !a.files[f])) return 'stem entry does not match files';
    }
    return null;
  }
  /* Every file the manifest lists must be on disk with the SHA-256 the manifest claims, so a saved fingerprint is proven at the moment it is made. */
  function verifyFiles(id, a) {
    for (const [f, info] of Object.entries(a.files)) {
      let b; try { b = fs.readFileSync(path.join(audioDir(id), f)); } catch { return `audio file ${f} is not on disk`; }
      if (b.length !== info.bytes || crypto.createHash('sha256').update(b).digest('hex') !== info.sha256) return `audio file ${f} does not match its checksum`;
    }
    return null;
  }
  function save(input) {
    ensure();
    if (!input || typeof input !== 'object') return { error: 'bad manifest' };
    if (JSON.stringify(input).length > MAX_MANIFEST) return { error: 'manifest too large' };
    if (!input.recipe || typeof input.recipe !== 'object') return { error: 'recipe missing' };
    const name = String(input.name || '').trim().slice(0, 80); if (!name) return { error: 'name missing' };
    let id = input.id ? String(input.id) : freshId(name);
    if (!ID_RE.test(id)) return { error: 'bad id' };
    if (fs.existsSync(manifestPath(id))) return { error: 'exists', status: 409 };
    if (input.parent != null && !(ID_RE.test(String(input.parent)) && fs.existsSync(manifestPath(String(input.parent))))) return { error: 'parent not found' };
    const bad = checkAudioSection(input.audio); if (bad) return { error: bad };
    const unproven = verifyFiles(id, input.audio); if (unproven) return { error: unproven };
    const m = { format: 1, id, name, mood: String(input.mood || '').slice(0, 80), parent: input.parent || null, created: new Date().toISOString(), recipe: input.recipe, provenance: input.provenance || {}, audio: input.audio };
    atomic(manifestPath(id), JSON.stringify(m, null, 1) + '\n');
    return { manifest: m };
  }
  /* A rebuilt copy that was listened to and accepted becomes the new proven audio (the recipe and everything else stay as they were). */
  function replaceAudio(id, audio) {
    const m = read(id); if (!m) return { error: 'not found', status: 404 };
    const bad = checkAudioSection(audio); if (bad) return { error: bad };
    const unproven = verifyFiles(id, audio); if (unproven) return { error: unproven };
    m.audio = audio; m.reproven = new Date().toISOString();
    atomic(manifestPath(id), JSON.stringify(m, null, 1) + '\n');
    return { manifest: m };
  }
  /* Raw FLAC bytes into audio/<id>/<file>. Allowed while the fingerprint is being made (no manifest yet) or with replace=true on an existing one. */
  function putAudio(id, file, bytes, replace) {
    if (!ID_RE.test(id) || !FILE_RE.test(file)) return { error: 'bad name' };
    if (!Buffer.isBuffer(bytes) || bytes.length < 42 || bytes.length > MAX_FILE || bytes.toString('latin1', 0, 4) !== 'fLaC') return { error: 'not a FLAC file' };
    if (fs.existsSync(manifestPath(id)) && !replace) return { error: 'fingerprint is saved: audio cannot change', status: 409 };
    fs.mkdirSync(audioDir(id), { recursive: true });
    atomic(path.join(audioDir(id), file), bytes);
    return { ok: true };
  }
  function audioFile(id, file) {
    if (!ID_RE.test(id) || !FILE_RE.test(file)) return null;
    const f = path.join(audioDir(id), file); return fs.existsSync(f) ? f : null;
  }
  /* Removes the manifest and the audio. (The manifest is in git, so a committed one can be brought back with git.) */
  function remove(id) {
    if (!ID_RE.test(id) || !fs.existsSync(manifestPath(id))) return { error: 'not found', status: 404 };
    fs.rmSync(audioDir(id), { recursive: true, force: true });
    fs.unlinkSync(manifestPath(id));
    return { ok: true };
  }
  return { list, read, save, remove, replaceAudio, putAudio, audioFile, ID_RE, FILE_RE, MAX_FILE, MAX_MANIFEST, audioState };
}
module.exports = { create };
