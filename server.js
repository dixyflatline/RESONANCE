// RESONANCE PoC — Fangzhang 方丈, the stem trigger server
// - Serves the audience client (/), the audio engine (/engine) and sample packs (/packs/*)
// - WebSocket hub at /ws: audience taps -> desired state -> engine plays it on the master clock
// - Input is source-agnostic (see handleInput) so a biosensor feed can join or replace taps later.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WebSocketServer } = require('ws');
const { scanPacks, summary, publicGroup } = require('./lib/packs');
const { Sim } = require('./lib/sim');
const Kits = require('./lib/kits');
const Sound = require('./lib/soundkits');
const Licks = require('./lib/licks');

const PORT = Number(process.env.PORT) || 8080;
// When deployed publicly, set ENGINE_KEY so only you can run the audio engine or send
// admin/sensor input. Open the engine as /engine?key=<ENGINE_KEY>. Unset = no key (local use).
const ENGINE_KEY = process.env.ENGINE_KEY || '';
const crypto = require('crypto');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const safeEq = (a, b) => typeof a === 'string' && typeof b === 'string' && crypto.timingSafeEqual(sha(a), sha(b)); // compares in constant time, so the key cannot be guessed from response times
const keyOk = (k) => !ENGINE_KEY || safeEq(String(k || ''), ENGINE_KEY);
// The public web address of this show (for example https://play.01melody.com, a tunnel to this machine, see docs/PUBLIC-ACCESS.md). When set, the engine's QR code encodes it,
// so the code is the same at every venue and phones reach the show over their own mobile data or any Wi-Fi.
const configError = (msg) => { console.error('\n  ' + msg.split('\n').join('\n  ') + '\n'); process.exit(78); }; // 78 = the supervisor (npm start) does not retry a configuration mistake
const PUBLIC_URL = (() => { const u = (process.env.PUBLIC_URL || '').trim(); if (!u) return ''; try { const p = new URL(u); return p.origin + '/'; } catch { return configError('PUBLIC_URL is not a valid web address: ' + u + '\nIt should look like https://play.01melody.com'); } })();
// Public mode: the show is reachable from the internet (PUBLIC_URL is set, or PUBLIC_MODE=1). Then the server is strict: it refuses to start without a strong ENGINE_KEY,
// and strangers get ONLY the audience page, its four small files and the WebSocket. Everything else (the engine, sound kits, sample packs, the API) needs the key.
const PUBLIC_MODE = !!PUBLIC_URL || process.env.PUBLIC_MODE === '1';
if (PUBLIC_MODE && ENGINE_KEY.length < 20) configError(ENGINE_KEY
  ? 'ENGINE_KEY is too short for a public show (' + ENGINE_KEY.length + ' characters; use at least 20).\nMake a strong one with: npm run keygen'
  : 'PUBLIC_URL is set but ENGINE_KEY is not, so anyone who finds the address could run your engine.\nMake a key with: npm run keygen\nThen start with: ENGINE_KEY=<the key> PUBLIC_URL=' + (PUBLIC_URL || 'https://play.01melody.com') + ' npm start');
const PUBLIC_FILES = new Set(['/', '/client', '/xy.js', '/roll.js', '/logo.png', '/show-config.js']); // what a stranger may fetch in public mode
const MAX_CLIENTS = Number(process.env.MAX_CLIENTS) || 400; // phones connected at once
const MAX_PER_IP = Number(process.env.MAX_PER_IP) || 25; // phones from one internet address (mobile carriers put many phones behind one address, so this is generous)
const MSG_RATE = Number(process.env.MSG_RATE) || 40; // messages per second one phone may send (pad moves are the busy ones); more are dropped
function takeToken(ws) { const now = Date.now(), cap = MSG_RATE * 2, b = ws.bucket || (ws.bucket = { t: cap, at: now }); b.t = Math.min(cap, b.t + (now - b.at) / 1000 * MSG_RATE); b.at = now; if (b.t < 1) return false; b.t -= 1; return true; }
// The rehearsal tools (the monitor page, the audience simulator) are for the operator only. Without ENGINE_KEY they answer only to the machine the server
// runs on (a request that came through a proxy counts as remote); with ENGINE_KEY set, anyone who has the key.
const isLoopback = (req) => !req.headers['x-forwarded-for'] && !req.headers.forwarded && !req.headers['cf-connecting-ip'] && !req.headers['x-real-ip'] && !req.headers['tailscale-funnel-request'] && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
/** Who is really asking. Proxy headers are believed only when the connection itself comes from this machine (the tunnel program), never from the network. */
const LOOP_ADDR = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
const clientIp = (req) => { const h = req.headers; if (!LOOP_ADDR.includes(req.socket.remoteAddress)) return req.socket.remoteAddress || '?'; return String(h['cf-connecting-ip'] || (h['x-forwarded-for'] || '').split(',')[0].trim() || h['x-real-ip'] || req.socket.remoteAddress); };
// Wrong keys: after 5 in a row an address is locked out for a minute, doubling each further miss (to 15 minutes). This machine itself is never locked out.
const keyFails = new Map();
const lockedOut = (req) => { if (isLoopback(req)) return false; const f = keyFails.get(clientIp(req)); return !!f && f.until > Date.now(); };
function keyMiss(req) { if (isLoopback(req)) return; const ip = clientIp(req), f = keyFails.get(ip) || { n: 0, until: 0, at: 0 }; f.n++; f.at = Date.now(); if (f.n >= 5) f.until = Date.now() + Math.min(15 * 60000, 60000 * 2 ** (f.n - 5)); keyFails.set(ip, f); if (f.n === 5) console.log(new Date().toISOString().slice(11, 19), `address ${ip} locked out after 5 wrong keys`); }
setInterval(() => { const old = Date.now() - 3600000; for (const [ip, f] of keyFails) if (f.at < old) keyFails.delete(ip); }, 600000).unref();
/** A key that was presented (header or ?key=): right or wrong. Counts misses and honours the lockout. */
function authKey(req, k) {
  if (!ENGINE_KEY) return true;
  if (lockedOut(req)) return false;
  if (safeEq(String(k), ENGINE_KEY)) { keyFails.delete(clientIp(req)); return true; }
  keyMiss(req); return false;
}
// After a right key the server hands the operator's browser a cookie, so the engine page's own requests (sound kits, packs, status) carry the proof without the key in every address.
// The cookie is an HMAC of the key, so changing ENGINE_KEY invalidates it, and it is HttpOnly + SameSite=Strict.
const COOKIE = 'rk';
const COOKIE_VAL = ENGINE_KEY ? crypto.createHmac('sha256', ENGINE_KEY).update('resonance-operator-v1').digest('hex') : '';
const cookieOf = (req) => { const m = /(?:^|;\s*)rk=([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie || ''); return m ? m[1] : ''; };
/** Is this request (or WebSocket upgrade) the operator? With ENGINE_KEY: the right key or cookie. Without one (local use only): this machine. */
function adminReq(req, url) {
  if (!ENGINE_KEY) return isLoopback(req);
  const key = req.headers['x-engine-key'] || url.searchParams.get('key');
  if (key) return authKey(req, key);
  const c = cookieOf(req);
  return !!c && !lockedOut(req) && safeEq(c, COOKIE_VAL);
}
/** A browser page on another site must not be able to drive the operator's server (cross-site request): a request that names an Origin must name this server. */
const sameOrigin = (req) => { const o = req.headers.origin; if (!o) return true; try { return new URL(o).host === req.headers.host; } catch { return false; } };
const STARTED = Date.now();
const SUPERVISED = process.env.RESONANCE_SUPERVISED === '1'; // started by tools/run.js (npm start): can restart itself

// "Build" id = newest modification time of the code. Pages compare it to know when to reload.
function buildId() {
  let m = 0;
  const walk = (d) => { try { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else m = Math.max(m, fs.statSync(f).mtimeMs); } } catch { /* ignore */ } };
  walk(path.join(__dirname, 'public')); walk(path.join(__dirname, 'lib'));
  try { m = Math.max(m, fs.statSync(__filename).mtimeMs); } catch { /* ignore */ }
  return Math.round(m).toString(36);
}
const ROOT = __dirname;
const CONFIG_PATH = process.env.RESONANCE_CONFIG ? path.resolve(ROOT, process.env.RESONANCE_CONFIG) : path.join(ROOT, 'config.json'); // RESONANCE_CONFIG: another settings file (the one-page listening site uses config.onepager.json)
const PACKS_DIR = path.join(ROOT, 'packs');
const KITS_DIR = path.join(ROOT, 'kits'); // older favorites (read, and removed from here too)
const Fingerprints = require('./lib/fingerprints').create(path.join(ROOT, 'fingerprints')); // saved performance states (docs/FINGERPRINTS.md)
const FAV_DIR = path.join(ROOT, 'favorites'); // favorites are saved here
/** The Groove MIDI Dataset: a folder under midi-library/ that holds info.csv (drummer, session, id, style, bpm, beat_type, time_signature, midi_filename, ..., duration). Found once and read again when the file changes. */
let midiCache = null;
function midiLibrary() {
  const root = path.join(ROOT, 'midi-library'); let dir = null;
  const look = (d, depth) => { if (dir || depth > 3) return; let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } if (ents.some((e) => e.isFile() && e.name === 'info.csv')) { dir = d; return; } for (const e of ents) if (e.isDirectory() && !e.name.startsWith('.')) look(path.join(d, e.name), depth + 1); };
  look(root, 0); if (!dir) return null;
  let mt = 0; try { mt = fs.statSync(path.join(dir, 'info.csv')).mtimeMs; } catch { return null; }
  if (midiCache && midiCache.dir === dir && midiCache.mt === mt) return midiCache;
  const rows = fs.readFileSync(path.join(dir, 'info.csv'), 'utf8').split(/\r?\n/).filter(Boolean), head = rows.shift().split(','), col = (n) => head.indexOf(n), items = [], byId = new Map();
  for (const r of rows) { const c = r.split(','), file = c[col('midi_filename')]; if (!file || file.includes('..') || !fs.existsSync(path.join(dir, file))) continue; const it = { id: c[col('id')], drummer: c[col('drummer')], style: c[col('style')], bpm: Number(c[col('bpm')]), type: c[col('beat_type')], sig: c[col('time_signature')], dur: Number(c[col('duration')]) || 0, file }; items.push({ id: it.id, name: path.basename(file), drummer: it.drummer, style: it.style, bpm: it.bpm, type: it.type, sig: it.sig, dur: it.dur }); byId.set(it.id, it); }
  return (midiCache = { dir, mt, items, byId });
}
const DRUMKITS_DIR = path.join(ROOT, 'drumkits'); // drum kits cut from SoundFonts (tools/sf2-drumkit.js): drumkits/<id>/kit.json + one WAV per pad. Git-ignored: they are your own purchased samples.
const SOUNDKITS_DIR = path.join(ROOT, 'soundkits'); // sound kits: the voice of each melodic role (lib/soundkits.js)

// config.json: global settings (default pack, quantize, fades) + fallback tempo/key for packs that don't set their own.
function loadConfig() { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); }
let config = loadConfig();

// ---- Sample packs --------------------------------------------------------
// Each folder in packs/ is a pack (see packs/README.md). The list is re-scanned whenever the
// pack browser asks for it, so dropping in a new folder needs no restart.
let packList = [];
function rescan() { packList = scanPacks(PACKS_DIR, config); return packList; }
rescan();
let active = packList.find((p) => p.id === config.pack && p.playable) || packList.find((p) => p.playable);
if (!active) {
  console.error('\n  No playable sample packs found in packs/. Add a pack folder (see packs/README.md) or run: npm run fetch-stems\n');
  process.exit(1);
}

// ---- Kits (see lib/kits.js) ----------------------------------------------
// `active` is the live pack. When a kit swaps the Melodic / Rhythmic sounds, `active` becomes a copy of `activeBase` (the pack chosen in the pack browser)
// with those groups' stems replaced; core synth and the nature samples are untouched and keep playing. The swap waits until the groups it changes are silent.
let activeBase = active, activeKit = null, activePicks = {}, kitRev = 0;
// Remembered adjustments per combination (kit + melodic template + rhythmic template): instrument pads, variations, Microcosm. Written by the engine.
const SETTINGS_FILE = path.join(ROOT, 'state', 'settings.json');
let settingsMem = {}; try { settingsMem = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) || {}; } catch { /* none yet */ }
const mixKey = (m) => Object.keys(m || {}).sort().map((k) => k + '=' + m[k]).join(',');
const tmixKey = (m, role) => mixKey(Object.fromEntries(Object.entries(m || {}).filter(([k]) => Kits.SLOT_ROLE[k] === role))); /* the template choices of one group */
const comboKey = (p) => [(p.kit || '') + (p.mix && Object.keys(p.mix).length ? '+' + mixKey(p.mix) : '') + (p.tmix && Object.keys(p.tmix).length ? '~' + mixKey(p.tmix) : ''), p.melodic || '', p.rhythmic || ''].join('|'); /* (voices mixed into a kit make their own combination) */
const currentSettings = () => settingsMem[comboKey(activePicks)] || null;
let kitPending = null; // { kit, picks, roles, since, soundKit }: the swapped groups are fading out; the new sounds go in once they are silent

// ---- State ---------------------------------------------------------------
const state = {
  active: new Set(),   // stems the audience wants on (desired)
  playing: new Set(),  // stems the engine reports as actually sounding
  params: {},          // continuous params (future sensor mapping), e.g. { brightness: 0.8 }
  xy: {},              // per-stem controller: { [id]: { x: complexity 0..1, y: filter cutoff 0..1, v: volume 0..1 } }
  finale: false,       // the end of the show has been signalled (the gong): 3 strikes, everything fades out; taps are ignored until a new show
};
// ---- Audience rules (per stem group; see lib/rules.js) --------------------
// Only taps from audience phones are limited. The engine page, sensors and HTTP inputs bypass the rules.
const lastChange = new Map();   // stem id -> ms of the last change by a participant (cooldown)
const startedAt = new Map();    // stem id -> ms it was switched on (for replace-oldest)
const decayTimers = new Map();  // stem id -> timer that fades a participant-started stem away
const pendingTaps = new Map();  // stem id -> Map(clientId -> ms): taps waiting for enough people (gate)
const plays = new Map();        // stem id -> times participants have started it in this performance (rules.maxPlays, e.g. the gong)
const touched = new Map();   // stem id -> { name, t, what }: who last changed it (phones and simulated people). Shown on the listening page.
const hist = new Map();      // stem id -> the last few changes, newest first
let lastTouchBroadcast = 0;
function touch(id, sender, what) { // returns true when the listening pages should get a fresh state (throttled: pad movement is high-rate)
  if (!sender || !sender.label) return false;
  const now = Date.now(), prev = touched.get(id), rec = { name: sender.label, t: now, what };
  touched.set(id, rec);
  const sameBurst = prev && prev.name === rec.name && prev.what === what && now - prev.t < 3000;
  if (!sameBurst) { const h = hist.get(id) || []; h.unshift(rec); hist.set(id, h.slice(0, 6)); }
  if (sameBurst && now - lastTouchBroadcast < 1000) return false;
  lastTouchBroadcast = now; return true;
}
/* One person per pad: the first phone to move a pad holds it; others are told who has it. It frees when the holder has been still for PAD_IDLE_MS or leaves. */
const PAD_IDLE_MS = Number(process.env.PAD_IDLE_MS) || 8000;
const padLocks = new Map(); // stem id -> { cid, name, color, t }
const padDenied = new Map(); // "cid:stem" -> ms of the last "taken" message (pad moves are high-rate)
const holderHere = (cid) => { for (const ws of wss.clients) if (ws.cid === cid && ws.readyState === 1) return true; return false; };
function padHolder(id) { const L = padLocks.get(id); return L && Date.now() - L.t < PAD_IDLE_MS && holderHere(L.cid) ? L : null; }
function padLockOk(id, sender) { // may this person move this pad? Takes or refreshes the lock. (The engine and the operator are never locked out.)
  if (!sender) return true;
  const L = padHolder(id);
  if (L && L.cid !== sender.cid) {
    const k = sender.cid + ':' + id, now = Date.now();
    if (now - (padDenied.get(k) || 0) > 1500) { padDenied.set(k, now); send(sender, { type: 'denied', stem: id, reason: `${L.name} has this one` }); }
    return false;
  }
  if (!L || L.cid !== sender.cid) { padLocks.set(id, { cid: sender.cid, name: sender.label, color: sender.color || null, t: Date.now() }); return true; }
  L.t = Date.now(); return true;
}
function resetShow() { padLocks.clear(); plays.clear(); pendingTaps.clear(); state.finale = false; } // a new performance: the gong's three strikes come back
function playsSnapshot() {
  const out = {};
  for (const st of active.stems) { const r = rulesOf(st.id); if (r && r.maxPlays) out[st.id] = { used: plays.get(st.id) || 0, max: r.maxPlays }; }
  return out;
}
const groupOf = (id) => { const st = active.stems.find((s) => s.id === id); return st && (active.groups || []).find((g) => g.id === st.group); };
const rulesOf = (id) => (groupOf(id) || { rules: null }).rules;
const groupActive = (g) => active.stems.filter((s) => s.group === g.id && state.active.has(s.id));
const bassStem = (st) => !!st && (st.slot === 'bass' || st.tslot === 'bass' || st.synth === 'bass' || /^bass\b/i.test(String(st.name || ''))); /* however the set was built: a slot, a template, the bass synth, or just named Bass */
const isBass = (id) => bassStem(active.stems.find((s) => s.id === id));
const capActive = (g) => groupActive(g).filter((s) => !bassStem(s)); /* the Bass is the low end under everything: it is shown with the rhythmic instruments and does not use up one of the group's "at most N at once" */
function clearTimers() { for (const t of decayTimers.values()) clearTimeout(t); decayTimers.clear(); lastChange.clear(); startedAt.clear(); pendingTaps.clear(); }
function pendingSnapshot() {
  const now = Date.now(), out = {};
  for (const [id, taps] of pendingTaps) {
    const r = rulesOf(id); if (!r || !r.gate) continue;
    for (const [c, t] of taps) if (now - t > r.gate.window * 1000) taps.delete(c);
    if (taps.size) out[id] = { have: taps.size, need: r.gate.participants };
    else pendingTaps.delete(id);
  }
  return out;
}
function switchOff(id, why) {
  if (!state.active.delete(id)) return;
  startedAt.delete(id); clearTimeout(decayTimers.get(id)); decayTimers.delete(id);
  log(`stem ${id} off (${why})`);
}
function startFinale(id, why) { // the gong: the end-of-show signal. The engine plays the three strikes and fades everything else out in stages.
  state.finale = true; state.active.clear(); pendingTaps.clear();
  for (const t of decayTimers.values()) clearTimeout(t); decayTimers.clear();
  log(`FINALE (${why}): gong x3, all stems fading out`);
}
function switchOn(id, byAudience) {
  if (rulesOf(id) && rulesOf(id).finale) { startFinale(id, byAudience ? 'audience' : 'engine'); return; }
  const g = groupOf(id), gr = g && g.rules; // a group's maxActive holds for every source (engine sidebar, HTTP, phones): the oldest steps aside
  if (gr && gr.maxActive && gr.onFull !== 'ignore' && !isBass(id)) for (const o of capActive(g).filter((s) => s.id !== id).sort((x, y) => (startedAt.get(x.id) || 0) - (startedAt.get(y.id) || 0)).slice(0, Math.max(0, capActive(g).filter((s) => s.id !== id).length - gr.maxActive + 1))) switchOff(o.id, 'replaced');
  state.active.add(id); startedAt.set(id, Date.now());
  const r = rulesOf(id);
  if (byAudience && r && r.decay) {
    clearTimeout(decayTimers.get(id));
    decayTimers.set(id, setTimeout(() => { decayTimers.delete(id); if (state.active.has(id)) { switchOff(id, 'faded away'); broadcastState(); } }, r.decay * 1000));
  }
}
function deny(sender, id, reason) { if (sender) { send(sender, { type: 'denied', stem: id, reason }); act('client', sender, 'denied', { stem: id, reason }); } }
/** A participant taps a stem. Returns true when the stem list changed. */
function audienceToggle(id, sender) {
  const r = rulesOf(id), g = groupOf(id), now = Date.now();
  if (state.finale) { deny(sender, id, 'The show is ending'); return false; }
  if (!r) { state.active.has(id) ? switchOff(id, 'tap') : switchOn(id, true); return true; } // pack without groups: no rules
  if (r.hidden || !r.toggle) { deny(sender, id, 'Not available to participants'); return false; }
  const stemName = (active.stems.find((s) => s.id === id) || {}).name || 'It';
  if (r.oneShot && state.active.has(id)) { deny(sender, id, `${stemName} is sounding`); return false; } // a strike can't be cut short by participants
  if (r.maxPlays && (plays.get(id) || 0) >= r.maxPlays) { deny(sender, id, `${stemName} has sounded ${r.maxPlays} times. That's all for this performance`); return false; }
  const cd = (lastChange.get(id) || 0) + r.cooldown * 1000 - now;
  if (cd > 0) { deny(sender, id, `Wait ${Math.ceil(cd / 1000)}s`); return false; }
  if (state.active.has(id)) {
    if (groupActive(g).length <= r.minActive) { deny(sender, id, `${g.name}: at least ${r.minActive} must stay on`); return false; }
    switchOff(id, 'tap'); lastChange.set(id, now); return true;
  }
  if (r.gate) { // needs enough different people
    const taps = pendingTaps.get(id) || new Map(); pendingTaps.set(id, taps);
    for (const [c, t] of taps) if (now - t > r.gate.window * 1000) taps.delete(c);
    taps.set(sender ? sender.cid : 'x', now);
    if (taps.size < r.gate.participants) { setTimeout(broadcastState, r.gate.window * 1000 + 50); return true; } // state carries the pending count
    pendingTaps.delete(id);
  }
  if (r.maxActive && !isBass(id) && capActive(g).length >= r.maxActive) {
    if (r.onFull === 'ignore') { deny(sender, id, `${g.name}: only ${r.maxActive} at once`); return false; }
    const oldest = capActive(g).sort((a, b) => (startedAt.get(a.id) || 0) - (startedAt.get(b.id) || 0))[0];
    if (oldest) switchOff(oldest.id, 'replaced');
  }
  switchOn(id, true); lastChange.set(id, now);
  if (r.maxPlays) { plays.set(id, (plays.get(id) || 0) + 1); log(`${stemName}: strike ${plays.get(id)} of ${r.maxPlays}`); }
  return true;
}

const XY_DEFAULT = { x: 0.6, y: 1, v: 0.8 }; // about the stem as it always sounded: complexity 60%, filter fully open, volume at the stem's configured gain
let engineSocket = null;

// ---- HTTP ----------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.m4a': 'audio/mp4',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

function sendFile(res, file) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size, 'Cache-Control': 'no-store, max-age=0', 'Pragma': 'no-cache', 'Expires': '0',
    });
    fs.createReadStream(file).pipe(res);
  });
}

function safeJoin(base, rel) {
  const p = path.normalize(path.join(base, rel));
  return p.startsWith(base + path.sep) ? p : null;
}

const server = http.createServer((req, res) => {
  try { handle(req, res); } // a bad request must never take the show down
  catch (e) { log('request error: ' + (e && e.message)); try { if (!res.headersSent) res.writeHead(500); res.end(); } catch { /* already gone */ } }
});
server.headersTimeout = 15000; server.requestTimeout = 60000; // slow or stalled requests are dropped
let engineLeftAt = 0, idleSince = 0; // when the engine page last went away; since when the room has been open with no engine
const GATE_IDLE_MS = (Number(process.env.GATE_IDLE_MIN) || 15) * 60000; // a room left open with no engine for this long closes by itself
let gateOpen = process.env.GATE ? process.env.GATE === 'open' : !PUBLIC_MODE; // the audience gate: in public mode it starts closed, and you open it from the engine menu when the show begins

function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  let p; try { p = decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end('Bad request'); }
  if (p.includes('\0')) { res.writeHead(400); return res.end('Bad request'); }
  const admin = adminReq(req, url);
  if (admin && ENGINE_KEY && (req.headers['x-engine-key'] || url.searchParams.get('key')) && cookieOf(req) !== COOKIE_VAL) {
    const secure = req.headers['x-forwarded-proto'] === 'https' || /"scheme":"https"/.test(String(req.headers['cf-visitor'] || '')) ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${COOKIE}=${COOKIE_VAL}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200${secure}`);
  }
  if (PUBLIC_MODE && !admin && !PUBLIC_FILES.has(p) && !(p === '/rehearsal' && isLoopback(req))) { // a stranger gets the audience page and nothing else: everything else answers like a page that does not exist
    if (p === '/engine' && isLoopback(req)) { res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Public show: open the engine as /engine?key=YOUR_ENGINE_KEY'); }
    res.writeHead(404); return res.end('Not found');
  }

  if (p === '/' || p === '/client') return sendFile(res, path.join(ROOT, 'public', 'client.html'));
  if (p === '/engine') return sendFile(res, path.join(ROOT, 'public', 'engine.html'));
  if (p === '/sf2') return sendFile(res, path.join(ROOT, 'public', 'sf2.html')); // the SoundFont browser (the files come from /api/sf2, operator only)
  if (p === '/listen') return sendFile(res, path.join(ROOT, 'public', 'listen.html'));
  if (p === '/rehearsal' || p === '/api/sim') { // operator only: clients get the same answer as for any page that does not exist
    if (p === '/rehearsal' && isLoopback(req)) return sendFile(res, path.join(ROOT, 'admin', 'rehearsal.html')); // on this machine the page itself always opens, and asks for the key when it needs one; the data (WebSocket, /api/sim) stays behind the key
    if (!admin || !sameOrigin(req)) { res.writeHead(404); return res.end('Not found'); }
    if (p === '/rehearsal') return sendFile(res, path.join(ROOT, 'admin', 'rehearsal.html'));
    if (req.method === 'GET') return json(res, sim.status());
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e4) req.destroy(); });
    req.on('end', () => {
      let m; try { m = JSON.parse(body); } catch { res.writeHead(400); return res.end('bad json'); }
      let out = { ok: true };
      switch (m.action) {
        case 'start': sim.start(); break;
        case 'stop': sim.stop(); break;
        case 'bot': sim.setBot(Number(m.i), m); break;
        case 'set': sim.set(m); break;
        case 'gong': out = sim.gongVote(); break;
        default: res.writeHead(400); return res.end('unknown action');
      }
      json(res, { ...out, status: sim.status() });
    });
    return;
  }
  if (p === '/api/fingerprints' || p.startsWith('/api/fingerprints/')) { // saved performance states: operator only (never the audience), changes also need the same origin
    if (!admin || (req.method !== 'GET' && !sameOrigin(req))) { res.writeHead(PUBLIC_MODE ? 404 : 401); return res.end(PUBLIC_MODE ? 'Not found' : 'engine key required'); }
    const parts = p.split('/').slice(3); // [] | [id] | [id, 'audio', file] | [id, 'reprove']
    const fail = (r) => { res.writeHead(r.status || 400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: r.error })); };
    const readBody = (limit, cb) => {
      const chunks = []; let n = 0, dead = false;
      req.on('data', (c) => { n += c.length; if (n > limit) { dead = true; chunks.length = 0; res.writeHead(413); res.end('too large'); req.destroy(); } else chunks.push(c); });
      req.on('end', () => { if (!dead) cb(Buffer.concat(chunks)); });
    };
    if (!parts.length) {
      if (req.method === 'GET') return json(res, { fingerprints: Fingerprints.list() });
      if (req.method === 'POST') return readBody(Fingerprints.MAX_MANIFEST, (b) => {
        let m; try { m = JSON.parse(b.toString('utf8')); } catch { return fail({ error: 'bad json' }); }
        const r = Fingerprints.save(m); if (r.error) return fail(r);
        log(`fingerprint saved: "${r.manifest.name}" (${r.manifest.id})`); json(res, r.manifest);
      });
    } else if (parts.length === 1 && req.method === 'DELETE') {
      const r = Fingerprints.remove(parts[0]); if (r.error) return fail(r);
      log(`fingerprint removed: "${parts[0]}"`); return json(res, { ok: true });
    } else if (parts.length === 1 && req.method === 'GET') {
      const m = Fingerprints.read(parts[0]); if (!m) return fail({ error: 'not found', status: 404 });
      return json(res, { ...m, audioState: Fingerprints.audioState(m) });
    } else if (parts.length === 2 && parts[1] === 'reprove' && req.method === 'POST') {
      return readBody(Fingerprints.MAX_MANIFEST, (b) => {
        let m; try { m = JSON.parse(b.toString('utf8')); } catch { return fail({ error: 'bad json' }); }
        const r = Fingerprints.replaceAudio(parts[0], m.audio); if (r.error) return fail(r);
        log(`fingerprint "${parts[0]}": rebuilt audio accepted as the proven copy`); json(res, r.manifest);
      });
    } else if (parts.length === 3 && parts[1] === 'audio') {
      if (req.method === 'GET') {
        const f = Fingerprints.audioFile(parts[0], parts[2]); if (!f) { res.writeHead(404); return res.end('Not found'); }
        res.writeHead(200, { 'Content-Type': 'audio/flac', 'Cache-Control': 'no-store' }); return fs.createReadStream(f).pipe(res);
      }
      if (req.method === 'PUT') return readBody(Fingerprints.MAX_FILE, (b) => {
        const r = Fingerprints.putAudio(parts[0], parts[2], b, url.searchParams.get('replace') === '1'); if (r.error) return fail(r);
        json(res, { ok: true });
      });
    }
    res.writeHead(405); return res.end('Method not allowed');
  }
  if (p === '/api/licks' || p.startsWith('/api/licks/')) { /* the Lick manager (public/licks.html): the lick library, favorites, and export to licks/repository.json. Operator only. */
    if (!admin || (req.method !== 'GET' && !sameOrigin(req))) { res.writeHead(PUBLIC_MODE ? 404 : (admin ? 403 : 401)); return res.end(PUBLIC_MODE ? 'Not found' : (admin ? 'Forbidden' : 'engine key required')); }
    const sub = p.split('/')[3] || '';
    try {
      if (req.method === 'GET' && !sub) return json(res, Licks.library(ROOT));
      if (req.method === 'GET' && sub === 'favorites') return json(res, { ids: Licks.favorites(ROOT) });
      if (req.method === 'PUT' && sub === 'favorites') {
        let body = ''; req.on('data', (c) => { body += c; if (body.length > 2e5) req.destroy(); });
        req.on('end', () => {
          let ids; try { ids = JSON.parse(body).ids; } catch { ids = null; }
          if (!Array.isArray(ids) || ids.length > 5000 || !ids.every((x) => typeof x === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(x))) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'ids must be a list of lick ids' })); }
          try { Licks.saveFavorites(ROOT, [...new Set(ids)]); } catch (e) { res.writeHead(500); return res.end(String(e.message)); }
          json(res, { ok: true, count: ids.length });
        });
        return;
      }
      if (req.method === 'POST' && sub === 'export') { const r = Licks.exportLicks(ROOT); log(`licks.json: ${r.count} favorites exported`); return json(res, { ok: true, ...r }); }
      if (req.method === 'POST' && sub === 'reload') { Licks.reload(); return json(res, { ok: true }); }
    } catch (e) { res.writeHead(500); return res.end(String(e.message)); }
    res.writeHead(405); return res.end('Method not allowed');
  }
  if (p === '/api/sf2' || p.startsWith('/api/sf2/')) { // the SoundFont browser (public/sf2.html): lists and serves the .sf2 files in SF2_DIR, read only. Operator only.
    const dir = process.env.SF2_DIR || path.join(require('os').homedir(), 'Documents', 'Music', 'sound font', 'hiphop', 'Individual Presets');
    if (!admin || req.method !== 'GET') { res.writeHead(PUBLIC_MODE ? 404 : (admin ? 405 : 401)); return res.end(PUBLIC_MODE ? 'Not found' : (admin ? 'Method not allowed' : 'engine key required')); }
    let names = []; try { names = fs.readdirSync(dir).filter((f) => /\.sf2$/i.test(f) && !f.startsWith('.')).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })); } catch { /* folder missing */ }
    if (p === '/api/sf2') return json(res, { dir, files: names.map((n) => { let size = 0; try { size = fs.statSync(path.join(dir, n)).size; } catch { /* gone */ } return { name: n, size }; }) });
    let want = ''; try { want = decodeURIComponent(p.slice('/api/sf2/'.length)); } catch { /* bad escape */ }
    if (!names.includes(want)) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' }); return fs.createReadStream(path.join(dir, want)).pipe(res);
  }
  if (p === '/listening-sheet' || p.startsWith('/listening-sheet/')) { // the sample listening sheet (expansion-catalog/listening-sheet in the Resonance folder): the page is operator only, its demo mp3s are plain static files
    const dir = process.env.LISTENING_SHEET_DIR || path.join(ROOT, '..', 'Claude outputs', 'expansion-catalog', 'listening-sheet');
    if (PUBLIC_MODE || req.method !== 'GET') { res.writeHead(PUBLIC_MODE ? 404 : 405); return res.end(PUBLIC_MODE ? 'Not found' : 'Method not allowed'); }
    if (p === '/listening-sheet') {
      if (!admin) { res.writeHead(401); return res.end('engine key required'); }
      let html; try { html = fs.readFileSync(path.join(dir, 'listening-sheet.html'), 'utf8'); } catch { res.writeHead(404); return res.end('listening-sheet.html not found in ' + dir); }
      html = html.split('"file": "audio/').join('"file": "/listening-sheet/audio/'); // so the audio loads whatever address the page was opened from
      res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' }); return res.end(html);
    }
    let want = ''; try { want = decodeURIComponent(p.slice('/listening-sheet/audio/'.length)); } catch { /* bad escape */ }
    if (!p.startsWith('/listening-sheet/audio/') || !/^[\w .-]+\.mp3$/i.test(want)) { res.writeHead(404); return res.end('Not found'); }
    return sendFile(res, path.join(dir, 'audio', want));
  }
  if (p === '/groove') return sendFile(res, path.join(ROOT, 'public', 'groove.html')); // the groove maker (cuts a MIDI drum file into 4-bar grooves paired with a kit)
  if (p === '/api/grooves' || /^\/api\/grooves\/[a-z0-9-]{1,48}$/.test(p)) { // grooves/<name>.json: a few good MIDI drum performances cut into 4-bar grooves, each saved with the kit (and pad per voice) it was made for. Operator only.
    const GROOVES_DIR = process.env.GROOVES_DIR || path.join(ROOT, 'grooves'), writes = req.method === 'PUT' || req.method === 'DELETE';
    if (!admin || (req.method !== 'GET' && !writes) || (writes && !sameOrigin(req))) { res.writeHead(PUBLIC_MODE ? 404 : (admin ? 405 : 401)); return res.end(PUBLIC_MODE ? 'Not found' : (admin ? 'Method not allowed' : 'engine key required')); }
    const name = p.startsWith('/api/grooves/') ? p.slice(13) : '', file = name && path.join(GROOVES_DIR, name + '.json');
    if (!name) { // the list
      if (req.method !== 'GET') { res.writeHead(405); return res.end('Method not allowed'); }
      const out = []; let fs_ = []; try { fs_ = fs.readdirSync(GROOVES_DIR).filter((f) => /^[a-z0-9-]{1,48}\.json$/.test(f)).sort(); } catch { /* none yet */ }
      for (const f of fs_) { try { const g = JSON.parse(fs.readFileSync(path.join(GROOVES_DIR, f), 'utf8')); out.push({ name: f.slice(0, -5), kit: g.kit && g.kit.id, kitName: g.kit && g.kit.name, source: g.source && g.source.name, style: g.source && g.source.style, bpm: g.bpm, bars: g.bars, count: (g.grooves || []).length }); } catch { /* skip a broken file */ } }
      return json(res, { grooves: out });
    }
    if (req.method === 'GET') { let t; try { t = fs.readFileSync(file, 'utf8'); } catch { res.writeHead(404); return res.end('Not found'); } res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); return res.end(t); }
    if (req.method === 'DELETE') { try { fs.renameSync(file, path.join(GROOVES_DIR, '.deleted-' + name + '-' + Date.now() + '.json')); } catch { res.writeHead(404); return res.end('Not found'); } log('groove set removed: ' + name); return json(res, { ok: true }); }
    let body = ''; req.on('data', (c) => { body += c; if (body.length > 1.5e6) req.destroy(); });
    req.on('end', () => {
      let g; try { g = JSON.parse(body); } catch { res.writeHead(400); return res.end('bad JSON'); }
      const num = (x, lo, hi, d) => { x = Number(x); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; }, str = (x, n) => String(x == null ? '' : x).slice(0, n);
      const VOICES = ['kick', 'snare', 'snareRim', 'stick', 'clap', 'hatClosed', 'hatPedal', 'hatOpen', 'tomHi', 'tomMid', 'tomLow', 'crash', 'ride', 'rideBell'];
      if (!g || !g.kit || !/^[a-z0-9-]{1,48}$/.test(String(g.kit.id || '')) || !Array.isArray(g.grooves) || !g.grooves.length || g.grooves.length > 200) { res.writeHead(400); return res.end('needs a kit and at least one groove'); }
      const pads = {}; for (const [v, f] of Object.entries(g.kit.pads || {})) if (VOICES.includes(v) && (f === null || (typeof f === 'string' && f.length < 120))) pads[v] = f;
      const out = {
        name, source: { id: str(g.source && g.source.id, 120), name: str(g.source && g.source.name, 120), style: str(g.source && g.source.style, 60), drummer: str(g.source && g.source.drummer, 40) },
        bpm: num(g.bpm, 30, 300, 120), sig: [num(g.sig && g.sig[0], 1, 32, 4), num(g.sig && g.sig[1], 1, 32, 4)], bars: num(g.bars, 1, 16, 4), std: g.std === 'gm' ? 'gm' : 'td11', cymbals: g.cymbals !== false,
        kit: { id: g.kit.id, name: str(g.kit.name, 80), mode: ['name', 'key', 'hand'].includes(g.kit.mode) ? g.kit.mode : 'name', pads },
        grooves: g.grooves.map((x, i) => ({ label: str(x && x.label, 60) || 'Groove ' + (i + 1), ev: (Array.isArray(x && x.ev) ? x.ev : []).slice(0, 4000).filter((e) => Array.isArray(e) && VOICES.includes(e[1])).map((e) => [Math.round(num(e[0], 0, 64, 0) * 1000) / 1000, e[1], Math.round(num(e[2], 1, 127, 90))]) })).filter((x) => x.ev.length),
        notes: Object.fromEntries(Object.entries(g.notes && typeof g.notes === 'object' ? g.notes : {}).filter(([n, v]) => /^\d{1,3}$/.test(n) && (v === '' || VOICES.includes(v))).slice(0, 40)), /* notes this file uses for a different drum than the standard */
        saved: new Date().toISOString(),
      };
      if (!out.grooves.length) { res.writeHead(400); return res.end('no notes in the grooves'); }
      try { fs.mkdirSync(GROOVES_DIR, { recursive: true }); fs.writeFileSync(file, JSON.stringify(out) + '\n'); } catch (e) { res.writeHead(500); return res.end(String(e.message)); }
      log(`groove set saved: ${name} (${out.grooves.length} grooves, kit ${out.kit.id})`); json(res, { ok: true, name, count: out.grooves.length });
    });
    return;
  }
  if (p === '/midi') return sendFile(res, path.join(ROOT, 'public', 'midi.html')); // the drum MIDI browser (the files come from /api/midi, operator only)
  if (p === '/api/midi' || p.startsWith('/api/midi/')) { // the Groove MIDI Dataset in midi-library/ (info.csv + .mid files), read only. Operator only.
    if (!admin || req.method !== 'GET') { res.writeHead(PUBLIC_MODE ? 404 : (admin ? 405 : 401)); return res.end(PUBLIC_MODE ? 'Not found' : (admin ? 'Method not allowed' : 'engine key required')); }
    const lib = midiLibrary(); if (!lib) { res.writeHead(404); return res.end('Not found'); }
    if (p === '/api/midi') return json(res, { items: lib.items });
    let want = ''; try { want = decodeURIComponent(p.slice('/api/midi/'.length)); } catch { /* bad escape */ }
    const it = lib.byId.get(want); if (!it) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': 'audio/midi', 'cache-control': 'no-store' }); return fs.createReadStream(path.join(lib.dir, it.file)).pipe(res);
  }
  if (p === '/api/setlists' || p.startsWith('/api/setlists/')) { // set lists: a text file (setlists/<name>.txt) of fingerprint ids, one per line, in playing order. Operator only.
    if (!admin || (req.method !== 'GET' && req.method !== 'PUT' && req.method !== 'DELETE') || (req.method !== 'GET' && !sameOrigin(req))) { res.writeHead(PUBLIC_MODE ? 404 : (admin ? 405 : 401)); return res.end(PUBLIC_MODE ? 'Not found' : (admin ? 'Method not allowed' : 'engine key required')); }
    const dir = path.join(ROOT, 'setlists'), name = p.split('/')[3];
    if (req.method === 'DELETE') { /* delete a set list: the file is renamed to <name>.txt.deleted so it can be recovered by hand */
      if (!name || !/^[a-z0-9-]{1,48}$/.test(name)) { res.writeHead(400); return res.end('bad name'); }
      try { fs.renameSync(path.join(dir, name + '.txt'), path.join(dir, name + '.txt.deleted')); } catch (e) { res.writeHead(e.code === 'ENOENT' ? 404 : 500); return res.end(e.code === 'ENOENT' ? 'Not found' : String(e.message)); }
      log(`set list deleted: ${name}`); return json(res, { ok: true, name });
    }
    if (req.method === 'PUT') { /* save a set list: {ids: [fingerprint ids in playing order]} */
      if (!name || !/^[a-z0-9-]{1,48}$/.test(name)) { res.writeHead(400); return res.end('bad name'); }
      let body = ''; req.on('data', (c) => { body += c; if (body.length > 2e4) req.destroy(); });
      req.on('end', () => {
        let ids; try { ids = JSON.parse(body).ids; } catch { ids = null; }
        if (!Array.isArray(ids) || ids.length > 200 || !ids.every((x) => typeof x === 'string' && /^[a-z0-9-]{1,64}$/.test(x))) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'ids must be a list of fingerprint ids' })); }
        try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name + '.txt'), `# set list: fingerprint ids in playing order\n${ids.join('\n')}\n`); } catch (e) { res.writeHead(500); return res.end(String(e.message)); }
        log(`set list saved: ${name} (${ids.length} songs)`); json(res, { ok: true, name, count: ids.length });
      });
      return;
    }
    if (!name) { let names = []; try { names = fs.readdirSync(dir).filter((f) => /^[a-z0-9-]{1,48}\.txt$/.test(f)).map((f) => f.slice(0, -4)).sort(); } catch {} return json(res, { setlists: names }); }
    if (!/^[a-z0-9-]{1,48}$/.test(name)) { res.writeHead(400); return res.end('bad name'); }
    let text; try { text = fs.readFileSync(path.join(dir, name + '.txt'), 'utf8'); } catch { res.writeHead(404); return res.end('Not found'); }
    const items = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((id) => { const m = /^[a-z0-9-]{1,64}$/.test(id) ? Fingerprints.read(id) : null; return { id, name: m ? m.name : id, mood: m ? (m.mood || '') : '', ok: !!m }; });
    return json(res, { name, items });
  }
  { /* the printed table cards and the poster (PDFs kept beside the server) */
    const tq = p.match(/^\/table-qr\/Resonance-table-([1-5])\.pdf$/), pf = p === '/poster.pdf' ? 'resonance-poster.pdf' : tq ? path.join('table-qr', `Resonance-table-${tq[1]}.pdf`) : null;
    if (pf) { const fp = path.join(__dirname, pf); if (!fs.existsSync(fp)) { res.writeHead(404); return res.end('not found'); } res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'inline' }); return fs.createReadStream(fp).pipe(res); }
  }
  if (p === '/api/config') return json(res, publicConfig());
  if (p === '/api/kits') return json(res, kitInfo());
  if (p === '/api/packs') { rescan(); return json(res, { active: active.id, packs: packList.map(summary) }); }
  if (p === '/api/state') return json(res, snapshot());
  if (p === '/api/status') return json(res, { started: STARTED, uptime: Math.round((Date.now() - STARTED) / 1000), build: buildId(), supervised: SUPERVISED, node: process.version, pack: active.id, packs: packList.length, clients: snapshot().clients, engine: snapshot().engine });
  if (p === '/api/restart' && req.method === 'POST') {
    if (!admin || !sameOrigin(req)) { res.writeHead(401); return res.end('engine key required'); }
    if (!SUPERVISED) { res.writeHead(409); return res.end('Not started with npm start, so I cannot restart myself. Stop it and run `npm start`.'); }
    json(res, { ok: true });
    log('restart requested from the web UI');
    broadcast({ type: 'restarting' });
    setTimeout(() => process.exit(75), 250);
    return;
  }
  if (p === '/api/input' && req.method === 'POST') {
    if (!admin || !sameOrigin(req)) { res.writeHead(401); return res.end('engine key required'); }
    // HTTP entry point for non-browser inputs (scripts, sensor bridges):
    // curl -X POST localhost:8080/api/input -d '{"type":"toggle","stem":3}'
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e4) req.destroy(); });
    req.on('end', () => {
      try { handleInput(JSON.parse(body), 'http'); json(res, snapshot()); }
      catch { res.writeHead(400); res.end('bad json'); }
    });
    return;
  }
  if (p.startsWith('/drumkits/')) {
    const f = safeJoin(DRUMKITS_DIR, p.slice('/drumkits/'.length));
    return f ? sendFile(res, f) : (res.writeHead(403), res.end());
  }
  if (p === '/api/drumkits' || /^\/api\/drumkits\/[a-z0-9-]{1,48}\/map$/.test(p)) { // the drum kits in drumkits/ (name, pads and the saved voice map), for the Sound menus of the drum slots and the MIDI browser. Operator only.
    const putMap = req.method === 'PUT' && p !== '/api/drumkits';
    if (!admin || (req.method !== 'GET' && !putMap) || (putMap && !sameOrigin(req))) { res.writeHead(PUBLIC_MODE ? 404 : (admin ? 405 : 401)); return res.end(PUBLIC_MODE ? 'Not found' : (admin ? 'Method not allowed' : 'engine key required')); }
    const readKit = (id) => { try { return JSON.parse(fs.readFileSync(path.join(DRUMKITS_DIR, id, 'kit.json'), 'utf8')); } catch { return null; } };
    const VOICES = ['kick', 'snare', 'snareRim', 'stick', 'clap', 'hatClosed', 'hatPedal', 'hatOpen', 'tomHi', 'tomMid', 'tomLow', 'crash', 'ride', 'rideBell']; /* the drum voices every MIDI standard is translated into */
    if (putMap) { /* save which pad plays which voice: { map: { kick: "063-kicked.wav", ... } } -> drumkits/<id>/map.json */
      const id = p.split('/')[3], k = readKit(id); if (!k) { res.writeHead(404); return res.end('Not found'); }
      let body = ''; req.on('data', (c) => { body += c; if (body.length > 2e4) req.destroy(); });
      req.on('end', () => {
        let m; try { m = JSON.parse(body).map; } catch { m = null; }
        const files = new Set((k.pads || []).map((x) => x.file)), out = {};
        if (!m || typeof m !== 'object') { res.writeHead(400); return res.end('map must be an object'); }
        for (const [v, f] of Object.entries(m)) if (VOICES.includes(v) && typeof f === 'string' && files.has(f)) out[v] = f;
        try { const md = JSON.parse(body).mode; if (['name', 'key', 'hand'].includes(md)) out._mode = md; } catch { /* no mode */ }
        try { fs.writeFileSync(path.join(DRUMKITS_DIR, id, 'map.json'), JSON.stringify(out, null, 2) + '\n'); } catch (e) { res.writeHead(500); return res.end(String(e.message)); }
        log(`drum kit map saved: ${id} (${Object.keys(out).length} voices)`); json(res, { ok: true, id, map: out });
      });
      return;
    }
    const kits = []; let ids = []; try { ids = fs.readdirSync(DRUMKITS_DIR).filter((d) => /^[a-z0-9-]{1,48}$/.test(d)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })); } catch { /* none yet */ }
    for (const id of ids) { const k = readKit(id); if (!k) continue; let map = {}; try { map = JSON.parse(fs.readFileSync(path.join(DRUMKITS_DIR, id, 'map.json'), 'utf8')); } catch { /* no map saved yet */ } kits.push({ id, name: String(k.name || id), pads: (k.pads || []).map((x) => ({ note: x.note, key: x.key, name: x.name, file: x.file })), map }); }
    return json(res, { kits });
  }
  if (p.startsWith('/soundkits/')) {
    const f = safeJoin(SOUNDKITS_DIR, p.slice('/soundkits/'.length));
    return f ? sendFile(res, f) : (res.writeHead(403), res.end());
  }
  if (p.startsWith('/packs/')) {
    const f = safeJoin(PACKS_DIR, p.slice('/packs/'.length));
    return f ? sendFile(res, f) : (res.writeHead(403), res.end());
  }
  const f = safeJoin(path.join(ROOT, 'public'), p.slice(1));
  return f ? sendFile(res, f) : (res.writeHead(403), res.end());
}

function json(res, obj) {
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store, max-age=0', 'Pragma': 'no-cache', 'Expires': '0' });
  res.end(JSON.stringify(obj));
}

// ---- WebSocket hub -------------------------------------------------------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1024 * 1024 } /* the engine sends each stem's notes (about 10 KB) for the phones' piano roll; phones' own messages are capped below */);

/** The names of the live Melodic and Rhythmic templates (a role nobody picked plays the live pack's own stems), shown next to the template picker. */
function templateNames() {
  const nm = (role) => { const id = activePicks && activePicks[role]; const p = id ? packList.find((q) => q.id === id) : null; return p ? p.name : "Pack's own"; };
  return { melodic: nm('melodic'), rhythmic: nm('rhythmic'), custom: !!(activePicks && (activePicks.melodic || activePicks.rhythmic)) };
}

function publicConfig() {
  return {
    pack: { id: active.id, name: active.name, description: active.description, rev: kitRev, settings: currentSettings(), tpl: templateNames(), kit: activeKit ? { id: activeKit.id, name: activeKit.name, micro: activeKit.micro || null } : null },
    tempo: active.tempo, beatsPerBar: active.beatsPerBar, quantize: config.quantize,
    fade: config.fade, fadeIn: config.fadeIn, fadeOut: config.fadeOut, key: active.key, mode: active.mode, seed: active.seed,
    stems: active.stems, groups: (active.groups || []).map(publicGroup), lanUrls: PUBLIC_MODE ? [] : lanUrls(), publicUrl: PUBLIC_URL, build: buildId(),
  };
}

const notesCache = new Map(); // stem id -> the latest { type: 'notes', ... } from the engine

function snapshot() {
  let clients = 0, simClients = 0;
  for (const ws of wss.clients) if (ws.role === 'client' && ws.readyState === 1) { clients++; if (ws.simName) simClients++; }
  return {
    type: 'state',
    active: [...new Set([...state.active, ...(state.finale ? active.stems.filter((s) => s.finale).map((s) => s.id) : [])])].sort((a, b) => a - b), /* during the finale the gong counts as on */
    finale: state.finale,
    playing: [...state.playing].sort((a, b) => a - b),
    params: state.params,
    xy: Object.fromEntries(active.stems.map((s) => [s.id, state.xy[s.id] || XY_DEFAULT])),
    pending: pendingSnapshot(),
    plays: playsSnapshot(),
    engine: !!(engineSocket && engineSocket.readyState === 1),
    kitPending: kitPending ? { name: kitPending.kit.name, roles: kitPending.roles } : null,
    clients, simClients, gate: gateOpen,
    by: Object.fromEntries(touched), // stem id -> { name, t, what }
    locks: Object.fromEntries([...padLocks].filter(([id]) => padHolder(id)).map(([id, L]) => [id, { name: L.name, color: L.color }])), // stem id -> who holds the pad
    hist: Object.fromEntries([...hist].map(([id, h]) => [id, h])),
    people: [...wss.clients].filter((ws) => ws.role === 'client' && ws.readyState === 1 && ws.label).map((ws) => ({ name: ws.label, sim: !!ws.simName, color: ws.color || null, table: ws.ident ? ws.ident.table : null })),
  };
}

const toMonitors = (obj) => { const s = JSON.stringify(obj); for (const ws of wss.clients) if (ws.role === 'monitor') send(ws, s); };
const lastXYAct = new Map(); // "cid:stem" -> ms, so pad movement reaches the monitor a few times a second, not 60
/* What happened, for the rehearsal monitor: who (a phone, a simulated person, the engine page, HTTP) did what. */
function act(source, sender, kind, extra) {
  toMonitors({ type: 'act', t: Date.now(), kind, who: source === 'client' && sender ? sender.cid : source, name: sender && sender.simName || null, source, ...extra });
}
function send(ws, msg) { if (ws.readyState === 1) ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)); }
function broadcast(msg) { const s = JSON.stringify(msg); for (const ws of wss.clients) send(ws, s); }
function broadcastState() { broadcast(snapshot()); }
/* Room tempo and mood (guesses): how fast a person's finger changes direction on the pad (cycles per minute, like a tempo) and how fast it moves.
   Compared with the song: moving in time with the beat (or half or double) is "Locked in"; fast and wild is "Excited"; slow is "Calm"; else "Exploring"; no touch for 30 s is "Listening". */
let songBpm = 0, songBpmAt = 0; // the engine's tempo, from its beat clock (the pack's tempo when no beat clock has run for 10 s)
function trackMove(ws, m, now) {
  const mv = ws.mv || (ws.mv = { p: {}, s: {}, rev: [], dist: [], t: 0 });
  if (now - mv.t > 1000) { mv.p = {}; mv.s = {}; } // a new touch: no jump from the old spot
  mv.t = now; let d = 0;
  for (const k of ['x', 'y']) {
    const v = Number(m[k]); if (!Number.isFinite(v)) continue;
    if (mv.p[k] === undefined) { mv.p[k] = v; continue; }
    const dl = v - mv.p[k]; if (Math.abs(dl) < 0.012) continue;
    const sg = Math.sign(dl); if (mv.s[k] && sg !== mv.s[k]) mv.rev.push(now);
    mv.s[k] = sg; d += Math.abs(dl); mv.p[k] = v;
  }
  if (d) mv.dist.push([now, d]);
  if (mv.rev.length > 300) mv.rev.splice(0, mv.rev.length - 300);
  if (mv.dist.length > 600) mv.dist.splice(0, mv.dist.length - 600);
}
function moodOf(wig, spd, last, now) {
  const songBpm_ = (now - songBpmAt < 10000 && songBpm) ? songBpm : ((active && active.tempo) || 0); /* Playful: moving with the song; Intense: fast or wild; Searching: moving without a clear beat; Calm: slow; Idle: no touch for a minute */
  if (!last || now - last > 60000) return 'Idle';
  if (wig && songBpm_ && spd > 0.05) { const r = wig / songBpm_; if ([0.5, 1, 2].some((k) => Math.abs(r / k - 1) < 0.15)) return 'Playful'; }
  if (spd > 1.2) return 'Intense';
  return spd < 0.25 ? 'Calm' : 'Searching';
}
function peopleList() { /* the room for the People view: who, where, what they hold, how busy */
  const now = Date.now(), out = [];
  for (const ws of wss.clients) {
    if (ws.role !== 'client' || ws.readyState !== 1 || !ws.label) continue;
    ws.joined = ws.joined || now; ws.acts = (ws.acts || []).filter((t) => now - t < 180000);
    const holds = [...padLocks].filter(([id, L]) => L.cid === ws.cid && padHolder(id)).map(([id]) => Number(id));
    let wig = null, spd = 0; const mv = ws.mv;
    if (mv) { const r = mv.rev.filter((t) => now - t < 15000); if (r.length >= 4) wig = r.length * 2; spd = mv.dist.filter(([t]) => now - t < 5000).reduce((a, [, d]) => a + d, 0) / 5; }
    out.push({ wig, spd: Math.round(spd * 100) / 100, mood: moodOf(wig, spd, ws.lastAct || 0, now), cid: ws.cid, name: ws.label, sim: !!ws.simName, color: ws.color || null, table: ws.ident ? ws.ident.table : null, joined: ws.joined, last: ws.lastAct || 0, stem: ws.lastStem, busy: ws.acts.filter((t) => now - t < 60000).length, holds });
  }
  return out;
}
function sendPeople(ws) { send(ws, { type: 'people', t: Date.now(), list: peopleList() }); }
setInterval(() => { for (const ws of wss.clients) if (ws.role === 'engine' && ws.watchPeople) sendPeople(ws); }, 2000).unref();
/* People history: every 10 s while anyone is in the room one sample is kept (people, active, holding a pad, actions per minute, pads held per instrument).
   One evening is one file in history/; a gap of 30 minutes with nobody in the room starts a new one. */
const HIST_DIR = path.join(__dirname, 'history');
const showHist = { start: 0, last: 0, samples: [], file: null, dirty: false, seen: new Set() };
function histFlush() { if (!showHist.dirty || !showHist.file) return; try { fs.mkdirSync(HIST_DIR, { recursive: true }); const f = path.join(HIST_DIR, showHist.file); fs.writeFileSync(f + '.tmp', JSON.stringify({ start: showHist.start, samples: showHist.samples })); fs.renameSync(f + '.tmp', f); showHist.dirty = false; } catch (e) { log('history not saved: ' + e.message); } }
function histSample() {
  const now = Date.now(), list = peopleList();
  if (!list.length) return;
  if (!showHist.start || now - showHist.last > 1800000) { histFlush(); showHist.start = now; showHist.samples = []; showHist.seen = new Set(); showHist.file = 'show-' + new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.json'; }
  const inst = {}; for (const p of list) for (const id of p.holds) inst[id] = (inst[id] || 0) + 1;
  for (const p of list) showHist.seen.add(p.cid);
  showHist.samples.push({ j: showHist.seen.size, mo: list.reduce((m, p) => { m[p.mood] = (m[p.mood] || 0) + 1; return m; }, {}), t: now, n: list.length, a: list.filter((p) => now - p.last < 30000).length, h: list.filter((p) => p.holds.length).length, b: list.reduce((x, p) => x + p.busy, 0), inst });
  if (showHist.samples.length > 3000) showHist.samples.shift();
  showHist.last = now; showHist.dirty = true;
}
function histSummary(o) {
  const s = o && o.samples; if (!s || !s.length) return null;
  const mix = {}; let tot = 0; for (const x of s) for (const [k, v] of Object.entries(x.mo || {})) { const m = ({ 'Locked in': 'Playful', Excited: 'Intense', Exploring: 'Searching', Listening: 'Idle' })[k] || k; mix[m] = (mix[m] || 0) + v; tot += v; }
  for (const k of Object.keys(mix)) mix[k] = Math.round(100 * mix[k] / tot);
  const top = Object.entries(mix).filter(([k]) => k !== 'Idle').sort((a, b) => b[1] - a[1])[0], last = s[s.length - 1], j = Math.max(...s.map((x) => x.j || 0), 1);
  return { start: o.start, minutes: Math.max(1, Math.round((last.t - o.start) / 60000)), peak: Math.max(...s.map((x) => x.n)), avgBusy: Math.round(s.reduce((a, x) => a + x.b, 0) / s.length), peakBusy: Math.max(...s.map((x) => x.b)), busyPP: Math.round(s.reduce((a, x) => a + (x.n ? x.b / x.n : 0), 0) / s.length), stayed: x_stay(s, j), mix, mood: top ? top[0] : null };
}
function x_stay(s, j) { const n = s[s.length - 1].n; return j > 1 || (s[0].j || 0) > 0 ? Math.min(100, Math.round(100 * n / Math.max(j, 1))) : 100; }
function histPast() { try { return fs.readdirSync(HIST_DIR).filter((f) => /^show-.*\.json$/.test(f) && f !== showHist.file).sort().slice(-10).reverse().map((f) => { try { return histSummary(JSON.parse(fs.readFileSync(path.join(HIST_DIR, f), 'utf8'))); } catch { return null; } }).filter(Boolean); } catch { return []; } }
setInterval(histSample, 10000).unref(); setInterval(histFlush, 60000).unref(); process.on('exit', histFlush); for (const sg of ['SIGINT', 'SIGTERM']) process.on(sg, () => process.exit(0)); // a stop or restart keeps the evening so far
let lastLocksSig = ''; /* pad locks start with high-rate xy (no state push) and end by timeout: tell the engine page when who-holds-what changes */
setInterval(() => { const sig = JSON.stringify([...padLocks].filter(([id]) => padHolder(id)).map(([id, L]) => [id, L.name])); if (sig !== lastLocksSig) { lastLocksSig = sig; broadcastState(); } }, 500).unref();

// Make `next` the live pack for everyone: clients rebuild their grids, the engine fades out and loads it.
function setActive(next, source) {
  active = activeBase = next; activeKit = null; activePicks = {}; kitPending = null; kitRev++;
  state.active.clear(); state.playing.clear(); state.xy = {}; notesCache.clear(); clearTimers(); resetShow();
  log(`${source} pack -> ${next.id} (${next.stems.length} stems, ${next.tempo} BPM)`);
  broadcast({ type: 'config', ...publicConfig() });
  broadcastState();
}

// ---- Kit swap ----
const kitGroupIds = (roles) => (activeBase.stems || []).concat(active.stems).filter((s) => roles.includes(s.group)).map((s) => s.id);
const kitBlocked = (id) => !!(kitPending && active.stems.some((s) => s.id === id && kitPending.roles.includes(s.group)));
function kitList() { return Kits.scanKits([FAV_DIR, KITS_DIR]); }
const soundKitList = () => Sound.scanSoundKits(SOUNDKITS_DIR);
function kitInfo() {
  rescan();
  const cat = Kits.catalog(activeBase, packList, activePicks), tch = Kits.templateChoices(activeBase, packList);
  return { canKit: cat.canKit, roles: cat.roles, kits: kitList(), soundKits: soundKitList().map(Sound.publicSoundKit), slots: Sound.SLOTS.map((id) => ({ id, name: Sound.SLOT_NAMES[id], voices: Sound.ALLOWED[id].map((v) => ({ id: v, name: Sound.VOICE_NAMES[v] })) })), voiceLib: Sound.voiceLibrary(soundKitList()), voiceCats: Sound.CATEGORIES, tslots: Kits.TSLOTS.map((id) => ({ id, name: Kits.SLOT_LABEL[id], role: Kits.SLOT_ROLE[id], choices: tch[id] })), current: { kit: activeKit && activeKit.id, composed: !!activeKit, picks: activePicks, mix: activePicks.mix || {}, tmix: activePicks.tmix || {} }, pending: kitPending ? { name: kitPending.kit.name, roles: kitPending.roles } : null, base: activeBase.id };
}
/** Ask for sounds: { id } (a favorite) or { kit?, melodic, rhythmic, name?, micro? } (a sound kit, a melodic and a rhythmic template). The groups that change fade out first. */
function requestKit(msg, source) {
  let kit = null;
  if (msg.id) { kit = kitList().find((k) => k.id === String(msg.id)); if (!kit) return log(`kit "${msg.id}" not found`); }
  else kit = { id: null, name: String(msg.name || 'Custom sounds').slice(0, 60), kit: msg.kit ? String(msg.kit) : null, melodic: msg.melodic ? String(msg.melodic) : null, rhythmic: msg.rhythmic ? String(msg.rhythmic) : null, micro: Kits.cleanMicro(msg.micro) };
  const picks = {}; for (const r of Kits.ROLES) if (kit[r]) picks[r] = kit[r]; // a role the favorite does not name goes back to the live pack's own sounds
  const allKits = soundKitList(), baseKit = kit.kit ? allKits.find((k) => k.id === kit.kit) || null : null;
  const mix = Sound.cleanMix(msg.mix !== undefined ? msg.mix : kit.mix, allKits); /* single voices mixed into the kit: { chords: "sf-orch:chords", bass: "synth:sub" } */
  const soundKit = Sound.mixKit(baseKit, mix, allKits);
  if (kit.kit && !baseKit) log(`kit "${kit.kit}" not found in soundkits/: the template keeps its own sounds`);
  if (soundKit && !picks.melodic) { const own = activeBase.stems.filter((s) => s.group === 'melodic'); if (own.some((s) => s.slot)) picks.melodic = activeBase.id; else if (packList.some((p) => p.id === 'melodic-synth')) picks.melodic = 'melodic-synth'; } // a kit needs a template to play: the live pack's own, else the Melodic synth
  if (soundKit) { picks.kit = soundKit.id; picks.mix = mix; }
  const tmix = Kits.cleanTmix(msg.tmix !== undefined ? msg.tmix : kit.tmix); if (Object.keys(tmix).length) picks.tmix = tmix; /* single instruments with a template of their own: { drum: "rhythm-tresillo:0", chords: "melody-pop:0" } */
  const r = Kits.compose(activeBase, picks, packList, {}, soundKit);
  if (r.error) { log(`kit "${kit.name}" refused: ${r.error}`); toMonitors({ type: 'act', t: Date.now(), kind: 'kit-refused', who: source, source, reason: r.error }); return; }
  const same = (role) => (picks[role] || null) === (activePicks[role] || null) && tmixKey(picks.tmix, role) === tmixKey(activePicks.tmix, role) && (role !== 'melodic' || ((picks.kit || null) === (activePicks.kit || null) && mixKey(picks.mix) === mixKey(activePicks.mix))); /* (a new sound kit changes the melodic voices) */
  /* Trying voices (only the mix changed, same templates and kit): nothing fades out. The stems that get another voice are rendered again and come back on the next bar; everything else plays on. */
  const hot = !!msg.hot && !msg.id && !!activeKit && (picks.melodic || null) === (activePicks.melodic || null) && (picks.rhythmic || null) === (activePicks.rhythmic || null) && (picks.kit || null) === (activePicks.kit || null) && (picks.kit || null) === (activePicks.kit || null);
  const roles = hot ? [] : Kits.ROLES.filter((role) => !same(role));
  kitPending = { kit, picks, roles, since: Date.now(), soundKit };
  log(`${source} kit -> ${kit.name}${hot ? ' (voices swapped while playing)' : ''}${roles.length ? ` (fading out ${roles.join(' + ')} first)` : ''}`);
  for (const id of kitGroupIds(roles)) switchOff(id, 'kit change');
  broadcastState(); checkKit();
}
function checkKit() {
  if (!kitPending) return;
  const engineUp = !!(engineSocket && engineSocket.readyState === 1);
  const ids = kitGroupIds(kitPending.roles);
  const silent = !ids.some((id) => state.playing.has(id));
  if (silent || !engineUp || Date.now() - kitPending.since > 45000) applyKit();
}
function applyKit() {
  const { kit, picks, roles, soundKit } = kitPending; kitPending = null;
  const r = Kits.compose(activeBase, picks, packList, {}, soundKit);
  if (r.error) { log(`kit "${kit.name}" failed: ${r.error}`); broadcastState(); return; }
  const gone = kitGroupIds(roles); for (const o of active.stems) if (!r.pack.stems.some((n) => n.id === o.id)) gone.push(o.id); /* (an instrument that was left out) */
  for (const id of gone) { state.active.delete(id); state.playing.delete(id); delete state.xy[id]; notesCache.delete(id); startedAt.delete(id); lastChange.delete(id); pendingTaps.delete(id); clearTimeout(decayTimers.get(id)); decayTimers.delete(id); plays.delete(id); }
  active = r.pack; activePicks = picks; activeKit = kit.id ? kit : { id: null, name: kit.name, micro: kit.micro }; kitRev++;
  log(`kit "${kit.name}" is live (${roles.length ? roles.map((x) => `${x}: ${picks[x] || 'default'}${x === 'melodic' && picks.kit ? ` with kit ${picks.kit}` : ''}`).join(', ') : 'sounds unchanged'})`);
  broadcast({ type: 'config', ...publicConfig() });
  broadcastState();
}
setInterval(checkKit, 1000);

// Single entry point for every musical input (taps, HTTP, future sensors).
function handleInput(msg, source, sender) {
  const validStem = (id) => active.stems.some((s) => s.id === id);
  switch (msg.type) {
    case 'pack': { // switch sample pack (engine / sensor / HTTP only; audience phones can't send this)
      const next = packList.find((p) => p.id === String(msg.id));
      if (!next || !next.playable) return;
      if (next.id !== active.id || msg.reload) { setActive(next, source); act(source, sender, 'pack', { pack: next.id }); }
      return;
    }
    case 'gate': { // open or close the room to the audience (engine / HTTP only); closing also sends the phones that are in back to the waiting page
      if (source === 'client' || typeof msg.open !== 'boolean' || msg.open === gateOpen) return;
      gateOpen = msg.open; idleSince = gateOpen && !engineSocket ? Date.now() : 0; log(`audience ${gateOpen ? 'OPEN: phones can join' : 'CLOSED: phones are sent out'} (${source})`);
      if (!gateOpen) for (const c of wss.clients) if (c.role === 'client' && !c.simName) c.close(4004, 'The show is not open yet');
      broadcastState(); return;
    }
    case 'kit': if (source !== 'client') requestKit(msg, source); return; // load a kit (engine / sensor / HTTP only)
    case 'settingsSave': { // the engine remembers the adjustments made on the live kit + templates (engine / HTTP only)
      if (source === 'client' || Number(msg.rev) !== kitRev || !msg.settings || typeof msg.settings !== 'object') return;
      const body = JSON.stringify(msg.settings);
      if (body.length > 60000) return;
      settingsMem[comboKey(activePicks)] = JSON.parse(body);
      try { fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true }); fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settingsMem, null, 1)); } catch (e) { log('could not save settings: ' + e.message); }
      return;
    }
    case 'kitSave': { // save what is live as a kit file (engine / HTTP only)
      if (source === 'client') return;
      const exp = msg.tmix !== undefined || msg.mix !== undefined || msg.melodic !== undefined; /* the kit panel sends exactly what it shows; older callers save what is live */
      const k = exp ? Kits.saveKit(FAV_DIR, { name: msg.name, description: msg.description, kit: msg.kit && msg.kit !== 'mix' ? String(msg.kit) : undefined, mix: Sound.cleanMix(msg.mix, soundKitList()), tmix: Kits.cleanTmix(msg.tmix), melodic: msg.melodic ? String(msg.melodic) : undefined, rhythmic: msg.rhythmic ? String(msg.rhythmic) : undefined, micro: msg.micro })
        : Kits.saveKit(FAV_DIR, { name: msg.name, description: msg.description, kit: activePicks.kit === 'mix' ? undefined : activePicks.kit, mix: activePicks.mix, tmix: activePicks.tmix, melodic: activePicks.melodic, rhythmic: activePicks.rhythmic, micro: msg.micro });
      if (k) { log(`${source} saved favorite "${k.name}"`); activeKit = { id: k.id, name: k.name, micro: k.micro }; broadcast({ type: 'config', ...publicConfig() }); }
      return;
    }
    case 'kitDelete': { // remove a saved kit file (engine / HTTP only); the sounds that are live stay as they are
      if (source === 'client') return;
      if (Kits.deleteKit([FAV_DIR, KITS_DIR], msg.id)) {
        log(`${source} removed favorite "${msg.id}"`);
        if (activeKit && activeKit.id === msg.id) { activeKit = { id: null, name: activeKit.name, micro: null }; broadcast({ type: 'config', ...publicConfig() }); }
      }
      return;
    }
    case 'soundKitSave': { // make or change a sound kit from plain synth voices (engine / HTTP only)
      if (source === 'client') return;
      const k = msg.mix || msg.base ? Sound.saveMixKit(SOUNDKITS_DIR, { name: msg.name, description: msg.description, base: msg.base ? String(msg.base) : null, mix: Sound.cleanMix(msg.mix, Sound.scanSoundKits(SOUNDKITS_DIR)) }) : Sound.saveSoundKit(SOUNDKITS_DIR, { name: msg.name, description: msg.description, voices: msg.voices });
      if (k) log(`${source} saved sound kit "${k.name}"`);
      return;
    }
    case 'soundKitDelete': { // remove a sound kit that is a single file (engine / HTTP only)
      if (source === 'client') return;
      if (Sound.deleteSoundKit(SOUNDKITS_DIR, msg.id)) log(`${source} removed sound kit "${msg.id}"`);
      return;
    }
    case 'toggle': {
      const id = Number(msg.stem);
      if (!validStem(id)) return;
      if (kitBlocked(id)) { if (sender && source === 'client') deny(sender, id, 'The sounds are changing…'); return; }
      if (state.finale) return; // the show is ending: nothing can be started until a new show
      if (source === 'client') { if (!audienceToggle(id, sender)) { if (Object.keys(pendingSnapshot()).length) broadcastState(); return; } touch(id, sender, state.active.has(id) ? 'on' : 'off'); }
      else state.active.has(id) ? switchOff(id, source) : switchOn(id, false);
      break;
    }
    case 'set': { // explicit on/off (idempotent; handy for sensor rules)
      const id = Number(msg.stem);
      if (!validStem(id)) return;
      if (kitBlocked(id)) return;
      if (state.finale) return;
      msg.on ? (state.active.has(id) || switchOn(id, false)) : switchOff(id, source);
      break;
    }
    case 'stopAll':
      padLocks.clear(); state.active.clear(); clearTimers(); state.finale = false;
      break;
    case 'newShow': // a new performance (engine start / restart run count): votes and the gong's strikes start again
      resetShow();
      break;
    case 'param': { // continuous 0..1 params, e.g. brightness (placeholder for biosignal mapping)
      const v = Math.max(0, Math.min(1, Number(msg.value)));
      if (typeof msg.name === 'string' && Number.isFinite(v)) state.params[msg.name] = v;
      break;
    }
    case 'xy': { // per-stem controller (x = complexity, y = filter cutoff, v = volume), high-rate: no log, no full state
      const id = Number(msg.stem);
      if (!validStem(id)) return;
      const clamp = (v, d) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(1, Number(v))) : d);
      const cur = { ...XY_DEFAULT, ...(state.xy[id] || {}) };
      const stem = active.stems.find((s) => s.id === id);
      let xy = { x: stem && stem.complexity ? clamp(msg.x, cur.x) : cur.x, y: clamp(msg.y, cur.y), v: clamp(msg.v, cur.v) }; // no complexity layers: X stays put
      let limited = false;
      const r = source === 'client' ? rulesOf(id) : null;
      if (r) { // participants: locked pad or limited range for this group
        if (r.hidden || !r.xy) return;
        if (!padLockOk(id, sender)) return; /* another phone holds this pad */
        const lim = (v, [lo, hi]) => Math.max(lo, Math.min(hi, v));
        const c = { x: lim(xy.x, r.xyRange.x), y: lim(xy.y, r.xyRange.y), v: lim(xy.v, r.volRange) };
        limited = c.x !== xy.x || c.y !== xy.y || c.v !== xy.v; xy = c;
      }
      state.xy[id] = xy;
      if (source === 'client' && touch(id, sender, 'pad')) broadcastState();
      { const k = (sender ? sender.cid : source) + ':' + id, now = Date.now(); if (now - (lastXYAct.get(k) || 0) > 400) { lastXYAct.set(k, now); act(source, sender, 'xy', { stem: id, ...xy }); } }
      const out = JSON.stringify({ type: 'xy', stem: id, ...xy });
      for (const ws of wss.clients) if (ws !== sender || limited) send(ws, out);
      return;
    }
    default:
      return;
  }
  if (['toggle', 'set', 'stopAll', 'newShow'].includes(msg.type)) act(source, sender, msg.type, { stem: msg.stem != null ? Number(msg.stem) : null, on: msg.stem != null ? state.active.has(Number(msg.stem)) : null, pending: msg.stem != null && pendingTaps.has(Number(msg.stem)) });
  log(`${source} ${msg.type}${msg.stem != null ? ' ' + msg.stem : ''}${msg.name ? ' ' + msg.name + '=' + msg.value : ''} -> active [${[...state.active].join(',')}]`);
  broadcastState();
}

// The one engine: a newly claiming engine page replaces the old one (which goes idle and stops its sound).
function claimEngine(ws) {
  if (engineSocket === ws) return;
  if (engineSocket && engineSocket.readyState === 1) {
    send(engineSocket, { type: 'replaced' });
    engineSocket.close();
  }
  engineSocket = ws;
  state.playing.clear();
  log('engine connected');
  idleSince = 0;
  // Pressing Start on the engine page opens the room to the audience (public mode). A running engine that only reconnects after a network blip (gone under a minute) leaves the gate as the operator set it.
  if (PUBLIC_MODE && !gateOpen && !(engineLeftAt && Date.now() - engineLeftAt < 60000)) { gateOpen = true; log('audience OPEN: the engine started, phones can join'); }
  broadcastState();
}

let guestSeq = 0;
/* Who is who. A phone keeps a random id (pid) in its own storage; the first time the server sees it, it gets a name and a color for the evening and the table
   from the QR code it joined with (?table=N). A reconnect gives the same name, color and table back. */
const NAMES = ['The Fool', 'The Mage', 'The Oracle', 'The Sovereign', 'The Elder', 'The Lovers', 'The Chariot', 'Strength', 'The Hermit', 'The Wheel', 'Justice', 'Balance', 'Temperance', 'The Tower', 'The Star', 'The Moon', 'The Sun', 'Judgement', 'The World', 'The Hanged One']; const STARS = ['Vega', 'Lyra', 'Orion', 'Sirius', 'Altair', 'Draco', 'Polaris', 'Rigel', 'Cygnus', 'Antares', 'Aquila', 'Pegasus']; // audience names: a tarot trump (no gender) on a star, e.g. "The Fool on Vega"
const nameFor = (k) => { const n = NAMES.length * STARS.length; if (k >= n) return 'Guest ' + (k - n + 1); const m = k % NAMES.length, r = Math.floor(k / NAMES.length); return NAMES[m] + ' on ' + STARS[(m + r) % STARS.length]; }; /* a trump on a star from the first person on: neighbours differ in both, 240 unique names, then Guests */
const COLORS = ['#ff7ab8','#ffb347','#5fd39a','#b48cff','#7aa2ff','#ff9a7a','#7ad7ff','#d4e86a','#ff7a7a','#8affc1','#f0a6ff','#ffd166'];
const MAX_TABLE = 20;
const identities = new Map(); // pid -> { name, color, table }
let identSeq = 0;
function identityFor(pid, tableParam) {
  const table = Number.isInteger(Number(tableParam)) && Number(tableParam) >= 1 && Number(tableParam) <= MAX_TABLE ? Number(tableParam) : null;
  let id = pid && identities.get(pid);
  if (!id) {
    const k = identSeq++;
    id = { name: nameFor(k), color: COLORS[k % COLORS.length], table: null };
    if (pid) { if (identities.size >= 5000) identities.delete(identities.keys().next().value); identities.set(pid, id); }
  }
  if (table) id.table = table; /* a scan of a table's code sets or changes the table; a plain visit keeps the one it had */
  return id;
}
const perIp = new Map(); // internet address -> phones connected
wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  ws.role = url.searchParams.get('role') === 'listener' ? 'listener' : url.searchParams.get('role') === 'engine' ? 'engine'
    : url.searchParams.get('role') === 'sensor' ? 'sensor' : url.searchParams.get('role') === 'monitor' ? 'monitor' : 'client';
  ws.isAlive = true;
  ws.on('error', (e) => { log(`${ws.role} socket error: ${e.message}`); }); /* a bad frame must never take the server down */
  const wsAdmin = adminReq(req, url);
  if (ws.role !== 'client' && !sameOrigin(req)) { log(`${ws.role} rejected: another website tried to connect`); return ws.close(4003, 'operator only'); }
  if (ws.role === 'client') { // the audience: the gate, the crowd limit, the per-address limit
    if (!gateOpen && !isLoopback(req)) return ws.close(4004, 'The show is not open yet');
    const ip = clientIp(req), direct = isLoopback(req); ws.ip = direct ? null : ip;
    let n = 0; for (const c of wss.clients) if (c.role === 'client' && c !== ws) n++;
    if (!direct && (n >= MAX_CLIENTS || (perIp.get(ip) || 0) >= MAX_PER_IP)) { log(`audience socket refused (${n >= MAX_CLIENTS ? 'room full' : 'too many from ' + ip})`); return ws.close(4005, 'The room is full'); }
    if (ws.ip) perIp.set(ws.ip, (perIp.get(ws.ip) || 0) + 1);
  }
  if (ws.role === 'listener' && PUBLIC_MODE && !wsAdmin) return ws.close(4003, 'operator only');
  if (ws.role === 'client' && url.searchParams.get('sim') && isLoopback(req)) ws.simName = String(url.searchParams.get('sim')).slice(0, 20); /* a simulated person (only this machine can say so) */
  ws.cid = Math.random().toString(36).slice(2, 10); // identifies this participant for group rules
  if (ws.role === 'client' && !ws.simName) { const pidRaw = url.searchParams.get('pid'); const idn = identityFor(/^[a-z0-9]{8,40}$/.test(pidRaw || '') ? pidRaw : null, url.searchParams.get('table')); ws.ident = idn; ws.label = idn.name; ws.color = idn.color; }
  else ws.label = ws.simName || null; // the name the listening page shows
  ws.on('pong', () => { ws.isAlive = true; });
  if (ws.role !== 'client' && ws.role !== 'listener' && ENGINE_KEY && !wsAdmin) {
    log(`${ws.role} rejected: bad or missing engine key`);
    return ws.close(4001, 'engine key required');
  }
  if (ws.role === 'monitor' && !wsAdmin) { log('monitor rejected: not from this machine and no key'); return ws.close(4003, 'operator only'); }

  ws.standby = ws.role === 'engine' && url.searchParams.get('standby') === '1';
  if (ws.role === 'engine' && ws.standby) {
    log('engine page opened (standby: it becomes the engine when Start is pressed)'); // opening the page must not silence a running engine
  } else if (ws.role === 'engine') {
    claimEngine(ws);
  } else if (!ws.simName) {
    log(`${ws.role} connected (${req.socket.remoteAddress})`);
  }
  if (ws.role === 'client') act('client', ws, 'join', { table: ws.ident ? ws.ident.table : null });

  send(ws, { type: 'config', ...publicConfig() });
  if (ws.role === 'client') for (const n of notesCache.values()) send(ws, n);
  if (ws.role === 'client' && ws.ident) send(ws, { type: 'you', name: ws.ident.name, color: ws.ident.color, table: ws.ident.table });
  broadcastState();

  ws.on('message', (data) => { try { onMessage(ws, data); } catch (e) { log(`${ws.role} message error: ${e.message}`); } }); /* one bad message must never take the show down */

  ws.on('close', () => {
    if (ws.ip) { const n = (perIp.get(ws.ip) || 1) - 1; if (n > 0) perIp.set(ws.ip, n); else perIp.delete(ws.ip); }
    if (ws === engineSocket) { engineSocket = null; engineLeftAt = idleSince = Date.now(); state.playing.clear(); log('engine disconnected'); }
    if (ws.role === 'client') { for (const [id, L] of padLocks) if (L.cid === ws.cid) padLocks.delete(id); act('client', ws, 'leave', {}); }
    broadcastState();
  });
});

function onMessage(ws, data) {
  {
    if (ws.role !== 'engine' && data.length > 4096) return; // phones, sensors and monitors only send small messages
    if (ws.role === 'client' && !takeToken(ws)) return; // one phone cannot flood the show
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return; // null, numbers, strings and lists are not messages
    if (ws.role === 'client' && (msg.type === 'toggle' || msg.type === 'xy')) { const n = Date.now(); (ws.acts = ws.acts || []).push(n); if (ws.acts.length > 400) ws.acts.splice(0, ws.acts.length - 400); ws.lastAct = n; ws.lastStem = Number(msg.stem); if (msg.type === 'xy') trackMove(ws, msg, n); }
    if (ws.role === 'listener') { if (msg.type === 'time') send(ws, { type: 'time', c: msg.c, s: Date.now() }); return; } // the listening page: clock sync only
    if (ws.role === 'engine') {
      if (msg.type === 'claim') { claimEngine(ws); return; } // Start was pressed on this page
      if (msg.type === 'watchPeople') { ws.watchPeople = !!msg.on; if (ws.watchPeople) sendPeople(ws); return; } // the People view is open
      if (msg.type === 'history') { const cur = showHist.start && Date.now() - showHist.last < 1800000; send(ws, { type: 'history', now: Date.now(), start: cur ? showHist.start : 0, samples: cur ? showHist.samples.slice(-1080) : [], past: histPast() }); return; } // People history
      if (msg.type === 'find') { for (const c of wss.clients) if (c.role === 'client' && c.cid === msg.cid) send(c, { type: 'find', color: c.color || null }); return; } // a soft glow in that phone's colour
      if (ws !== engineSocket && (msg.type === 'playing' || msg.type === 'tick' || msg.type === 'reseed')) return; // a standby page is not the engine
      if (msg.type === 'playing') { state.playing = new Set(msg.playing.map(Number)); broadcastState(); checkKit(); }
      else if (msg.type === 'tick') { if (Number(msg.bpm) > 0) { songBpm = Number(msg.bpm); songBpmAt = Date.now(); } broadcast(msg); } // beat clock for client UIs (and the tempo the room is compared with)
      else if (msg.type === 'sched') { // a layer was scheduled to come in at this beat: the phones' piano roll marks it
        if (ws !== engineSocket || !msg.at || typeof msg.at !== 'object') return;
        const s = JSON.stringify({ type: 'sched', at: msg.at }); for (const c of wss.clients) if (c.role === 'client') send(c, s);
      }
      else if (msg.type === 'notes') { // the notes of a stem, for the phones' piano roll: kept for phones that join later, sent to phones only
        if (ws !== engineSocket || !Array.isArray(msg.notes) || msg.notes.length > 3000 || !Number.isFinite(Number(msg.stem)) || !(Number(msg.beats) > 0)) return;
        const out = { type: 'notes', stem: Number(msg.stem), beats: Number(msg.beats), notes: msg.notes }; notesCache.set(out.stem, out);
        const s = JSON.stringify(out); for (const c of wss.clients) if (c.role === 'client') send(c, s);
      }
      else if (msg.type === 'reseed') { for (const pk of [active, activeBase]) { pk.seed = msg.seed; pk.key = msg.key || pk.key; } }
      else handleInput(msg, 'engine', ws);
      return;
    }
    if (ws.role === 'monitor') return; // the monitor only watches
    // Audience phones may only toggle stems and move XY pads.
    if (ws.role === 'client' && msg.type !== 'toggle' && msg.type !== 'xy') return;
    handleInput(msg, ws.role, ws);
  }
}

// The audience simulator (see lib/sim.js). Its status goes to the rehearsal monitors when it changes and once a second while it runs.
const sim = new Sim({ url: `ws://127.0.0.1:${PORT}/ws` });
const pushSim = () => toMonitors({ type: 'sim', status: sim.status() });
sim.on('status', pushSim);
setInterval(() => { if (sim.running) pushSim(); }, 1000);

// Heartbeat: drop dead phones so client counts stay honest.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false; ws.ping();
  }
}, 10000);

// ---- Utils ---------------------------------------------------------------
function lanUrls() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family !== 'IPv4' || i.internal || i.address.startsWith('169.254.')) continue;
      /* Wi-Fi/ethernet first; VPN, Docker and virtual adapters last */
      const virt = /^(utun|tun|tap|docker|br-|veth|vmnet|vbox|bridge|awdl|llw|ppp)/i.test(name);
      const rank = (virt ? 20 : 0) + (i.address.startsWith('192.168.') ? 0 : i.address.startsWith('10.') ? 1 : 2);
      out.push({ rank, url: `http://${i.address}:${PORT}/` });
    }
  }
  return out.sort((a, b) => a.rank - b.rank).map((o) => o.url);
}
function log(s) { console.log(new Date().toISOString().slice(11, 19), s); }

fs.watchFile(CONFIG_PATH, { interval: 1000 }, () => {
  try { config = loadConfig(); log('config.json reloaded (reload the engine page to apply)'); broadcast({ type: 'config', ...publicConfig() }); }
  catch (e) { log('config.json invalid: ' + e.message); }
});

// One-page mode (config.onepager.json, see public/listen.html): the four core layers are always on, and four simulated people play with the pads.
if (config.onePager) {
  for (const st of active.stems) state.active.add(st.id);
  sim.setBot(4, { on: false }); // four simulated people, not five
  setTimeout(() => { sim.start(); log('one-page mode: the core layers are on; four simulated people are in the room'); broadcastState(); }, 1500);
}
setInterval(() => { // forgotten room: open, no engine running for GATE_IDLE_MIN minutes -> close it
  if (!PUBLIC_MODE || !gateOpen || engineSocket) { if (engineSocket) idleSince = 0; return; }
  if (!idleSince) idleSince = Date.now();
  if (Date.now() - idleSince >= GATE_IDLE_MS) { log(`audience CLOSED automatically: no engine for ${Math.round(GATE_IDLE_MS / 60000)} minutes`); handleInput({ type: 'gate', open: false }, 'timer'); }
}, Math.min(30000, GATE_IDLE_MS / 2)).unref();
process.on('uncaughtException', (e) => { if (e && (e.code === 'EADDRINUSE' || e.code === 'EACCES')) { console.error(`\n  Port ${PORT} is not available (${e.code}). Another copy of the server may still be running: stop it, or start with a different PORT.\n`); process.exit(1); } log('unexpected error, carrying on: ' + (e && e.stack || e)); }); // the show goes on; the cause is in the log
process.on('unhandledRejection', (e) => { log('unexpected rejection, carrying on: ' + (e && e.stack || e)); });
server.listen(PORT, () => {
  console.log('\n  Sample packs (default marked *):');
  for (const p of packList) console.log(`   ${p.id === active.id ? '*' : p.playable ? ' ' : 'x'} ${p.name} (${p.id}): ${p.stems.length} stems, ${p.tempo} BPM${p.warnings.length ? ', ' + p.warnings.length + ' warning(s), see: npm run packs' : ''}`);
  if (ENGINE_KEY) console.log('  ENGINE_KEY is set: open the engine as /engine?key=…');
  if (PUBLIC_MODE) console.log(`  PUBLIC MODE${PUBLIC_URL ? ': ' + PUBLIC_URL + ' (the QR code in the engine menu points here)' : ''}\n  Strangers can reach only the audience page and the WebSocket; everything else needs the key.\n  Audience gate: ${gateOpen ? 'OPEN' : 'CLOSED (it opens when you press Start on the engine page; it closes by itself ' + Math.round(GATE_IDLE_MS / 60000) + ' minutes after the engine goes away)'}`);
  console.log('\n  RESONANCE · Fangzhang 方丈 (server)');
  console.log(`  Dantian 丹田 (engine; open on the machine wired to the PA): http://localhost:${PORT}/engine`);
  console.log(`  Rehearsal monitor and audience simulator (this machine only${ENGINE_KEY ? ', or with the key' : ''}): http://localhost:${PORT}/rehearsal${ENGINE_KEY ? '?key=…' : ''}`);
  console.log(PUBLIC_URL ? '  Daqian 大千 (audience phones: the public address above, or on the same Wi-Fi):' : '  Daqian 大千 (audience phones, same Wi-Fi):');
  for (const u of lanUrls()) console.log('    ' + u);
  console.log('');
});
