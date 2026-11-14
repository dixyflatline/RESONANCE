// RESONANCE PoC — audio engine (runs in a browser tab on the machine wired to the PA).
//
// Timing model (per the implementation spec):
//  - AudioContext.currentTime is the only musical clock. setInterval is used only
//    for UI / reporting, never to decide when sound happens.
//  - Master timeline starts at t0. beat = 60/tempo, bar = beat * beatsPerBar.
//  - A toggle is scheduled on the next quantize boundary (beat by default).
//  - Phase-aligned entry: a stem starts at offset ((boundary - t0) mod loopLength)
//    so it joins exactly where it would be had it been playing since t0.
//    (For 1-bar loops this equals the spec's "posInBar"; for 8/16-bar loops it
//    also keeps bar 5 of one stem lined up with bar 5 of every other stem.)

(() => {
  const $ = (s) => document.querySelector(s);
  const LEAD = 0.025; // min seconds between "now" and a scheduled boundary

  let cfg = null;          // config from server
  let ctx = null;          // AudioContext
  let t0 = 0;              // master timeline origin
  let songOn = false, precount = null; // the song: false until Start song (instruments you switch on are only armed); precount = { t0, bl } during the four-beat count-in
  let master, brightness, analyserMaster, compNode;
  const stems = new Map(); // id -> { def, buffer, bus, analyser, voice, stopUntil, level }
  let desired = new Set(); // server's desired active set
  let playsState = {};     // stem id -> { used, max }: how many times participants have started a limited stem (the gong) this performance
  let lastPlayingSent = '';
  let quantize = 'beat';
  /* tell the phones how long a tap can wait (as a share of a bar: params are 0..1), so their switch can say "waiting for the next bar" */
  const reportQuantize = () => send({ type: 'param', name: 'quantizeBar', value: quantize === 'bar' ? 1 : quantize === 'half' ? 0.5 : 1 / cfg.beatsPerBar });
  let ws = null, started = false, rendering = false;
  let key = 'D', seed = 1;
  const varSeed = new Map(); // stem id -> its own seed after a per-instrument "New variation" (the global seed rules the rest)
  let lush = { voices: true, verb: true }; /* Lush voices / Lush reverb switches (see synth.js); saved per browser */
  try { const sv = JSON.parse(localStorage.getItem('resonance.lush') || 'null'); if (sv) lush = { voices: sv.voices !== false, verb: sv.verb !== false }; } catch {}
  const songChart = () => custom || ResonanceSynth.builtinChart('ambient'); /* the song's chords: the default song, or the loaded MusicXML chart. Every instrument is generated from these. */
  let custom = null; /* a chord chart loaded from MusicXML (see the Chord chart picker): replaces the built-in progression in every generated stem */
  let packTempo = null; // the pack's own BPM: recorded one-shots (the gong) are cut to it and keep their length in seconds whatever BPM is chosen
  let timeSel = { meter: '4/4', feel: 1 }; /* the Time setting: meter (4/4, 3/4, 6/8) and feel (half time 0.5, normal 1, double time 2); applied to every generated stem */
  const timeMul = (s) => s.feel * (s.meter === '6/8' ? 1.5 : 1); /* 6/8 counts eighths: 1.5 x the pulse keeps a bar as long as a 4/4 bar */
  const timeBpb = (s) => (s.meter === '3/4' ? 3 : s.meter === '6/8' ? 6 : 4);
  const meterText = () => `${cfg.beatsPerBar}/${timeSel.meter === '6/8' ? 8 : 4}${timeSel.feel === 0.5 ? ' · half time' : timeSel.feel === 2 ? ' · double time' : ''}`;
  let tempoOverride = null; // BPM chosen on this page (procedural stems are re-rendered at it); null = pack tempo
  let pendingStop = false, stopTimer = 0;
  function endStop(text) { pendingStop = false; clearTimeout(stopTimer); toast('stop', 'ok', '✓ ' + text); btnState($('#stopAll'), '✓ Stopped', 'ok'); }
  let runs = 0, runStart = null, runEnded = false; // runs = progression passes before auto fade-out (0 = endless)
  const xyState = {};      // id -> { x, y } (x = cutoff, y = volume), mirrored from the server
  let sheet = null;        // XY controller sheet
  let curRev = 0;          // the kit revision of the stems on this page (the server bumps it when Melodic / Rhythmic sounds are swapped)
  let curPackId = null;    // pack the stems/buffers on this page were built for
  let switching = false;   // true while a pack switch is fading out / loading
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /* No pop-up windows: a browser dialog freezes the page, and the sound with it. The first click arms the button (it says what a second click does), a second click within 4 s goes ahead. */
  function twoStep(btn, label) {
    if (btn.dataset.armed) { clearTimeout(Number(btn.dataset.armed)); delete btn.dataset.armed; btn.textContent = btn.dataset.was; btn.classList.remove('armed'); return true; }
    btn.dataset.was = btn.textContent; btn.textContent = label; btn.classList.add('armed');
    btn.dataset.armed = String(setTimeout(() => { delete btn.dataset.armed; btn.textContent = btn.dataset.was; btn.classList.remove('armed'); }, 4000));
    return false;
  }
  const engineKey = new URLSearchParams(location.search).get('key') || '';
  for (const [id, href] of [['#toolMidi', '/midi'], ['#toolSf2', '/sf2']]) { const a = document.querySelector(id); if (a) a.href = href + (engineKey ? '?key=' + encodeURIComponent(engineKey) : ''); } /* the tool pages read the key from their own address */
  { const sb = document.querySelector('#toolSamples'); if (sb) sb.href = '/listening-sheet' + (engineKey ? '?key=' + encodeURIComponent(engineKey) : ''); }
  { const rl = document.querySelector('a[href="/rehearsal"]'); if (rl && engineKey) rl.href = '/rehearsal?key=' + encodeURIComponent(engineKey); } /* the rehearsal page needs the same key as this page */

  // ---------------- WebSocket ----------------
  function connect() {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?role=engine&standby=1&key=${encodeURIComponent(engineKey)}`); // standby: opening the page does not take over from a running engine; pressing Start does
  { const rl = document.querySelector('a[href="/rehearsal"]'); if (rl && engineKey) rl.href = '/rehearsal?key=' + encodeURIComponent(engineKey); } /* the rehearsal page needs the same key as this page */
    ws.onopen = () => { setConn(true); if (started) { send({ type: 'claim' }); sendAllRolls(); } /* a reconnect of the running engine */ };
    ws.onclose = (e) => {
      setConn(false);
      if (e.code === 4001) { alertBanner('This server needs the engine key. Open this page as /engine?key=YOUR_ENGINE_KEY'); return; }
      setTimeout(connect, 1000);
    };
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'config') onConfig(msg);
      else if (msg.type === 'state') onState(msg);
      else if (msg.type === 'history') { histData = msg; renderHistory(); }
      else if (msg.type === 'people') { pplList = msg.list || []; if (!$('#people').hidden) renderPeople(); }
      else if (msg.type === 'xy') onXY(msg.stem, msg);
      else if (msg.type === 'restarting') { if (srvState !== 'restarting') watchRestart(srvStarted); }
      else if (msg.type === 'replaced') { ws.onclose = null; alertBanner('Another engine tab took over. This tab is now idle.'); stopAllNow(); }
    };
  }
  const send = (m) => ws && ws.readyState === 1 && ws.send(JSON.stringify(m));

  function onConfig(c) {
    const first = !cfg;
    if (!first && c.build && cfg.build && c.build !== cfg.build) $('#updateBar').hidden = false; // code changed on the server: offer a page reload
    const packChanged = !first && cfg.pack && c.pack && cfg.pack.id !== c.pack.id;
    const kitChanged = !first && !packChanged && cfg.pack && c.pack && (cfg.pack.rev ?? 0) !== (c.pack.rev ?? 0); /* the same pack, with other Melodic / Rhythmic sounds: a kit went live */
    const prevCfg = cfg;
    cfg = c; packTempo = c.tempo; // the tempo the pack's recorded files were cut at
    if (packChanged) tempoOverride = null;
    if (tempoOverride) cfg = { ...c, tempo: tempoOverride };
    if (timeSel.meter !== '4/4' || timeSel.feel !== 1) cfg = { ...cfg, beatsPerBar: timeBpb(timeSel), tempo: tempoOverride ? cfg.tempo : Math.round(c.tempo * timeMul(timeSel)) };
    cfg.tempo = cfg.tempo;
    if ($('#packName')) $('#packName').textContent = c.pack ? c.pack.name : '–';
    if (packChanged) {
      for (const k of Object.keys(xyState)) delete xyState[k]; for (const k of Object.keys(keptXY)) delete keptXY[k]; // the new pack's pads start at their defaults
      if (sheet) sheet.close();
      if (document.body.dataset.tab === 'samples') loadPackList();
    }
    if (first) {
      quantize = c.quantize || 'beat';
      key = c.key || 'D'; seed = c.seed ?? 1;
      $('#quantize').value = quantize; reportQuantize();
      $('#key').value = key;
      $('#fadeIn').value = c.fadeIn ?? c.fade ?? 4; $('#fadeOut').value = c.fadeOut ?? c.fade ?? 4;
      $('#fadeInVal').textContent = Number($('#fadeIn').value).toFixed(1) + ' s';
      $('#fadeOutVal').textContent = Number($('#fadeOut').value).toFixed(1) + ' s';
    }
    $('#tempo').textContent = `${cfg.tempo} BPM · ${meterText()}`;
    if (first || packChanged) { $('#bpm').value = cfg.tempo; $('#bpmVal').textContent = cfg.tempo; }
    updateRunInfo();
    const local = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1)/.test(location.hostname) || location.hostname.endsWith('.local');
    const pub = c.publicUrl || ''; /* set with PUBLIC_URL when the show runs behind a tunnel: one address for every venue */
    const urls = [...(pub ? [pub] : []), ...(local && c.lanUrls.length ? c.lanUrls : pub ? [] : [location.origin + '/'])]; // hosted: show the public URL
    $('#urls').innerHTML = urls.map((u) => `<a href="${u}" target="_blank">${u}</a>`).join('<br>');
    drawQR(pub || (local && c.lanUrls.length ? c.lanUrls[0] : location.origin + '/'));
    const hint = $('#qrhint'); if (hint) hint.textContent = pub ? 'Scan to join from any network: mobile data or any Wi-Fi.' : 'Scan to join. Phone must be on the same Wi-Fi.';
    buildStemRows();
    if (packChanged && started) switchPack();
    else if (kitChanged && started) swapKit(prevCfg);
    else if (kitChanged) curRev = cfg.pack.rev ?? 0; /* (an engine page that has not started has nothing to swap: it renders the new sounds when Start is pressed) */
    kitBar();
  }

  /* QR for the audience URL (library is bundled, works offline). Click a URL to switch the code. */
  function drawQR(url) {
    const box = $('#qr'); if (!box || typeof qrcode === 'undefined') return;
    try { const q = qrcode(0, 'M'); q.addData(url); q.make(); box.innerHTML = q.createSvgTag({ cellSize: 4, margin: 0, scalable: true }); box.title = url; }
    catch (err) { box.textContent = ''; }
  }
  document.addEventListener('click', (ev) => { const a = ev.target.closest && ev.target.closest('#urls a'); if (a) { ev.preventDefault(); drawQR(a.getAttribute('href')); } });

  /* ---- BPM / runs / play-time estimate ---- */
  const cycleBars = () => { const g = cfg ? cfg.stems.filter((s) => !s.file).map((s) => (songChart().bars)) : []; return g.length ? Math.max(...g) : 8; }; /* the chord cycle = longest generated stem */
  const cycleSec = () => cycleBars() * cfg.beatsPerBar * 60 / cfg.tempo;
  const fmt = (s) => { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
  function updateRunInfo() {
    if (!cfg) return;
    const bpm = Number($('#bpm').value) || cfg.tempo, cs = cycleBars() * cfg.beatsPerBar * 60 / bpm;
    let t = `${cycleBars()} bars per run = ${fmt(cs)} at ${bpm} BPM`;
    if (runs > 0) t += `<br><b>${runs} run${runs > 1 ? 's' : ''} ≈ ${fmt(runs * cs)}</b> (${runs * cycleBars()} bars)`;
    else t += '<br><b>Endless</b> (runs until you stop it)';
    if (started && runStart !== null && ctx) {
      const el = Math.max(0, ctx.currentTime - runStart), cur = Math.floor(el / cycleSec()) + 1;
      t += runs > 0 ? `<br>Now: run ${Math.min(cur, runs)} of ${runs} · ${fmt(runs * cycleSec() - el)} left` : `<br>Now: run ${cur} · ${fmt(el)} elapsed`;
    }
    $('#runInfo').innerHTML = t;
  }
  /* BPM slider: readout + estimate follow the drag; the new tempo is rendered and swapped in when the slider is released (latest value wins if a render is already running) */
  let bpmBusy = false;
  let stale = false, freshening = null; /* stale: the tempo changed while nothing was playing, so the rendered stems still have the old tempo; they are rendered at the new one when the first stem is wanted */
  const showBpm = () => {
    const t = Number($('#bpm').value), now = cfg.tempo;
    $('#bpmVal').textContent = t; $('#bpmNow').textContent = now; $('#bpmTgt').hidden = t === now;
  };
  setInterval(showBpm, 250);
  // BPM: the slider and the +/- buttons set the TARGET instantly; the actual tempo then glides to it
  // in small steps (GLIDE BPM per bar-aligned swap), so a big change is a slow, audible ramp.
  const bpmEl = $('#bpm'), BMIN = +bpmEl.min, BMAX = +bpmEl.max, GLIDE = 3;
  let bumpTimer = 0;
  const bBump = (e, s) => {
    bpmEl.value = Math.max(BMIN, Math.min(BMAX, Number(bpmEl.value) + s * (e.shiftKey ? 5 : 1)));
    showBpm(); updateRunInfo(); clearTimeout(bumpTimer); bumpTimer = setTimeout(pumpBpm, 600);
  };
  $('#bpmDn').addEventListener('click', e => bBump(e, -1));
  $('#bpmUp').addEventListener('click', e => bBump(e, 1));
  bpmEl.addEventListener('input', () => { showBpm(); updateRunInfo(); });
  const anyVoice = () => [...stems.values()].some((s) => s.voice); // is any stem playing (or waiting to start)?
  async function pumpBpm() {
    if (bpmBusy) return; bpmBusy = true;
    try {
      let v;
      while ((v = Number($('#bpm').value)) !== cfg.tempo) {
        if (!started) { toast('bpm', 'ok', `✓ ${v} BPM will be used when the engine starts`); cfg.tempo = v; tempoOverride = v; $('#tempo').textContent = `${v} BPM · ${meterText()}`; break; }
        if (!anyVoice() && !rendering && !switching) { /* nothing is playing: no ramp to hide and nothing to render yet; take the target now and render the stems when the first one is wanted */
          cfg.tempo = v; tempoOverride = v; stale = true; lastBeat = -1; $('#tempo').textContent = `${v} BPM · ${meterText()}`;
          toast('bpm', 'ok', `✓ ${v} BPM: the stems are rendered at it when the first one starts`); break;
        }
        while (rendering || switching) await sleep(200);
        const step = (Math.abs(v - cfg.tempo) <= GLIDE || !anyVoice()) ? v : cfg.tempo + Math.sign(v - cfg.tempo) * GLIDE; /* nothing playing: no glide to hide, go straight to the target */
        if (!(await regenerate(step, step === v ? `Tempo ${v} BPM` : `Tempo → ${step} of ${v} BPM`, false))) break;
      }
    } finally { bpmBusy = false; updateRunInfo(); }
  }
  bpmEl.addEventListener('change', pumpBpm);
  /* Time: meter and feel. The BPM readout is the real tempo of the beat that is rendered (6/8 counts eighths; half time and double time scale the whole tempo), so the stems are rendered again, as for a BPM change. */
  let timeBusy = false;
  async function applyTime() {
    if (timeBusy) return; /* the change is picked up when the running one ends */ timeBusy = true;
    const prev = { ...timeSel }, next = { meter: $('#meter').value, feel: Number($('#feel').value) };
    try {
      if (next.meter === prev.meter && next.feel === prev.feel) return;
      const base = cfg.tempo / timeMul(prev), tempo = Math.max(20, Math.min(240, Math.round(base * timeMul(next)))), oldBpb = cfg.beatsPerBar;
      timeSel = next; cfg.beatsPerBar = timeBpb(next);
      const what = `${next.meter}${next.feel === 0.5 ? ', half time' : next.feel === 2 ? ', double time' : ''}`;
      if (!started || (!anyVoice() && !rendering && !switching)) { /* nothing is playing: take it now; the stems are rendered when the first one is wanted */
        cfg.tempo = tempo; tempoOverride = tempo; stale = started; lastBeat = -1; $('#bpm').value = tempo; showBpm(); $('#tempo').textContent = `${tempo} BPM · ${meterText()}`; updateRunInfo();
        toast('time', 'ok', started ? `✓ ${what} (${tempo} BPM): the stems are rendered when the first one starts` : `✓ ${what} will be used when the engine starts`); return;
      }
      while (rendering || switching) await sleep(200);
      stale = true; /* a new bar length: the new stems start together at the next bar line, at bar 1 */
      if (!(await regenerate(tempo, `Time ${what}`, false))) { timeSel = prev; cfg.beatsPerBar = oldBpb; $('#meter').value = prev.meter; $('#feel').value = String(prev.feel); stale = false; return; }
      $('#bpm').value = tempo; $('#tempo').textContent = `${tempo} BPM · ${meterText()}`; showBpm();
    } finally { timeBusy = false; updateRunInfo(); setTimeout(() => { if ($('#meter').value !== timeSel.meter || Number($('#feel').value) !== timeSel.feel) applyTime(); }, 0); }
  }
  $('#meter').addEventListener('change', applyTime); $('#feel').addEventListener('change', applyTime);
  $('#runs').addEventListener('change', (ev) => { runs = Number(ev.target.value); runEnded = false; updateRunInfo(); toast('runs', 'ok', runs ? `✓ Performance will fade out after ${runs} run${runs > 1 ? 's' : ''}` : '✓ Endless: no automatic end'); });
  $('#restartRun').addEventListener('click', () => { send({ type: 'newShow' }); runStart = null; runEnded = false; let any = false; for (const st of stems.values()) if (st.voice) { runStart = ctx.currentTime; any = true; } updateRunInfo(); toast('run', 'ok', (any ? '✓ Run counter restarted from now' : '✓ Run counter reset, it starts with the next stem') + '. The gong has its three strikes again'); btnState($('#restartRun'), '✓ Restarted', 'ok'); });

  /* Menu drawer: pack browser, join QR, server controls */
  (function () {
    const dr = $('#drawer'), sc = $('#scrim');
    const set = (on) => { dr.classList.toggle('open', on); sc.hidden = !on; dr.setAttribute('aria-hidden', on ? 'false' : 'true'); };
    $('#menuBtn').addEventListener('click', () => set(!dr.classList.contains('open')));
    $('#menuClose').addEventListener('click', () => set(false));
    sc.addEventListener('click', () => set(false));
    document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') set(false); });
    window.closeMenu = () => set(false);
  })();

  const ceil = {}; /* stem id -> the loudest the audience can make it (the mixer fader, 0..1 on the same scale as the volume bar). Phones still see a full, smooth volume bar: theirs is scaled down to this ceiling. */
  function onXY(id, p) {
    xyState[id] = { x: p.x ?? ResonanceXY.XY_DEFAULT.x, y: p.y ?? ResonanceXY.XY_DEFAULT.y, v: p.v ?? ResonanceXY.XY_DEFAULT.v };
    applyXY(id);
    const mini = document.querySelector(`.stemrow[data-id="${id}"] .xy-mini`);
    if (mini) mini.setXY(xyState[id]);
    if (sheet) sheet.update(id, xyState[id]);
  }

  // Pad -> per-stem low-pass cutoff (y), volume (v) and complexity layers (x), smoothed to avoid zipper noise.
  // Complexity: a stem with layers (see renderStem) plays its base loop plus two layers that add notes; x fades the layers in and out.
  function applyXY(id) {
    const st = stems.get(id), p = xyState[id];
    if (!st || !p || !ctx) return;
    const t = ctx.currentTime;
    st.filter.frequency.setTargetAtTime(ResonanceXY.cutoffHz(p.y), t, 0.03);
    st.xyGain.gain.setTargetAtTime(ResonanceXY.volume(p.v * (ceil[id] ?? 1)), t, 0.03);
    if (st.voice && st.voice.lg) st.voice.lg.forEach((g, k) => g.gain.setTargetAtTime(ResonanceXY.layerGain(p.x, k), t, 0.15)); /* a slow glide: the layers swell in and out, no clicks */
  }
  const layerGainNow = (st, k) => ResonanceXY.layerGain((xyState[st.def.id] || ResonanceXY.XY_DEFAULT).x, k);

  let gateOpen = null;
  function showGate(clients) { const b = $('#gatePill'); if (!b || gateOpen === null) return; b.hidden = false; b.classList.toggle('closed', !gateOpen); b.lastElementChild.textContent = gateOpen ? `Audience open · ${clients ?? 0}` : 'Audience closed'; }
  { const b = $('#gatePill'); if (b) { let armed = 0, armTimer = 0; /* no pop-up window (it freezes the page, and the sound with it): the first click arms, a second click within 4 s closes the room */
    b.addEventListener('click', () => {
      if (gateOpen === null) return;
      if (gateOpen && !armed) { armed = 1; b.lastElementChild.textContent = 'Close the room? Click again'; b.classList.add('closed'); clearTimeout(armTimer); armTimer = setTimeout(() => { armed = 0; showGate(); }, 4000); return; }
      armed = 0; clearTimeout(armTimer); send({ type: 'gate', open: !gateOpen });
    }); } }
  function showHolders(locks) { /* who is playing each pad right now (the server's pad locks): a coloured name on the instrument's row */
    document.querySelectorAll('.stemrow[data-id]').forEach((row) => {
      const L = locks && locks[row.dataset.id]; let tag = row.querySelector('.holder');
      if (!L) { if (tag) tag.remove(); return; }
      if (!tag) { tag = document.createElement('span'); tag.className = 'holder'; row.querySelector('.stem').appendChild(tag); }
      tag.textContent = L.name; tag.style.setProperty('--h', L.color || '#fff');
    });
  }
  /* People view: the room, live (design: five tiles, who is doing what, the room tonight, who is on what, history). The server sends the list every 2 s while it is open. */
  const TABLE_COL = { 1: '#e0655a', 2: '#e8a33d', 3: '#5fd39a', 4: '#7aa2ff', 5: '#b48cff' };
  const MOOD_COL = { Calm: '#5b8dff', Playful: '#5fd39a', Intense: '#e0655a', Searching: '#e8a33d', Idle: '#4a5068' }, MOOD_OLD = { 'Locked in': 'Playful', Excited: 'Intense', Exploring: 'Searching', Listening: 'Idle' };
  const moodOf = (m) => MOOD_OLD[m] || m;
  let pplList = [], histData = null, pplAll = true;
  const esc2 = (x) => String(x).replace(/[<>&"]/g, '');
  const sinceMS = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
  const stemNameOf = (id) => { const d = cfg && cfg.stems && cfg.stems.find((x) => x.id === Number(id)); return d ? d.name : ''; };
  function relTempo(p, now) { /* this person's movement tempo against the song */
    const song = cfg ? cfg.tempo : 0;
    if (!p.last || now - p.last > 60000) return { bpm: '–', txt: p.last ? `no movement for ${Math.max(1, Math.round((now - p.last) / 60000))} min` : 'not moved yet', cls: '' };
    if (!p.wig) return { bpm: '–', txt: 'barely moving', cls: '' };
    const r = song ? p.wig / song : 1;
    if (p.mood === 'Playful') return { bpm: p.wig + ' BPM', txt: 'with the song', cls: 'good' };
    return { bpm: p.wig + ' BPM', txt: r > 1.15 ? 'faster than the song' : r > 0.85 ? 'with the song' : r > 0.7 ? 'a little slower' : r > 0.4 ? 'slower' : 'much slower', cls: r > 1.15 ? 'fast' : r > 0.85 ? 'good' : '' };
  }
  function renderPeople() {
    const now = Date.now(), rows = [...pplList].map((p) => ({ ...p, mood: moodOf(p.mood) }));
    rows.sort((a, b) => (a.sim - b.sim) || b.busy - a.busy || a.name.localeCompare(b.name));
    const sims = rows.filter((p) => p.sim).length, active = rows.filter((p) => now - p.last < 60000).length;
    const wigs = rows.filter((p) => p.wig).map((p) => p.wig).sort((a, b) => a - b), roomT = wigs.length ? wigs[wigs.length >> 1] : null, song = cfg ? cfg.tempo : 0, mc = {};
    for (const p of rows) mc[p.mood] = (mc[p.mood] || 0) + 1;
    const live = Object.entries(mc).filter(([k]) => k !== 'Idle').sort((a, b) => b[1] - a[1]), nonIdle = live.reduce((a, [, v]) => a + v, 0);
    const rel = roomT && song ? (roomT / song > 1.15 ? 'a little fast' : roomT / song > 0.85 ? 'in time' : roomT / song > 0.7 ? 'a little relaxed' : 'relaxed') : '';
    const S = (histData && histData.samples) || [], lastS = S[S.length - 1], j = lastS && lastS.j ? lastS.j : 0;
    const tiles = [
      ['In the room', rows.length, `${rows.length - sims} phones, ${sims} simulated`],
      ['Active now', active, 'moved a pad in the last minute'],
      ['Room tempo', roomT || '–', roomT ? `BPM of movement. Song is ${song}: ${rel}` : 'nobody is moving yet'],
      ['Room mood', live.length ? `<span style="color:${MOOD_COL[live[0][0]]}">${live[0][0]}</span>` : 'Quiet', live.length ? live.slice(0, 3).map(([k, v]) => `${k} ${Math.round(100 * v / Math.max(1, rows.length))}%`).join(' · ') : 'a guess from movement'],
      ['Stayed since the start', j ? Math.round(100 * rows.length / j) + '%' : '–', j ? `${Math.max(0, j - rows.length)} left, ${j} joined` : 'counted once people join'],
    ];
    $('#pplSum').innerHTML = tiles.map(([l, v, s]) => `<div><span>${l}</span><b>${v}</b><small>${s}</small></div>`).join('');
    const shown = pplAll ? rows : rows.filter((p) => p.mood !== 'Idle');
    $('#pplShow').textContent = `Show: ${pplAll ? 'all ' + rows.length : 'active ' + shown.length}`;
    $('#pplRows').innerHTML = shown.length ? shown.map((p) => {
      const col = /^#[0-9a-f]{6}$/i.test(p.color || '') ? p.color : '#888', tc = TABLE_COL[p.table] || '#555', rt = relTempo(p, now), doing = p.holds && p.holds.length ? p.holds : (p.stem != null && now - p.last < 180000 ? [p.stem] : []);
      return `<div class="prow${p.mood === 'Idle' ? ' idle' : ''}" style="--c:${col}"><span class="pn"><b>${esc2(p.name)}</b><small>${p.sim ? 'simulated' : 'phone'} · ${sinceMS(now - p.joined)}</small></span><span class="pt">${p.table != null ? `<i style="background:${tc}"></i>Table ${p.table}` : '<span style="color:var(--muted)">' + (p.sim ? 'Sim' : 'no table') + '</span>'}</span><span class="pd">${doing.map((id) => `<span class="chip">${esc2(stemNameOf(id) || 'a pad')}</span>`).join('')}</span><span class="pbz"><em><u style="width:${Math.min(100, p.busy * 2)}%"></u></em><span>${p.busy}/min</span></span><span class="ptm"><b>${rt.bpm}</b><small class="${rt.cls}">${rt.txt}</small></span><span><span class="mp ${p.mood}">${p.mood}</span></span>${p.sim ? '<span></span>' : `<button type="button" data-find="${esc2(p.cid)}">Find</button>`}</div>`;
    }).join('') : '<div style="color:var(--muted);padding:14px">Nobody has joined yet.</div>';
    /* who is on what, right now */
    const on = {}; for (const p of rows) for (const id of (p.holds || [])) on[id] = (on[id] || 0) + 1;
    const top = Object.entries(on).sort((a, b) => b[1] - a[1]);
    $('#pplOn').innerHTML = top.length ? top.map(([id, n]) => `<div class="ob"><span>${esc2(stemNameOf(id) || 'Pad ' + id)}</span><em><u style="width:${Math.round(100 * n / top[0][1])}%"></u></em><b>${n} ${n === 1 ? 'person' : 'people'}</b></div>`).join('') : '<div style="color:var(--muted);font-size:12px">Nobody is holding a pad right now.</div>';
  }
  const domMood = (arr) => { const c = {}; for (const x of arr) for (const [k, v] of Object.entries(x.mo || {})) { const m = moodOf(k); c[m] = (c[m] || 0) + v; } const t = Object.entries(c).filter(([k]) => k !== 'Idle').sort((a, b) => b[1] - a[1])[0]; return t ? t[0] : (Object.keys(c).length ? 'Idle' : null); };
  function summarize(S, start) { /* tonight, in the same shape the server gives for earlier shows */
    const mix = {}; let tot = 0; for (const x of S) for (const [k, v] of Object.entries(x.mo || {})) { const m = moodOf(k); mix[m] = (mix[m] || 0) + v; tot += v; }
    for (const k of Object.keys(mix)) mix[k] = Math.round(100 * mix[k] / tot);
    const l = S[S.length - 1], j = l && l.j ? l.j : 0;
    return { start, minutes: Math.max(1, Math.round((l.t - start) / 60000)), peak: Math.max(...S.map((x) => x.n)), busyPP: Math.round(S.reduce((a, x) => a + (x.n ? x.b / x.n : 0), 0) / S.length), stayed: j ? Math.min(100, Math.round(100 * l.n / j)) : null, mix };
  }
  function renderHistory() {
    const d = histData; if (!d) return; const S = d.samples || [], el = (id) => $(id); if (!el('#pplRoom')) return;
    const hm = (min) => min >= 60 ? `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}` : `0:${String(min).padStart(2, '0')}`;
    if (S.length < 2) el('#pplRoom').innerHTML = '<div style="color:var(--muted);font-size:12px;padding:8px 0">The chart fills in once people are in the room (one bar every 10 seconds).</div>';
    else {
      const per = Math.max(1, Math.ceil(S.length / 60)), groups = []; for (let i = 0; i < S.length; i += per) groups.push(S.slice(i, i + per));
      const maxB = Math.max(1, ...groups.map((g) => g.reduce((a, x) => a + x.b, 0) / g.length));
      el('#pplRoom').innerHTML = `<div class="bars">${groups.map((g) => { const b = g.reduce((a, x) => a + x.b, 0) / g.length, m = domMood(g) || 'Idle'; return `<i style="height:${Math.max(3, Math.round(100 * b / maxB))}%;background:${MOOD_COL[m]}"></i>`; }).join('')}</div><div class="bl"><span>Start 0:00</span><span>${hm(Math.round((S[S.length >> 1].t - d.start) / 60000))}</span><span>Now ${hm(Math.round((S[S.length - 1].t - d.start) / 60000))}</span></div>`
        + `<div class="lg">${(() => { const t = summarize(S, d.start).mix; return Object.keys(MOOD_COL).map((k) => `<span><i style="background:${MOOD_COL[k]}"></i>${k}${t[k] != null ? ' ' + t[k] + '%' : ''}</span>`).join(''); })()}</div>`;
    }
    const mixBar = (mix) => `<span class="mixbar">${['Calm', 'Playful', 'Intense', 'Searching', 'Idle'].map((k) => mix && mix[k] ? `<i style="flex:${mix[k]};background:${MOOD_COL[k]}"></i>` : '').join('')}</span>`;
    const fmtD = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const rows = [S.length ? { ...summarize(S, d.start), now: true } : null, ...(d.past || [])].filter(Boolean);
    el('#pplHist').innerHTML = rows.length ? `<table class="ht"><tr><th>Show</th><th>Peak</th><th>Busy/min</th><th>Stayed</th><th>Mood mix</th></tr>${rows.map((r) => `<tr${r.now ? ' class="tn"' : ''}><td>${r.now ? 'Tonight' : fmtD(r.start)}</td><td>${r.peak}</td><td>${r.busyPP != null ? r.busyPP : r.avgBusy}</td><td>${r.stayed != null ? r.stayed + '%' : '–'}</td><td>${mixBar(r.mix)}</td></tr>`).join('')}</table>` : '<div style="color:var(--muted);font-size:12px">No shows saved yet.</div>';
    renderPeople();
  }
  setInterval(() => { if (!$('#people').hidden) send({ type: 'history' }); }, 10000);
  const openPeople = () => { $('#people').hidden = false; send({ type: 'watchPeople', on: true }); send({ type: 'history' }); renderPeople(); renderHistory(); };
  const closePeople = () => { if ($('#people').hidden) return; $('#people').hidden = true; send({ type: 'watchPeople', on: false }); };
  $('#pplShow').addEventListener('click', () => { pplAll = !pplAll; renderPeople(); });
  $('#pplRows').addEventListener('click', (e) => { const b = e.target.closest('button[data-find]'); if (b) { send({ type: 'find', cid: b.dataset.find }); b.textContent = 'Sent'; setTimeout(() => { b.textContent = 'Find'; }, 1500); } });
  /* Mixer: one fader per instrument (the stem's volume, the same value the phones' volume bar sets). Moving a fader takes the track from the audience (OVR); OVR off hands it back. */
  let mixKey = '';
  const isBassDef = (d) => !!d && (d.slot === 'bass' || d.tslot === 'bass' || d.synth === 'bass' || /^bass\b/i.test(String(d.name || ''))); /* the Bass is the low end under the rhythm: listed with the rhythmic instruments, not as one of the six melodic ones */
  const groupOfDef = (d, defs) => (isBassDef(d) && (defs || []).some((x) => x.group === 'rhythmic') ? 'rhythmic' : d.group);
  const MIXG = [['core', 'Core synth', '#9db8ff'], ['nature', 'Nature', '#5fd39a'], ['melodic', 'Melodic', '#e8a33d'], ['rhythmic', 'Rhythmic', '#e0655a']];
  function buildMixer() {
    const defs = (cfg && cfg.stems) || [], key = defs.map((d) => d.id).join(',');
    if (key === mixKey) return; mixKey = key;
    const strip = (id, name, o) => `<div class="ms" data-id="${id}" title="${String(name).replace(/"/g, '')}"><div class="mf"><input type="range" min="0" max="1" step="0.01" value="0.8" ${o.attr || ''}><div class="mm"><i></i></div></div><button class="ovr" type="button" title="Switch this instrument on or off" ${o.noOvr ? 'disabled' : ''}>OFF</button><span>${String(name).replace(/[<>&]/g, '')}</span></div>`;
    const grp = (name, col, strips) => `<div class="mg" style="--gc:${col}"><b>${name}</b><div class="mstrips">${strips}</div></div>`;
    let html = MIXG.map(([g, n, c]) => { const l = defs.filter((d) => groupOfDef(d, defs) === g); return l.length ? grp(n, c, l.map((d) => strip(d.id, d.name, {})).join('')) : ''; }).join('');
    const gong = defs.filter((d) => d.group === 'gong' || d.oneShot);
    html += grp('Master', '#c9d6ff', strip('live', 'Live', {}) + gong.map((d) => strip(d.id, d.name, { noOvr: true })).join('') + strip('bright', 'Bright', { noOvr: true }) + strip('master', 'Master', { noOvr: true }));
    $('#mixGroups').innerHTML = html;
  }
  function setOnOff(b, on) { b.classList.toggle('on', on); const t = on ? 'ON' : 'OFF'; if (b.textContent !== t) b.textContent = t; }
  function mixerSync() {
    if ($('#mixer').hidden) return; buildMixer();
    const lvlMaster = (() => { if (!analyserMaster) return 0; const b = new Float32Array(analyserMaster.fftSize); analyserMaster.getFloatTimeDomainData(b); let s = 0; for (const x of b) s += x * x; return Math.min(1, Math.sqrt(s / b.length) * 4); })();
    document.querySelectorAll('#mixGroups .ms').forEach((el) => {
      const id = el.dataset.id, inp = el.querySelector('input'), mm = el.querySelector('.mm i'), ob = el.querySelector('.ovr'); let val = null, lvl = 0;
      if (id === 'master') { val = Number($('#vol').value); lvl = lvlMaster; inp.max = '1.2'; }
      else if (id === 'bright') val = Number($('#bright').value);
      else if (id === 'live') { const g = $('#liveGain'); if (g) { val = Number(g.value); inp.max = '2'; } else inp.disabled = true; ob.disabled = !L.enabled; setOnOff(ob, !!(live.on && !liveMuted)); if (live.on && live.an) { live.an.getFloatTimeDomainData(live.buf); let q = 0; for (const x of live.buf) q += x * x; lvl = Math.min(1, Math.sqrt(q / live.buf.length) * 4); } }
      else { const st = stems.get(Number(id)); val = ceil[id] ?? 1; lvl = st ? st.level : 0; setOnOff(ob, desired.has(Number(id))); }
      if (document.activeElement !== inp && val != null) inp.value = val;
      mm.style.height = Math.round(Math.min(1, lvl) * 100) + '%'; mm.style.background = lvl > 0.8 ? '#e0655a' : '#5fd39a';
    });
  }
  setInterval(() => { if (!document.hidden) mixerSync(); }, 150);
  $('#mixGroups').addEventListener('input', (e) => {
    const el = e.target.closest('.ms'); if (!el) return; const id = el.dataset.id, v = Number(e.target.value);
    if (id === 'master') { $('#vol').value = v; $('#vol').dispatchEvent(new Event('input')); }
    else if (id === 'bright') { $('#bright').value = v; $('#bright').dispatchEvent(new Event('input')); }
    else if (id === 'live') { const g = $('#liveGain'); if (g) { g.value = v; g.dispatchEvent(new Event('input')); } }
    else { const n = Number(id); ceil[n] = v; applyXY(n); }
  });
  $('#mixResetCN').addEventListener('click', () => { /* every Core synth and Nature stem to full: its own volume (the pad's v) and its mixer ceiling */
    if (!cfg) return; let n = 0;
    for (const d of cfg.stems) {
      if (d.group !== 'core' && d.group !== 'nature') continue;
      const p = xyState[d.id] || { ...ResonanceXY.XY_DEFAULT }; xyState[d.id] = { x: p.x, y: p.y, v: 1 }; keptXY[d.id] = { x: p.x, y: p.y, v: 1 }; ceil[d.id] = 1;
      applyXY(d.id); send({ type: 'xy', stem: d.id, x: p.x, y: p.y, v: 1 }); n++;
    }
    mixKey = ''; mixerSync(); toast('mix', 'ok', `✓ ${n} Core and Nature sounds set to full volume`);
  });
  $('#mixGroups').addEventListener('click', (e) => { /* the button under a fader switches that instrument on or off (the same as the instrument's own button) */
    const b = e.target.closest('.ovr'); if (!b || b.disabled) return; const id = b.closest('.ms').dataset.id;
    if (id === 'live') $('#liveOn').click(); else send({ type: 'toggle', stem: Number(id) });
  });
  $('#mixerBtn').addEventListener('click', () => { const m = $('#mixer'); m.hidden = !m.hidden; mixerSync(); });
  $('#mixClose').addEventListener('click', () => { $('#mixer').hidden = true; });
  /* Tabs: Configure (set up the show), Perform (play it), People (the room). Perform stays underneath the others, so the audio and the picture never stop. */
  /* one big button: START SONG (green) when nothing is running, STOP ALL (red) when the song or any instrument is sounding */
  const goStop = () => !!(songOn || precount || (typeof anyVoice === 'function' && anyVoice()));
  $('#stopTop').addEventListener('click', () => { if (goStop()) $('#stopAll').click(); else $('#startSong').click(); });
  setInterval(() => { const b = $('#stopTop'), run = goStop(), t = run ? 'STOP ALL' : 'START SONG'; if (b.textContent !== t) b.textContent = t; b.classList.toggle('go', !run); b.title = run ? 'Stops every instrument with a 1 second fade. Stays on air.' : 'Starts the song after a two-bar count-in; the instruments you switched on enter together on bar 1.'; }, 150);
  function showTab(t) {
    if (!['explore', 'plan', 'perform', 'chords', 'people', 'licks', 'samples'].includes(t)) t = 'perform';
    const lf = $('#licksFrame'); if (t === 'licks') { if (!lf.getAttribute('src')) lf.src = 'licks.html'; } else { try { lf.contentWindow.postMessage({ type: 'stop' }, location.origin); } catch { /* not loaded yet */ } } /* the Lick manager loads when first opened, and stops its sound when you leave */
    document.body.dataset.tab = t;
    document.querySelectorAll('#topbar .tab').forEach((a) => a.classList.toggle('on', a.dataset.tab === t));
    if (t === 'people') openPeople(); else closePeople();
    if (t === 'explore') { try { loadKits(); } catch { /* the sheet shows its own error */ } try { fpSheet(); } catch { /* same */ } }
    if (t === 'plan') slEdLoadList();
    if (t === 'samples') loadPackList();
    if (t === 'perform') mixerSync();
    if (t === 'chords') { try { if (ctx && cfg) updateChords(Math.max(0, ctx.currentTime - t0)); } catch { /* no chart yet */ } chBuilt = ''; updateChordsTab(); }
  }
  document.querySelectorAll('#topbar .tab').forEach((a) => a.addEventListener('click', () => showTab(a.dataset.tab)));
  /* Step IV: edit a set list (order, remove, add) and save it as setlists/<name>.txt */
  const slEd = { name: '', items: [], fps: [] };
  const slEsc = (x) => String(x).replace(/[<>&"]/g, '');
  async function slEdLoadList() {
    try {
      const [a, b] = await Promise.all([fpFetchJson('/api/setlists'), fpFetchJson('/api/fingerprints')]);
      slEd.fps = b.fingerprints || [];
      const sel = $('#slEdSel'), cur = slEd.name || tonight.name || '';
      sel.innerHTML = a.setlists.map((n) => `<option value="${n}">${n}</option>`).join('') + (cur && !a.setlists.includes(cur) ? `<option value="${slEsc(cur)}">${slEsc(cur)} (new)</option>` : '');
      if (cur) sel.value = cur; if (sel.value && sel.value !== slEd.name) await slEdOpen(sel.value); else slEdRender();
      $('#slEdAdd').innerHTML = slEd.fps.map((f) => `<option value="${slEsc(f.id)}">${slEsc(f.name || f.id)}</option>`).join('');
    } catch (e) { $('#slEdRows').innerHTML = `<div class="bn">Set lists unavailable: ${slEsc(e.message)}. Restart the server.</div>`; }
  }
  async function slEdOpen(name) { try { const d = await fpFetchJson(`/api/setlists/${name}`); slEd.name = name; slEd.items = d.items.map((x) => ({ id: x.id, name: x.name, ok: x.ok })); } catch { slEd.name = name; slEd.items = []; } slEdRender(); }
  function slEdRender() {
    const rows = slEd.items;
    $('#slEdRows').innerHTML = rows.length ? rows.map((x, i) => `<div class="slr" data-i="${i}"><span class="n">${i + 1}.</span><span class="t">${slEsc(x.name)}${x.ok ? '' : ' <small>(missing fingerprint)</small>'}</span><button type="button" data-a="up" title="Earlier">▲</button><button type="button" data-a="dn" title="Later">▼</button><button type="button" data-a="rm" title="Remove">✕</button></div>`).join('') : '<div class="bn">Empty. Add songs below, then Save.</div>';
  }
  $('#slEdRows').addEventListener('click', (e) => { const b = e.target.closest('button[data-a]'); if (!b) return; const i = Number(b.closest('.slr').dataset.i), a = b.dataset.a, L2 = slEd.items; if (a === 'rm') L2.splice(i, 1); else if (a === 'up' && i > 0) [L2[i - 1], L2[i]] = [L2[i], L2[i - 1]]; else if (a === 'dn' && i < L2.length - 1) [L2[i + 1], L2[i]] = [L2[i], L2[i + 1]]; slEdRender(); });
  $('#slEdSel').addEventListener('change', (e) => slEdOpen(e.target.value));
  $('#slEdAddBtn').addEventListener('click', () => { const id = $('#slEdAdd').value, f = slEd.fps.find((x) => x.id === id); if (f) { slEd.items.push({ id: f.id, name: f.name || f.id, ok: true }); slEdRender(); } });
  $('#slEdNew').addEventListener('click', () => { const n = (prompt('Name for the new set list (letters, digits and dashes):') || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48); if (!n) return; slEd.name = n; slEd.items = []; const sel = $('#slEdSel'); if (![...sel.options].some((o) => o.value === n)) sel.insertAdjacentHTML('beforeend', `<option value="${n}">${n} (new)</option>`); sel.value = n; slEdRender(); });
  $('#slEdDel').addEventListener('click', async () => {
    const n = slEd.name; if (!n) return;
    if (!twoStep($('#slEdDel'), 'Really delete?')) return;
    try { await fpFetchJson(`/api/setlists/${n}`, { method: 'DELETE' }); } catch (e) { if (!/not found|404/i.test(e.message)) { toast('tonight', 'err', `Could not delete: ${e.message}. Restart the server if it is an old one.`, 8000); return; } }
    slEd.name = ''; slEd.items = []; const wasTonight = tonight.name === n; if (wasTonight) tonight.name = '';
    await slEdLoadList();
    const d = await fpFetchJson('/api/setlists').catch(() => ({ setlists: [] })), s2 = $('#slSel');
    if (s2) { s2.innerHTML = d.setlists.length ? d.setlists.map((x) => `<option>${esc(x)}</option>`).join('') : '<option value="">(no set lists)</option>'; }
    if (wasTonight) { if (d.setlists.length) { await loadSetlist(d.setlists[0]); if (s2) s2.value = d.setlists[0]; } else { tonight.name = ''; tonight.items = []; renderTonight(); } }
    toast('tonight', 'ok', `Set list "${n}" deleted.`, 4000);
  });
  $('#slEdSave').addEventListener('click', async () => {
    if (!slEd.name) { toast('tonight', 'err', 'Pick or create a set list first.'); return; }
    try { await fpFetchJson(`/api/setlists/${slEd.name}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: slEd.items.map((x) => x.id) }) }); toast('tonight', 'ok', `Set list "${slEd.name}" saved (${slEd.items.length} songs).`, 4000); if (tonight.name === slEd.name || !tonight.items.length) { await loadSetlist(slEd.name); const s2 = $('#slSel'); if (s2 && ![...s2.options].some((o) => o.value === slEd.name)) s2.insertAdjacentHTML('beforeend', `<option value="${slEd.name}">${slEd.name}</option>`); if (s2) s2.value = slEd.name; } }
    catch (e) { toast('tonight', 'err', `Could not save: ${e.message}`, 8000); }
  });
  function onState(s) {
    showHolders(s.locks);
    if (typeof s.gate === 'boolean') { gateOpen = s.gate; showGate(s.clients); }
    $('#clients').textContent = s.clients;
    if (s.xy) for (const [id, p] of Object.entries(s.xy)) {
      const cur = xyState[id];
      if (!cur || cur.x !== p.x || cur.y !== p.y || cur.v !== p.v) onXY(Number(id), p);
    }
    desired = new Set(s.active); songBtn();
    if (!!s.kitPending !== !!kitPendingNow) { kitPendingNow = s.kitPending; kitBar(); if (kitPendingNow) toast('kit', 'work', `Changing sounds: ${kitPendingNow.roles.length ? kitPendingNow.roles.join(' + ') + ' fading out…' : 'applying…'}`, 60000); else setTimeout(() => { if (!switching && !kitPendingNow) { const el = document.querySelector('#toasts [data-k="kit"].work'); if (el) { clearTimeout(toastTimers.kit); el.remove(); } } }, 3000); /* the change is over (applied, skipped or failed): don't leave the notice up */ }
    playsState = s.plays || {};
    if (pendingStop && desired.size) endStop(`Stopped, but ${desired.size} stem${desired.size > 1 ? 's were' : ' was'} started again`); /* someone tapped during the fade: don't leave a stale "Stopping…" message */
    if (s.params && typeof s.params.brightness === 'number') {
      $('#bright').value = s.params.brightness;
      applyBrightness(s.params.brightness);
    }
    if (s.finale && !finale && !finaleDone && started && !rendering && !switching) startFinale();
    else if (!s.finale && (finale || finaleDone)) cancelFinale(); /* a new show: stop everything of the old finale */
    if (started && !rendering && !switching && !finale && !finaleDone) reconcile();
    renderRows();
  }

  // ---------------- Microcosm effect boxes ----------------
  // A panel between the stem list and the visuals with two effect boxes. A = presets for arps, plucks and percussion; B = presets for long tones, pads and melodies.
  // Each box has its own sources (the A / B buttons in the stem list, or the Add menu; none chosen = no effect), preset and knobs. A percussive instrument can go into either box.
  // The effects are wet-only; a source keeps playing dry unless that box's "Mute the dry sources" is ticked.
  const SLOTS = [
    { key: 'a', tab: 'A', name: 'Arp & plucks', group: 'rhythm', first: 'mosaic', hint: 'For arps, plucks and percussion: presets that chop, repeat and strum.' },
    { key: 'b', tab: 'B', name: 'Long tones', group: 'sustain', first: 'haze', hint: 'For held notes, pads and melodies: presets that melt and bend.' },
  ];
  const slots = {}; // key -> { def, micro, masterSend, set: Set of stem ids (empty = nothing goes in: the box passes nothing), names (the same by name, to survive a pack switch), muteDry, el }
  const slotList = () => SLOTS.map((d) => slots[d.key]).filter(Boolean);
  let fxTab = 'a';
  const KN = ['activity', 'size', 'repeats', 'tone', 'mix'];
  const serSlot = (x) => ({ preset: x.micro.preset, on: x.micro.enabled, knobs: x.micro.knobs, src: x.names, muteDry: x.muteDry });
  function keepMicro() { saveSettingsSoon(); try { localStorage.setItem('resonance.micro2', JSON.stringify({ tab: fxTab, ...Object.fromEntries(slotList().map((x) => [x.def.key, serSlot(x)])) })); } catch { /* storage unavailable */ } }
  function wireFx(st) { /* every stem gets a send into each box and a gain on its dry path, so any of them can be a source */
    st.fxSends = {};
    for (const x of slotList()) { const g = ctx.createGain(); g.gain.value = 0; st.xyGain.connect(g); g.connect(x.micro.input); st.fxSends[x.def.key] = g; }
  }
  function applyFx() { /* the routing follows the selections: only the chosen sources feed a box, and their dry sound can be muted while that box is on */
    if (!ctx) return;
    const now = ctx.currentTime;
    for (const [id, st] of stems) {
      let mute = false;
      for (const x of slotList()) {
        const src = x.set.has(id);
        if (st.fxSends && st.fxSends[x.def.key]) st.fxSends[x.def.key].gain.setTargetAtTime(src ? 1 : 0, now, 0.03);
        if (src && x.muteDry && x.micro.enabled) mute = true;
      }
      if (st.dry) st.dry.gain.setTargetAtTime(mute ? 0 : 1, now, 0.03);
    }
    for (const x of slotList()) x.masterSend.gain.setTargetAtTime(0, now, 0.03);
  }
  function setFxSources(x, ids) { /* a whole new selection (an empty one = no input, so no effect) */
    x.set = new Set(ids.map(Number).filter((id) => cfg.stems.some((d) => d.id === id)));
    x.names = [...x.set].map((id) => cfg.stems.find((d) => d.id === id).name);
    renderFx(); applyFx(); keepMicro();
  }
  const toggleFxSource = (x, id) => setFxSources(x, x.set.has(id) ? [...x.set].filter((i) => i !== id) : [...x.set, id]);
  function renderFx() {
    for (const x of slotList()) {
      const el = x.el; if (!el) continue;
      const box = el.querySelector('.fxChips');
      box.innerHTML = cfg.stems.filter((d) => !d.finale && !['nature', 'core'].includes(d.group)).map((d) => `<button type="button" class="fxfed" data-id="${d.id}" aria-pressed="${x.set.has(d.id)}" style="--c:${d.color || '#7fb3ff'}">${d.name}</button>`).join('');
      box.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => toggleFxSource(x, Number(b.dataset.id))));
      const sel = el.querySelector('.fxSource'); sel.innerHTML = '';
      sel.add(new Option('Add an instrument…', ''));
      for (const d of cfg.stems) if (!d.finale && !['nature', 'core'].includes(d.group) && !x.set.has(d.id)) sel.add(new Option(d.name, String(d.id)));
      sel.value = '';
      el.querySelector('.fxClear').disabled = x.set.size === 0;
      const md = el.querySelector('.fxMuteDry'); md.disabled = x.set.size === 0; if (x.set.size === 0) { md.checked = false; x.muteDry = false; }
    }
    document.querySelectorAll('.fxbtn:not(.livefx)').forEach((b) => { const x = slots[b.dataset.slot]; b.classList.toggle('on', !!x && x.set.has(Number(b.dataset.id))); });
  }
  function fillFxSources() { /* (called when the stem list is built, and after a pack switch: the same instruments by name, when the new pack has them) */
    for (const x of slotList()) {
      x.set = new Set(cfg.stems.filter((d) => x.names.includes(d.name) && !d.finale && !['nature', 'core'].includes(d.group)).map((d) => d.id)); /* nature sounds and the core synth never go into the effect boxes */
      x.names = [...x.set].map((id) => cfg.stems.find((d) => d.id === id).name);
    }
    renderFx(); applyFx();
  }
  function applySlotSaved(x, sv) { /* set one box from saved settings (the browser's own save, or a kit) */
    const P = ResonanceMicro.PRESETS, d = x.def, ok = sv.preset && P[sv.preset] && P[sv.preset].group === d.group;
    x.micro.setPreset(ok ? sv.preset : d.first, !!ok);
    for (const k of KN) if (typeof sv.knobs?.[k] === 'number') x.micro.set(k, sv.knobs[k]);
    x.names = [].concat(sv.src || []).filter((n) => typeof n === 'string'); /* (older saves kept a single name) */
    x.muteDry = !!sv.muteDry; x.ui.q('.fxMuteDry').checked = x.muteDry;
    x.micro.setTempo(cfg.tempo); x.ui.power(sv.on !== false); x.ui.show();
  }
  function applyKitMicro(m) { /* a kit's effect settings: boxes it does not mention are left as they are */
    for (const x of slotList()) if (m[x.def.key] && x.ui) applySlotSaved(x, m[x.def.key]);
    fillFxSources(); keepMicro();
  }
  const microNow = () => Object.fromEntries(slotList().map((x) => [x.def.key, serSlot(x)]));

  // ---- Remembered adjustments: what you changed after loading a kit + templates comes back the next time the same combination is loaded ----
  // (instrument pads, per-instrument variations and the Microcosm boxes; the server keeps them per kit|melodic|rhythmic in state/settings.json)
  let settingsReady = false, settingsTimer = null;
  const keptXY = {}; // id -> the pad as YOU left it (pad window or a restore); moves by phones, the audience simulator or sensors are never remembered
  const kitStems = () => cfg.stems.filter((d) => d.group === 'melodic' || d.group === 'rhythmic');
  function settingsNow() {
    const st = {};
    for (const d of kitStems()) { const p = keptXY[d.id]; const o = {}; if (p) { o.x = p.x; o.y = p.y; o.v = p.v; } if (varSeed.has(d.id)) o.seed = varSeed.get(d.id); if (Object.keys(o).length) st[d.name] = o; }
    return { stems: st, micro: slotList().length ? microNow() : null };
  }
  function saveSettingsSoon() {
    if (!settingsReady || !started) return;
    clearTimeout(settingsTimer);
    settingsTimer = setTimeout(() => { if (settingsReady && cfg.pack) send({ type: 'settingsSave', rev: cfg.pack.rev ?? 0, settings: settingsNow() }); }, 1500);
  }
  function settingsSeeds(defs) { /* before the stems render: their remembered variation seeds */
    const sv = cfg.pack && cfg.pack.settings && cfg.pack.settings.stems; if (!sv) return;
    for (const d of defs) if ((d.group === 'melodic' || d.group === 'rhythmic') && sv[d.name] && sv[d.name].seed != null) varSeed.set(d.id, sv[d.name].seed);
  }
  function settingsPads(defs) { /* after they are built: the pads, and the Microcosm boxes */
    const sv = cfg.pack && cfg.pack.settings && cfg.pack.settings.stems;
    if (sv) for (const d of defs) {
      const o = (d.group === 'melodic' || d.group === 'rhythmic') && sv[d.name]; if (!o || o.x == null) continue;
      xyState[d.id] = { x: o.x, y: o.y, v: o.v }; keptXY[d.id] = { x: o.x, y: o.y, v: o.v }; applyXY(d.id); send({ type: 'xy', stem: d.id, x: o.x, y: o.y, v: o.v });
    }
  }
  function initMicroUI() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem('resonance.micro2') || 'null'); } catch { /* storage unavailable */ }
    if (!saved) { /* (an older save had a single box: it goes to the box its preset suits) */
      saved = {}; try { const o = JSON.parse(localStorage.getItem('resonance.micro') || 'null'); if (o && o.preset && ResonanceMicro.PRESETS[o.preset]) saved[ResonanceMicro.PRESETS[o.preset].group === 'sustain' ? 'b' : 'a'] = o; } catch { /* nothing to carry over */ }
    }
    if (saved.tab && slots[saved.tab]) fxTab = saved.tab;
    const tabs = $('#fxTabs'), host = $('#fxSlots'), tpl = $('#fxSlotTpl');
    tabs.innerHTML = ''; host.innerHTML = '';
    for (const x of slotList()) {
      const d = x.def, sv = saved[d.key] || {};
      const el = tpl.content.firstElementChild.cloneNode(true); el.dataset.slot = d.key; x.el = el; host.appendChild(el);
      const q = (c) => el.querySelector(c);
      q('.fxslotname').textContent = d.name; q('.fxslothint').textContent = d.hint;
      const tab = document.createElement('button'); tab.type = 'button'; tab.className = 'fxtab'; tab.dataset.slot = d.key; tab.innerHTML = `<i></i><b>${d.tab}</b> ${d.name}`; tabs.appendChild(tab);
      tab.addEventListener('click', () => { fxTab = d.key; showTab(); keepMicro(); });
      const pbox = q('.fxpresets');
      const show = () => {
        for (const k of KN) { q('.mk_' + k).value = x.micro.knobs[k]; q('.mv_' + k).textContent = Math.round(x.micro.knobs[k] * 100); }
        q('.fxblurb').textContent = ResonanceMicro.PRESETS[x.micro.preset].blurb;
        pbox.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.id === x.micro.preset)));
      };
      const power = (on) => { x.micro.setEnabled(on); const b = q('.slotOn'); b.textContent = on ? 'On' : 'Off'; b.setAttribute('aria-pressed', String(on)); tab.classList.toggle('on', on); applyFx(); };
      for (const id of ResonanceMicro.GROUPS[d.group]) {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'fxpreset'; b.dataset.id = id; b.setAttribute('aria-pressed', 'false');
        b.innerHTML = `<b>${ResonanceMicro.PRESETS[id].label}</b><small>${ResonanceMicro.PRESETS[id].family}</small>`;
        b.addEventListener('click', () => { x.micro.setPreset(id); show(); keepMicro(); }); pbox.appendChild(b);
      }
      for (const k of KN) q('.mk_' + k).addEventListener('input', (e) => { x.micro.set(k, Number(e.target.value)); show(); keepMicro(); });
      q('.slotOn').addEventListener('click', () => { power(!x.micro.enabled); keepMicro(); });
      q('.fxSource').addEventListener('change', (e) => { if (e.target.value !== '') toggleFxSource(x, Number(e.target.value)); });
      q('.fxClear').addEventListener('click', () => setFxSources(x, []));
      q('.fxMuteDry').addEventListener('change', (e) => { x.muteDry = e.target.checked; applyFx(); keepMicro(); });
      x.ui = { show, power, q };
      applySlotSaved(x, sv);
    }
    const showTab = () => {
      tabs.querySelectorAll('.fxtab').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.slot === fxTab)));
      host.querySelectorAll('.fxslot').forEach((e) => { e.hidden = e.dataset.slot !== fxTab; });
    };
    showTab(); fillFxSources();
    $('#fxpanel').classList.add('live'); $('#fxIdle').hidden = true;
    setInterval(() => slotList().forEach((x) => x.micro.setTempo(cfg.tempo)), 500); /* the stepped presets follow the tempo, including its glide */
  }


  // ---------------- Live input (microphone / 3.5 mm / interface) ----------------
  // A row at the top of the instrument list: the button starts / stops the input, A / B send it into the effect boxes,
  // the gear opens device, level and monitoring. Audio: input -> level -> sends into box A / B (+ optional dry into the compressor).
  const live = { on: false, starting: false, stream: null, src: null, trim: null, an: null, sends: {}, dry: null, buf: null };
  const LS = 'resonance.livein';
  const L = Object.assign({ enabled: true, dev: '', ch: 'auto', gain: 1, a: true, b: false, dry: false, clean: false, open: false }, (() => { try { return JSON.parse(localStorage.getItem(LS) || '{}') || {}; } catch { return {}; } })());
  const keepLive = () => { try { localStorage.setItem(LS, JSON.stringify(L)); } catch { /* storage unavailable */ } };
  let liveMsg = '', liveErr = false, liveDevs = [];
  function liveNote(t, err) { liveMsg = t; liveErr = !!err; const n = $('#liveNote'); if (n) { n.textContent = t; n.classList.toggle('err', !!err); } }
  let liveMuted = true; /* the live input button mutes and unmutes: the input stays open once it has been started */
  function liveRoute() {
    for (const k of ['a', 'b']) document.querySelectorAll(`.fxbtn.livefx[data-slot="${k}"]`).forEach((b) => b.classList.toggle('on', !!L[k]));
    const gv = $('#liveGv'); if (gv) gv.textContent = Math.round(L.gain * 100) + '%';
    const b = $('#liveOn'); if (b) { b.dataset.state = live.on && !liveMuted ? 'playing' : live.starting ? 'starting' : 'off'; b.querySelector('.st').textContent = live.on ? (liveMuted ? 'muted' : 'live') : live.starting ? 'starting' : ''; const nm = b.querySelector('.name'); if (nm) nm.textContent = !L.enabled ? 'DISABLED' : live.starting ? 'STARTING…' : live.on && !liveMuted ? 'MUTE' : 'UNMUTE'; b.disabled = !L.enabled; if (!L.enabled) b.title = 'The live input is disabled. Enable it in Plan, Sound Check A.'; b.title = live.on ? (liveMuted ? 'Unmute the live input' : 'Mute the live input (it stays open)') : 'Open the live input (microphone, 3.5 mm or interface) and unmute it. Choose the input in Plan, Sound Check A.'; }
    if (!live.on) return;
    const now = ctx.currentTime;
    for (const k of ['a', 'b']) live.sends[k].gain.setTargetAtTime(L[k] ? 1 : 0, now, 0.03);
    live.dry.gain.setTargetAtTime(L.dry ? 1 : 0, now, 0.03);
    live.trim.gain.setTargetAtTime(liveMuted ? 0 : L.gain, now, 0.03);
    const off = ['a', 'b'].filter((k) => L[k] && slots[k] && !slots[k].micro.enabled).map((k) => k.toUpperCase());
    if (off.length) liveNote(`Effect box ${off.join(' and ')} is Off: turn it On (right panel) to hear the input.`);
    else if (!L.a && !L.b && !L.dry) liveNote('Nothing to listen to: send it to A or B, or tick "Hear the dry input".');
    else liveNote('Use headphones with the built-in microphone, or the speakers will feed back into it.');
  }
  async function listInputs() {
    try {
      liveDevs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default');
      const sel = $('#liveDev'); if (!sel) return;
      sel.innerHTML = ''; sel.add(new Option('Default input', ''));
      liveDevs.forEach((d, i) => sel.add(new Option(d.label || 'Input ' + (i + 1), d.deviceId)));
      /* Line in and Bluetooth are always in the list; when none is found the entry is greyed out and says why */
      const named = liveDevs.some((d) => d.label), BT = /bluetooth|airpods|beats|buds|headset|\bbt\b/i, BUILT = /built-in|macbook|internal|default/i, LINE = /line|external|usb|interface|scarlett|focusrite|presonus|behringer|audient|motu|rme|aggregate|mixer/i;
      const hasBt = liveDevs.some((d) => BT.test(d.label)), hasLine = liveDevs.some((d) => !BT.test(d.label) && !BUILT.test(d.label) && LINE.test(d.label));
      const why = named ? null : 'the browser shows input names only after the microphone is allowed: press UNMUTE on Perform once';
      const ghost = (t) => { const o = new Option(t, ''); o.disabled = true; sel.add(o); };
      if (!hasLine) ghost('Line in · not available: ' + (why || 'no line-in or audio interface found; plug in a 3.5 mm cable or a USB interface'));
      if (!hasBt) ghost('Bluetooth · not available: ' + (why || 'no Bluetooth input found; connect the device in the Mac Bluetooth settings first'));
      sel.value = [...sel.options].some((o) => o.value === L.dev) ? L.dev : '';
      const role = $('#liveRole'); if (role) role.textContent = sel.value ? sel.selectedOptions[0].text : 'mic · line in';
    } catch { /* no device list */ }
  }
  try { if (navigator.mediaDevices) navigator.mediaDevices.addEventListener('devicechange', () => listInputs()); } catch { /* no device events */ }
  function liveStop() {
    if (live.stream) live.stream.getTracks().forEach((t) => t.stop());
    for (const n of [live.src, live.split, live.trim, live.an, live.dry, ...Object.values(live.sends)]) { try { n && n.disconnect(); } catch { /* gone */ } }
    Object.assign(live, { on: false, starting: false, stream: null, src: null, split: null, trim: null, an: null, sends: {}, dry: null });
    const m = $('#liveMeter'); if (m) m.style.width = '0';
    liveRoute();
  }
  async function liveStart() {
    if (!L.enabled) { liveNote('The live input is disabled. Enable it in Plan, Sound Check A.', true); return; }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { liveNote('This page cannot use the microphone. Open it as http://localhost:… on this Mac (not the network address).', true); openLive(true); return; }
    if (!ctx) { liveNote('Start the engine first.', true); openLive(true); return; }
    liveStop(); live.starting = true; liveRoute();
    try {
      live.stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: L.dev ? { exact: L.dev } : undefined, echoCancellation: L.clean, noiseSuppression: L.clean, autoGainControl: false, channelCount: { ideal: 2 }, latency: 0 } });
    } catch (e) {
      live.starting = false; liveRoute(); openLive(true);
      liveNote(e && e.name === 'NotAllowedError' ? 'The browser blocked the microphone. Allow it for this site (the icon in the address bar), then try again.' : 'Could not open that input: ' + (e && e.message || e), true);
      return;
    }
    /* always stereo downstream: every node after the source is forced to 2 channels, so a mono input is copied to left AND right.
       A stereo input is used as it is ('auto'), or one side is picked and copied to both ('left' / 'right', for an interface with a single input plugged in). */
    const stereo = (n) => { n.channelCount = 2; n.channelCountMode = 'explicit'; n.channelInterpretation = 'speakers'; return n; };
    live.src = ctx.createMediaStreamSource(live.stream); live.trim = stereo(ctx.createGain());
    const chans = (live.stream.getAudioTracks()[0].getSettings() || {}).channelCount || 1;
    if ((L.ch === 'left' || L.ch === 'right') && chans > 1) { live.split = ctx.createChannelSplitter(2); live.src.connect(live.split); live.split.connect(live.trim, L.ch === 'left' ? 0 : 1, 0); }
    else live.src.connect(live.trim);
    live.an = ctx.createAnalyser(); live.an.fftSize = 1024; live.buf = new Float32Array(1024);
    live.trim.connect(live.an);
    for (const k of ['a', 'b']) { const g = stereo(ctx.createGain()); g.gain.value = 0; live.trim.connect(g); if (slots[k]) g.connect(slots[k].micro.input); live.sends[k] = g; }
    live.dry = stereo(ctx.createGain()); live.dry.gain.value = 0; live.trim.connect(live.dry); live.dry.connect(compNode);
    live.on = true; live.starting = false;
    liveRoute(); await listInputs(); /* (device names appear once the permission is given) */
  }
  function openLive(open) { L.open = open; const d = $('#liveDetail'), g = $('#liveGear'); if (d) d.hidden = false; if (g) g.setAttribute('aria-expanded', String(open)); keepLive(); }
  function mountLiveRow() { /* (called each time the instrument list is rebuilt) */
    const host = $('#stems'); if (!host) return;
    const wrap = document.createElement('div');
    wrap.innerHTML = `<div class="stemrow liverow" style="--c:#5fd39a"><button class="stem" id="liveOn" type="button" data-state="off" style="--c:#5fd39a" title="Start / stop the Mac's microphone, 3.5 mm input or audio interface"><span class="dot"></span><span class="name">Live input</span><span class="role" id="liveRole">mic · line in</span><span class="st"></span></button><span class="fxbtns"></span><button class="livegear" id="liveGear" type="button" aria-expanded="false" title="Input device, level and monitoring">⚙</button></div>
      <div id="liveDetail" hidden>
        <label class="fxchk" title="Off: the live input is closed and cannot be started from Perform."><input type="checkbox" id="liveEnable"><span>Live input enabled</span></label>
        <label><span class="label">Input device</span><select id="liveDev" aria-label="Audio input device"><option value="">Default input</option></select></label>
        <label><span class="label">Channels</span><select id="liveCh" aria-label="Which input channel to use"><option value="auto">Stereo, or mono copied to both sides</option><option value="left">Left input only, copied to both sides</option><option value="right">Right input only, copied to both sides</option></select></label>
        <label><span class="label">Level <span id="liveGv"></span></span><input id="liveGain" type="range" min="0" max="2" step="0.01"></label>
        <div class="livemeter" aria-hidden="true"><i id="liveMeter"></i></div>
        <label class="fxchk" title="Also play the unprocessed input. Off = only what comes out of the effect."><input type="checkbox" id="liveDry"><span>Hear the dry input too</span></label>
        <label class="fxchk" title="Echo cancellation and noise suppression: helps when speakers are close to the microphone, but dulls instruments and line inputs."><input type="checkbox" id="liveClean"><span>Clean up (echo cancel, noise reduction)</span></label>
        <div class="fxhint" id="liveNote"></div>
        <div class="fxhint">If the whole mix turns mono or dull when this starts, Bluetooth headphones have probably switched to headset mode: use wired or built-in output, or pick a different input device.</div>
      </div>`;
    while (wrap.lastChild) host.insertBefore(wrap.lastChild, host.firstChild);
    { const a = $('#scA'), nd = host.querySelector('#liveDetail'); if (a && nd) { a.querySelectorAll('#liveDetail').forEach((o) => o.remove()); a.appendChild(nd); } } /* Sound Check A on the Configure page */
    const fb = host.querySelector('.liverow .fxbtns');
    for (const d of SLOTS) {
      const fx = document.createElement('button'); fx.type = 'button'; fx.className = 'fxbtn livefx'; fx.dataset.slot = d.key; fx.textContent = d.tab;
      fx.title = `Send the live input into Microcosm box ${d.tab} (${d.name}). Click again to remove it.`;
      fx.addEventListener('click', () => { L[d.key] = !L[d.key]; keepLive(); liveRoute(); }); fb.appendChild(fx);
    }
    $('#liveOn').addEventListener('click', () => { if (live.starting) return; if (!live.on) { liveMuted = false; liveStart(); } else { liveMuted = !liveMuted; liveRoute(); } });
    liveRoute();
    $('#liveGear').addEventListener('click', () => { showTab('plan'); });
    $('#liveCh').value = L.ch; $('#liveGain').value = L.gain; $('#liveDry').checked = L.dry; $('#liveClean').checked = L.clean;
    $('#liveGain').addEventListener('input', (e) => { L.gain = Number(e.target.value); keepLive(); liveRoute(); });
    $('#liveDry').addEventListener('change', (e) => { L.dry = e.target.checked; keepLive(); liveRoute(); });
    $('#liveClean').addEventListener('change', (e) => { L.clean = e.target.checked; keepLive(); if (live.on) liveStart(); });
    $('#liveCh').addEventListener('change', (e) => { L.ch = e.target.value; keepLive(); if (live.on) liveStart(); });
    $('#liveEnable').checked = L.enabled;
    $('#liveEnable').addEventListener('change', (e) => { L.enabled = e.target.checked; keepLive(); if (!L.enabled && (live.on || live.starting)) liveStop(); else liveRoute(); liveNote(L.enabled ? 'Live input enabled. Press UNMUTE on Perform to start it.' : 'Live input disabled.'); });
    listInputs();
    $('#liveDev').addEventListener('change', (e) => { L.dev = e.target.value; keepLive(); if (live.on) liveStart(); else listInputs(); });
    openLive(L.open); liveNote(liveMsg || 'Use headphones with the built-in microphone, or the speakers will feed back into it.', liveErr);
    listInputs(); liveRoute();
  }
  function initLiveUI() {
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', listInputs);
    setInterval(() => {
      if (!live.on) return;
      live.an.getFloatTimeDomainData(live.buf); let p = 0; for (let i = 0; i < live.buf.length; i++) p = Math.max(p, Math.abs(live.buf[i]));
      const m = $('#liveMeter'); if (m) { m.style.width = Math.min(100, Math.round(Math.sqrt(p) * 100)) + '%'; m.style.background = p > 0.9 ? '#ef5a4a' : '#5fd39a'; }
      liveRoute();
    }, 150);
  }

  // ---------------- Audio setup ----------------
  const LAT = { safe: 'playback', balanced: 'balanced', low: 'interactive' };
  function latencyKey() { let k = 'safe'; try { k = localStorage.getItem('resonance.latency') || 'safe'; } catch { /* default */ } return LAT[k] ? k : 'safe'; }
  const latencyMode = () => LAT[latencyKey()];
  { const sel = $('#audioBuf'); if (sel) { sel.value = latencyKey(); sel.addEventListener('change', () => { try { localStorage.setItem('resonance.latency', sel.value); } catch { /* not saved */ } toast('audio', 'ok', 'Audio buffer saved. Reload this page and press ON AIR to use it.', 8000); }); } }
  let hiddenSince = 0, hiddenTotal = 0;
  document.addEventListener('visibilitychange', () => { if (document.hidden) hiddenSince = Date.now(); else if (hiddenSince) { hiddenTotal += Date.now() - hiddenSince; hiddenSince = 0; } });
  setInterval(() => { /* what the browser says about its audio output: buffer size and any dropouts (Chrome) */
    const d = $('#audioDiag'); if (!d) return;
    if (!ctx) { d.textContent = 'Starts when the engine is on air.'; return; }
    const ps = ctx.playoutStats, lat = Math.round(((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000);
    d.textContent = `${ctx.state} · ${ctx.sampleRate / 1000} kHz · latency ${lat} ms` + (ps ? ` · dropouts ${ps.underrunEvents} (${Math.round(ps.underrunDuration * 1000)} ms)` : ' · dropout count not available in this browser');
  }, 2000);
  async function start() {
    /* A bigger audio buffer rides out busy moments (a pop-up, another program, the page in the background) without crackles; the cost is a little delay on the live input. Choose in Plan, Sound Check B. */
    ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: latencyMode() });
    await ctx.resume();
    ctx.addEventListener('statechange', () => { if (ctx.state !== 'running') { toast('audio', 'err', 'The audio was interrupted by the browser or system. Resuming…', 6000); ctx.resume().catch(() => {}); } });
    master = ctx.createGain(); master.gain.value = Number($('#vol').value);
    brightness = ctx.createBiquadFilter(); brightness.type = 'lowpass'; brightness.Q.value = 0.5;
    applyBrightness(Number($('#bright').value));
    const comp = compNode = ctx.createDynamicsCompressor();
    comp.threshold.value = -14; comp.ratio.value = 3; comp.attack.value = 0.02; comp.release.value = 0.3;
    analyserMaster = ctx.createAnalyser(); analyserMaster.fftSize = 2048;
    master.connect(brightness).connect(comp).connect(analyserMaster).connect(ctx.destination);
    try { /* the Microcosm effect boxes: wet-only, returned just before the compressor. A box's input is the sends of its chosen stems (see wireFx) or, when none is chosen, the master mix after the brightness filter */
      for (const d of SLOTS) {
        const m = await ResonanceMicro.create(ctx); m.setPreset(d.first);
        const ms = ctx.createGain(); ms.gain.value = 0; brightness.connect(ms); ms.connect(m.input); m.output.connect(comp);
        slots[d.key] = { def: d, micro: m, masterSend: ms, set: new Set(), names: [], muteDry: false, el: null };
      }
    } catch (e) { console.warn('Microcosm effect box unavailable', e); for (const k of Object.keys(slots)) delete slots[k]; $('#fxIdle').textContent = 'The effect box is not available in this browser.'; }

    createStemNodes();
    if (slotList().length) initMicroUI();
    initLiveUI();
    settingsSeeds(cfg.stems);
    /* With a set list, the first song is what goes live (below), so the default pack is not rendered first */
    const firstSong = typeof tonight !== 'undefined' && tonight.items[0] && tonight.items[0].ok ? tonight.items[0] : null;
    if (!firstSong) setBuffers(await loadAll());
    else setBuffers(await loadAll(cfg.tempo, cfg.stems.filter((d) => d.file))); /* the recorded stems (nature samples, gong) are loaded as always; they are not part of a fingerprint */
    stale = false; t0 = ctx.currentTime + 0.1;
    started = true; showSong();
    setTimeout(() => { if (cfg.pack && cfg.pack.settings) { settingsPads(cfg.stems); if (cfg.pack.settings.micro && slotList().length) applyKitMicro(cfg.pack.settings.micro); } settingsReady = true; }, 600);
    $('#gate').hidden = true; { const oa = $('#onAirPill'); if (oa) oa.hidden = false; }
    setInterval(clockLoop, 15);
    requestAnimationFrame(draw);
    /* Every engine start begins silent: drop whatever was left active on the server (audience taps made before the start, a previous run) */
    send({ type: 'claim' }); sendAllRolls(); send({ type: 'stopAll' }); send({ type: 'newShow' }); desired = new Set(); runStart = null; runEnded = false;
    if (cfg.pack && cfg.pack.id !== curPackId) await switchPack(); // pack changed while we were loading
    else reconcile();
    if (firstSong) { /* the first song of the set list is loaded now: from its saved audio, nothing rendered */
      try { await fpLoad(firstSong.id, { quiet: true }); tonight.ready = firstSong.id; renderTonight(); preloadItem(tonight.items[1]); }
      catch (err) { toast('tonight', 'err', `${firstSong.name} could not be loaded (${err.message}). Rendering the default pack instead.`, 9000); try { setBuffers(await loadAll()); stale = false; t0 = ctx.currentTime + 0.1; reconcile(); } catch {} }
    }
  }

  // One audio chain per stem of the current pack:
  // voices -> bus (pack gain) -> low-pass (XY x) -> xyGain (XY y) -> analyser + master
  function makeStemNodes(def) {
    const bus = ctx.createGain(); bus.gain.value = def.gain ?? 0.7;
    const filter = ctx.createBiquadFilter(); filter.type = 'lowpass'; filter.Q.value = 1.3; /* a touch of resonance so a cutoff sweep sings */ filter.frequency.value = 20000;
    const xyGain = ctx.createGain();
    const analyser = ctx.createAnalyser(); analyser.fftSize = 512;
    const dry = ctx.createGain(); /* the stem's normal path to the mix (the Microcosm panel can mute it for its source) */
    bus.connect(filter).connect(xyGain);
    xyGain.connect(analyser); xyGain.connect(dry); dry.connect(master);
    const st = { def, buffer: null, layers: [], bus, filter, xyGain, dry, analyser, voice: null, stopUntil: 0, level: 0 };
    stems.set(def.id, st); wireFx(st);
    return st;
  }
  const dropStemNodes = (st) => { for (const n of [st.bus, st.filter, st.xyGain, st.dry, ...Object.values(st.fxSends || {}), st.analyser]) { try { n.disconnect(); } catch { /* already gone */ } } };
  function createStemNodes() {
    curPackId = cfg.pack ? cfg.pack.id : null; curRev = cfg.pack ? cfg.pack.rev ?? 0 : 0;
    for (const def of cfg.stems) makeStemNodes(def);
    for (const def of cfg.stems) applyXY(def.id);
    applyFx(); /* (the Microcosm source, if any, applies to the new stems) */
  }

  // A kit went live: the server has faded out the Melodic / Rhythmic stems and replaced them. Only the stems that changed are rebuilt;
  // the others (core synth, nature samples...) keep playing, in time, throughout.
  async function swapKit(prev) {
    while (switching) await sleep(100);
    switching = true;
    try {
      const was = new Map(prev.stems.map((d) => [d.id, JSON.stringify(d)]));
      const partners = (c) => (c.stems.some((x) => x.synth === 'mbass') ? 'b' : '') + (c.stems.some((x) => x.synth === 'sub') ? 's' : '');
      const sharing = partners(prev) !== partners(cfg); /* a Bass or Sub came or went: the other renders again, as they share the low register */
      const fresh = cfg.stems.filter((d) => was.get(d.id) !== JSON.stringify(d) || (sharing && (d.synth === 'mbass' || d.synth === 'sub')));
      const gone = prev.stems.filter((d) => !cfg.stems.some((x) => x.id === d.id) || fresh.some((x) => x.id === d.id));
      settingsReady = false; clearTimeout(settingsTimer);
      for (const d of gone) { delete keptXY[d.id]; varSeed.delete(d.id); const st = stems.get(d.id); if (st) { if (st.voice) { stopVoice(st.voice, ctx.currentTime + LEAD, st); st.voice = null; } dropStemNodes(st); stems.delete(d.id); } delete xyState[d.id]; }
      curRev = cfg.pack.rev ?? 0;
      toast('kit', 'work', `Loading ${cfg.pack.kit ? cfg.pack.kit.name : 'new sounds'}…`);
      for (const d of fresh) { if (xyState[d.id] === undefined) delete xyState[d.id]; makeStemNodes(d); }
      for (const d of fresh) applyXY(d.id);
      if (sheet) sheet.close();
      settingsSeeds(fresh);
      const defs = fresh;
      if (defs.length) setBuffers(await loadAll(cfg.tempo, defs));
      buildStemRows(); applyFx();
      settingsPads(fresh);
      const sm = cfg.pack.settings && cfg.pack.settings.micro, m = sm || (cfg.pack.kit && cfg.pack.kit.micro); if (m) applyKitMicro(m);
      toast('kit', 'ok', `✓ ${cfg.pack.kit ? cfg.pack.kit.name : 'Sounds'} is live`);
      try { if ($('#kitBody') && $('#mkSave')) loadKits(); } catch { /* the panel shows its own error */ } /* the Step II panel follows the kit that just loaded */
    } catch (err) {
      console.error('kit swap failed', err);
      toast('kit', 'err', `Could not load ${cfg.pack.kit ? cfg.pack.kit.name : 'the sounds'}: ${err && err.message || err}. Reload this page (Cmd+Shift+R) and restart the server.`);
      try { buildStemRows(); applyFx(); } catch (e) {}
    } finally { switching = false; settingsReady = true; }
    reconcile(); renderRows(); kitBar();
  }

  // Switch to the pack in `cfg`: fade out whatever is playing, load the new stems, restart the bar count.
  async function switchPack() {
    if (switching) return; // the running switch re-checks cfg.pack when it finishes
    switching = true;
    try {
      while (cfg.pack && cfg.pack.id !== curPackId) {
        $('#packStatus').textContent = `Switching to ${cfg.pack.name}…`; toast('pack', 'work', `Switching to ${cfg.pack.name}: fading out, then loading…`);
        let wait = 0;
        for (const st of stems.values()) if (st.voice) wait = Math.max(wait, fadeOut(st));
        stopAllNow();
        if (wait) await sleep((wait + 0.15) * 1000);
        for (const st of stems.values()) for (const n of [st.bus, st.filter, st.xyGain, st.dry, ...Object.values(st.fxSends || {}), st.analyser]) { try { n.disconnect(); } catch { /* already gone */ } }
        stems.clear();
        key = custom ? key : (cfg.key || 'D'); seed = cfg.seed ?? 1; $('#key').value = key;
        createStemNodes();
        setBuffers(await loadAll());
        stale = false; t0 = ctx.currentTime + 0.1; lastBeat = -1; lastPlayingSent = '';
      }
    } finally { switching = false; }
    reconcile(); renderRows();
    toast('pack', 'ok', `✓ Pack loaded: ${cfg.pack ? cfg.pack.name : ''}`);
  }

  /* ---- Explicit action feedback: every management control reports working / done / error ---- */
  const toastTimers = {};
  function toast(key, kind, text, ttl) {
    let box = $('#toasts'), el = box.querySelector(`[data-k="${key}"]`);
    if (!el) { el = document.createElement('div'); el.dataset.k = key; el.innerHTML = '<i></i><span></span>'; box.appendChild(el); }
    el.className = 'toast ' + kind; el.lastChild.textContent = text;
    clearTimeout(toastTimers[key]);
    const life = ttl ?? (kind === 'work' ? 0 : kind === 'ok' ? 4500 : 9000); /* working stays until replaced; errors linger */
    if (life) toastTimers[key] = setTimeout(() => el.remove(), life);
    while (box.children.length > 4) box.firstChild.remove();
  }
  function btnState(btn, label, kind) { /* inline state on the button itself */
    if (!btn || btn.tagName === 'SELECT') return;
    if (btn.dataset.orig === undefined) btn.dataset.orig = btn.textContent;
    btn.textContent = label; btn.classList.toggle('busy', kind === 'work'); btn.classList.toggle('done', kind === 'ok');
    clearTimeout(btn._t);
    if (kind !== 'work') btn._t = setTimeout(() => { btn.textContent = btn.dataset.orig; btn.classList.remove('done'); }, 2500);
  }
  let progressHook = null;
  /* The one-shot recordings of a 'beats' stem (hand drums etc.): fetched and decoded once, shared by every stem and render. -> { voice name: [AudioBuffer...] } */
  const sampleCache = new Map();
  const oneShot = (url) => { if (!sampleCache.has(url)) sampleCache.set(url, fetch(url, { cache: 'force-cache' }).then((r) => { if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`); return r.arrayBuffer(); }).then((ab) => ctx.decodeAudioData(ab))); return sampleCache.get(url); };
  async function loadVoices(def) {
    const out = {};
    for (const [name, urls] of Object.entries(def.voiceUrls || {})) out[name] = await Promise.all(urls.map(oneShot));
    return out;
  }
  /* Drum grooves (grooves/<set>.json, cut in the Groove maker): the set's grooves plus the decoded pad for each drum voice of the chosen kit */
  let grooveKitList = null;
  async function grooveData(def) {
    const r = await fetch('/api/grooves/' + encodeURIComponent(def.groove), { cache: 'no-store' }); if (!r.ok) throw new Error(`groove set "${def.groove}": HTTP ${r.status}`);
    const set = await r.json(); if (!grooveKitList) { try { grooveKitList = (await (await fetch('/api/drumkits', { cache: 'no-store' })).json()).kits || []; } catch { grooveKitList = []; } }
    const kitId = def.kit || set.kit.id, kit = grooveKitList.find((k) => k.id === kitId); if (!kit) throw new Error(`drum kit "${kitId}" not found`);
    const voices = [...new Set(set.grooves.flatMap((g) => g.ev.map((x) => x[1])))], samples = {};
    for (const v of voices) {
      const own = kitId === set.kit.id && set.kit.pads && set.kit.pads[v] ? kit.pads.find((p) => p.file === set.kit.pads[v]) : null, pad = own || window.DrumMap.padFor(kit, v);
      if (pad) samples[v] = [await oneShot('/drumkits/' + kit.id + '/' + encodeURIComponent(pad.file))];
    }
    return { groove: { bars: set.bars, bpm: set.bpm, name: set.name, list: set.grooves.map((g) => g.ev) }, samples };
  }
  async function loadAll(tempo = cfg.tempo, defs = cfg.stems) {
    rendering = true;
    let done = 0;
    const progress = () => {
      const t = `Preparing ${cfg.pack ? cfg.pack.name : 'stems'}… ${done}/${defs.length}`;
      $('#progress').textContent = t;
      if (started) $('#packStatus').textContent = t;
    };
    progress();
    const buffers = await Promise.all(defs.map(async (def) => {
      let buf;
      try {
        if (def.file) {
          const res = await fetch(def.url, { cache: 'no-store' });
          if (!res.ok) throw new Error(`${def.file}: HTTP ${res.status}`);
          buf = await ctx.decodeAudioData(await res.arrayBuffer());
        } else {
          const gd = def.synth === 'groove' ? await grooveData(def) : null, samples = gd ? gd.samples : def.synth === 'beats' ? await loadVoices(def) : undefined;
          const voiceSample = def.voice === 'sample' && def.voiceZones ? { zones: await Promise.all(def.voiceZones.map(async (z) => ({ ...z, buf: await oneShot(z.url) }))), gain: def.voiceGain, loop: def.voiceLoop, attack: def.voiceAttack, release: def.voiceRelease, feel: def.voiceFeel, range: def.voiceRange, transpose: def.voiceTranspose } : def.voice === 'sample' && def.voiceUrl ? { buf: await oneShot(def.voiceUrl), root: def.voiceRoot, gain: def.voiceGain, loop: def.voiceLoop, attack: def.voiceAttack, release: def.voiceRelease, feel: def.voiceFeel, range: def.voiceRange, transpose: def.voiceTranspose } : undefined; /* a kit's recorded voice */
          const rk = def.synth === 'groove' ? null : await renderKeyOf(def, tempo), hit = rk && fp.cache.get(rk); /* (a groove set can be saved again under the same name, so its stems are never taken from the cache) */
          if (hit) { buf = hit.buf; buf.fromFp = true; fp.hits++; }
          else {
          if (fp.active) { fp.misses++; fp.missed.push(def.id); }
          buf = await ResonanceSynth.renderStem({
            voice: def.voice, voiceSample, tpl: def.tpl, rules: def.rules, follow: !!def.follow, with: { bass: cfg.stems.some((x) => x.synth === 'mbass'), sub: cfg.stems.some((x) => x.synth === 'sub') }, samples, pattern: def.synth === 'beats' ? { voices: def.voices, tiers: def.tiers, steps: def.steps } : undefined, groove: gd ? gd.groove : undefined,
            synth: def.synth, id: def.id, sampleRate: ctx.sampleRate, tempo,
            beatsPerBar: cfg.beatsPerBar, bars: def.bars || 8, key, mode: cfg.mode, style: def.style, seed: varSeed.has(def.id) ? varSeed.get(def.id) : seed, planSeed: seed, custom: songChart(), lush, tiers: !!def.complexity,
          });
          }
          if (buf && rk) buf.rkey = rk;
        }
      } catch (e) { console.error(e); alertBanner(`Stem "${def.name}" failed to load: ${e.message}`); }
      done++; progress(); if (progressHook) progressHook(done, defs.length);
      return [def.id, buf];
    }));
    rendering = false;
    $('#progress').textContent = '';
    $('#packStatus').textContent = '';
    return buffers;
  }

  // ---------------- Clock math ----------------
  const beatLen = () => 60 / cfg.tempo;
  const barLen = () => beatLen() * cfg.beatsPerBar;
  function unitLen() {
    const b = beatLen();
    return quantize === 'bar' ? barLen() : quantize === 'half' ? b * cfg.beatsPerBar / 2 : b;
  }
  function nextBoundary(unit = unitLen()) {
    const now = ctx.currentTime;
    if (now + LEAD < t0) return t0; /* before the song's first bar (the count-in): everything enters on bar 1 */
    const k = Math.floor((now + LEAD - t0) / unit) + 1;
    return t0 + k * unit;
  }
  function loopLen(st) {
    if (st.def.file && tempoOverride) return st.buffer.duration; /* recorded loops keep their own length */
    if (!st.def.file) return st.buffer.duration; /* a generated stem loops over its whole buffer: its length is the chart's (a 32-bar chart must not be cut to the pack's 8 bars: that jumped the waveform at bars 9, 17, 25 and 1) and its seam is made to be sample-exact */
    const want = (st.def.bars || 8) * barLen();
    return Math.min(want, st.buffer.duration);
  }

  // ---------------- Voices ----------------
  // Fade times: per-stem override -> engine slider -> config.json (fadeIn/fadeOut, legacy "fade").
  let fadeInSec = null, fadeOutSec = null;
  const fadeIn = (st) => Math.max(0.01, st.def.fadeIn ?? fadeInSec ?? cfg.fadeIn ?? cfg.fade ?? 4);
  const fadeOut = (st) => Math.max(0.01, st.def.fadeOut ?? fadeOutSec ?? cfg.fadeOut ?? cfg.fade ?? 4);

  // S-shaped curve from silence to full level (gentle start, gentle landing).
  const FADE_IN_CURVE = (() => { const n = 256, c = new Float32Array(n); for (let i = 0; i < n; i++) { const x = i / (n - 1); c[i] = Math.pow(Math.sin(x * Math.PI / 2), 2); } return c; })();

  // Each voice: source -> fadeIn gain -> fadeOut gain -> stem bus.
  // Two separate gains so a stop during a fade-in never jumps: the fade-out simply multiplies on top.
  function startVoice(st, when, o = {}) {
    if (st.def.oneShot) { /* a strike: plays once from its start (not looped, not phase-aligned), the tail fades out at the end */
      /* the strike window is part of the recording, so it is measured at the tempo the file was cut at, not at the current BPM: at a slower BPM a window of N current bars ran on into the repeat of the strike (the gong rang twice, close together) */
      const nativeBar = (60 / (packTempo || cfg.tempo)) * cfg.beatsPerBar;
      const len = Math.min((st.def.playBars || 8) * nativeBar, st.buffer.duration);
      const rate = o.rate || 1, D = len / rate; /* o.rate < 1 plays the strike lower (and longer) */
      const src = ctx.createBufferSource(); src.buffer = st.buffer; src.loop = false; src.playbackRate.value = rate;
      const gIn = ctx.createGain(), gOut = ctx.createGain(), gv = ctx.createGain(); gv.gain.value = o.level ?? 1;
      gIn.gain.value = 0; gIn.gain.setValueCurveAtTime(FADE_IN_CURVE, when, fadeIn(st));
      gOut.gain.setValueAtTime(1, Math.max(when, when + D - 1.5)); gOut.gain.linearRampToValueAtTime(0, when + D);
      let tail = gOut; src.connect(gIn).connect(gOut);
      if (o.darken) { /* the ring loses its highs slowly: it darkens as it dies away */
        const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.Q.value = 0.4; lp.frequency.setValueAtTime(9000, when); lp.frequency.setTargetAtTime(1000, when + 0.5, D * 0.22);
        gOut.connect(lp); tail = lp;
      }
      tail.connect(gv); gv.connect(st.bus); if (o.send) gv.connect(o.send);
      src.start(when, 0, len);
      return { src, g: gOut, start: when, end: when + D };
    }
    const L = loopLen(st);
    const offset = (((when - t0) % L) + L) % L; // phase-aligned entry
    const src = ctx.createBufferSource();
    src.buffer = st.buffer; src.loop = true; src.loopStart = 0; src.loopEnd = L;
    const gIn = ctx.createGain(), gOut = ctx.createGain();
    gIn.gain.value = 0;
    gIn.gain.setValueCurveAtTime(FADE_IN_CURVE, when, fadeIn(st)); // always starts from silence
    src.connect(gIn).connect(gOut).connect(st.bus);
    src.start(when, offset);
    const srcs = [src], lg = [];
    (st.layers || []).forEach((lb, k) => { /* complexity layers: the same loop length and phase, each through its own gain that the pad's X axis moves */
      const ls = ctx.createBufferSource(); ls.buffer = lb; ls.loop = true; ls.loopStart = 0; ls.loopEnd = L;
      const g = ctx.createGain(); g.gain.value = layerGainNow(st, k);
      ls.connect(g).connect(gIn); ls.start(when, offset); srcs.push(ls); lg.push(g);
    });
    return { src, srcs, lg, g: gOut, start: when };
  }

  function stopVoice(v, when, st, dur) {
    const now = ctx.currentTime;
    if (v.start > now + 0.005) { // not audible yet: cancel outright
      for (const x of v.srcs || [v.src]) { try { x.stop(); } catch {} }
      return now;
    }
    const d = dur ?? (st ? fadeOut(st) : 4);
    const p = v.g.gain;
    p.setValueAtTime(1, when);
    p.linearRampToValueAtTime(0, when + d);
    for (const x of v.srcs || [v.src]) x.stop(when + d + 0.05);
    return when + d;
  }

  // Orderly exit: when several stems stop together (Stop all, end of run) they leave one stage per bar,
  // the reverse of how a piece is built: colour and nature first, then melody, rhythm, bass, pads, drone last.
  const EXIT = [/gong|stream|rain|garden|bells|shimmer/i, /melody|arp/i, /pulse|noise|texture|rhythm/i, /^sub/i, /atmos|pad/i, /drone/i];
  const exitRank = (st) => { const i = EXIT.findIndex((re) => re.test(st.def.name || '')); return i < 0 ? 1 : i; };
  function exitSpan() { /* seconds from first to last exit of the stems that are playing now */
    const r = new Set(); for (const st of stems.values()) if (st.voice) r.add(exitRank(st));
    return Math.max(0, r.size - 1) * barLen();
  }

  // Make actual playback match the desired set, on the next boundary.
  function freshen() { /* render every stem at the current tempo (once), for the first stem started after a tempo change with nothing playing */
    if (freshening) return freshening;
    freshening = (async () => {
      while (rendering || switching) await sleep(200);
      progressHook = (d, n) => toast('bpm', 'work', `Rendering at ${cfg.tempo} BPM… ${d}/${n}`);
      toast('bpm', 'work', `Rendering at ${cfg.tempo} BPM…`);
      let tempo;
      try { do { tempo = cfg.tempo; setBuffers(await loadAll(tempo)); } while (tempo !== cfg.tempo); } /* the target moved while rendering: render again */
      catch (err) { toast('bpm', 'err', `Render failed: ${err.message}`); return; }
      finally { progressHook = null; }
      stale = false; t0 = ctx.currentTime + 0.1; lastBeat = -1; if (runStart !== null) runStart = null;
      toast('bpm', 'ok', `✓ ${cfg.tempo} BPM ready`);
    })().finally(() => { freshening = null; });
    return freshening;
  }
  function reconcile() {
    if (stale) { if (desired.size) freshen().then(() => { if (!stale) reconcile(); }); return; }
    const when = nextBoundary();
    const leaving = [], sched = {};
    for (const [id, st] of stems) {
      if (!st.buffer) continue;
      const want = desired.has(id);
      if (want && !st.voice && (songOn || st.def.group === 'core')) { /* the core synth may sound before the song starts: it is the bed the song comes in on */ st.voice = startVoice(st, st.def.oneShot ? nextBoundary(barLen()) : when); /* a strike always lands on a bar line */
        if (st.roll) sched[id] = +((when - t0) / beatLen()).toFixed(3); } /* the phones' piano roll shows where the layer comes in (in beats on the same clock as the ticks) */
      else if (!want && st.voice) {
        if (st.voice.end && st.voice.end <= ctx.currentTime) { st.voice = null; st.stopUntil = 0; } /* a finished strike: nothing to fade */
        else leaving.push(st);
      }
    }
    if (Object.keys(sched).length) send({ type: 'sched', at: sched });
    const ranks = [...new Set(leaving.map(exitRank))].sort((a, b) => a - b);   /* only the stages that are actually used, one bar apart */
    for (const st of leaving) {
      const stage = leaving.length > 1 ? ranks.indexOf(exitRank(st)) : 0;
      st.stopUntil = stopVoice(st.voice, when + stage * barLen(), st); st.voice = null;
    }
  }

  // ---------------- The finale: the gong is the end-of-show signal ----------------
  // The server flags state.finale when the gong is started (by enough phones, the engine row, or HTTP). Here: three strikes on bar lines,
  // while every other stem fades out in stages (the reverse of how a piece is built: colour and nature first, melody, rhythm, bass, pads,
  // the drone last, the drone leaving as the third strike rings). The strikes are separate voices, so they overlap and ring into each other.
  let finale = null, finaleDone = false;
  const FINALE_GAPS = [3, 5], FINALE_SEMIS = [0, -2, -5], FINALE_LEVELS = [0.7, 0.85, 1], FINALE_FADE = 9, FINALE_PAUSE = 5;
  /* A dark, long hall for the gong only: noise with an exponential tail (about 8 s to fade 60 dB) whose highs die away with time. */
  function darkIR(sec = 9) {
    const sr = ctx.sampleRate, n = Math.round(sec * sr), buf = ctx.createBuffer(2, n, sr), pre = Math.round(0.03 * sr);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch); let y = 0;
      for (let i = pre; i < n; i++) { const t = (i - pre) / sr, a = 0.03 + 0.4 * Math.exp(-t / 0.8); y += a * ((Math.random() * 2 - 1) - y); d[i] = y * Math.exp(-0.863 * t); }
    }
    return buf;
  }
  function startFinale() {
    if (finale || !started || !ctx) return;
    const bl = barLen(), tBreath = nextBoundary(bl), t = tBreath + bl, voices = [], extra = [];
    const gong = [...stems.values()].find((s) => s.def.finale && s.buffer);
    const g0 = master.gain.value;
    /* a breath: the whole mix dips for the bar before the first strike, and the gong lands into that space */
    master.gain.setTargetAtTime(g0 * 0.6, tBreath, 0.4); master.gain.setTargetAtTime(g0, t - 0.08, 0.12);
    let tStrike3 = t;
    if (gong) {
      const conv = ctx.createConvolver(); conv.buffer = darkIR(); const send = ctx.createGain(), ret = ctx.createGain(); send.gain.value = 0.55; ret.gain.value = 0.7;
      send.connect(conv); conv.connect(ret); ret.connect(master); extra.push(send, conv, ret);
      const times = [t, t + FINALE_GAPS[0] * bl, t + (FINALE_GAPS[0] + FINALE_GAPS[1]) * bl];
      times.forEach((w, k) => voices.push(startVoice(gong, w, { rate: Math.pow(2, FINALE_SEMIS[k] / 12), level: FINALE_LEVELS[k], send, darken: true })));
      tStrike3 = times[2];
      gong.voice = voices[0]; voices[0].end = voices[2].end; /* shown as sounding until the last strike has rung out */
      /* a low sine boom under the last strike: the tonic two octaves down (as low as the Drone) with its octave, swelling in with the strike */
      const root = (ResonanceSynth.KEY_ROOTS[key] ?? 50), low = root - 24 >= 24 ? root - 24 : root - 12, f = 440 * Math.pow(2, (low - 69) / 12);
      const bg = ctx.createGain(); bg.gain.setValueAtTime(0, tStrike3 - 0.1); bg.gain.linearRampToValueAtTime(1, tStrike3 + 2); bg.gain.setTargetAtTime(0, tStrike3 + 3, 5);
      for (const [mul, lv] of [[1, 0.28], [2, 0.12]]) { const o = ctx.createOscillator(); o.type = 'sine'; o.frequency.value = f * mul; const og = ctx.createGain(); og.gain.value = lv; o.connect(og).connect(bg); o.start(tStrike3 - 0.1); o.stop(tStrike3 + 32); extra.push(o); }
      bg.connect(gong.bus); extra.push(bg);
    }
    let last = voices.length ? voices[2].end : t;
    const stageBars = (FINALE_GAPS[0] + FINALE_GAPS[1]) / 5; /* the Drone starts to leave as the third strike sounds */
    for (const st of stems.values()) {
      if (st === gong || !st.voice || !st.buffer) continue;
      const at = t + exitRank(st) * stageBars * bl, dur = /drone/i.test(st.def.name || '') ? FINALE_FADE * 1.6 : FINALE_FADE;
      st.stopUntil = stopVoice(st.voice, at, st, dur); st.voice = null; last = Math.max(last, st.stopUntil);
    }
    finale = { t, voices, extra, g0, end: last };
    finaleDone = false; toast('finale', 'ok', 'The gong sounds: the show is ending');
    $('#songName').hidden = true;
    const wait = Math.max(0, (last + FINALE_PAUSE - ctx.currentTime) * 1000); /* then a few seconds of silence before the end is shown */
    finale.timer = setTimeout(() => { finaleDone = true; for (const st of stems.values()) st.voice = null; const el = $('#songName'); el.textContent = 'The end'; el.hidden = false; toast('finale', 'ok', 'End of show. “Restart run counter” or “Stop all” begins a new one'); renderRows(); }, wait);
  }
  function cancelFinale() {
    if (!finale) { finaleDone = false; return; }
    clearTimeout(finale.timer);
    try { master.gain.cancelScheduledValues(ctx.currentTime); master.gain.setTargetAtTime(finale.g0, ctx.currentTime, 0.1); } catch {}
    for (const n of finale.extra || []) { try { if (n.stop) n.stop(); n.disconnect(); } catch {} }
    for (const st of stems.values()) if (st.def.finale) st.voice = null;
    for (const v of finale.voices) { try { stopVoice(v, ctx.currentTime + 0.05, null, 0.4); } catch {} }
    finale = null; finaleDone = false; showSong();
  }

  function stopAllNow() {
    if (!ctx) return;
    cancelFinale();
    for (const st of stems.values()) if (st.voice) { st.stopUntil = stopVoice(st.voice, ctx.currentTime + LEAD, st); st.voice = null; }
    songIdle();
  }

  function applyBrightness(v) {
    if (!brightness) return;
    const hz = 300 * Math.pow(2, v * 6); // 300 Hz .. 19.2 kHz
    brightness.frequency.setTargetAtTime(hz, ctx.currentTime, 0.2);
  }

  // Regenerate procedural stems (new key / seed) and swap them in on the next bar.
  async function regenerate(newTempo = cfg.tempo, what = 'New variation', btn = null, only = null) {
    if (!started) { if (/^Key/.test(what)) toast('regen', 'ok', `✓ ${what} will be used when the engine starts`); else toast('regen', 'err', `${what}: start the engine first`); return /^Key/.test(what); }
    if (rendering || switching) { toast('regen', 'err', `${what}: busy, wait for the current render to finish`); return false; }
    const bar = btn === false ? null : btn && btn.tagName !== 'SELECT' ? btn : (btn ? null : $('#regen')), orig = bar ? (bar.dataset.orig ?? bar.textContent) : '';
    $('#regen').disabled = true; $('#applyBpm').disabled = true; $('#key').disabled = true;
    btnState(bar, 'Rendering…', 'work');
    toast('regen', 'work', `${what}: rendering stems…`);
    progressHook = (d, n) => { toast('regen', 'work', `${what}: rendering stems ${d}/${n}…`); btnState(bar, `Rendering ${d}/${n}`, 'work'); };
    let results;
    if (only && (stale || newTempo !== cfg.tempo)) only = null; /* a pending tempo change has to re-render everything */
    try { results = await loadAll(newTempo, only ? [only] : undefined); }
    catch (err) { progressHook = null; toast('regen', 'err', `${what} failed: ${err.message}`); btnState(bar, orig, 'err'); $('#regen').disabled = false; $('#applyBpm').disabled = false; $('#key').disabled = false; return false; }
    progressHook = null;
    const retime = newTempo !== cfg.tempo || stale;
    stale = false;
    const when = retime && !anyVoice() ? ctx.currentTime + 0.05 : nextBoundary(barLen()); /* bar boundary on the current grid, or right now when a tempo change finds nothing playing */
    if (retime) { t0 = when; cfg.tempo = newTempo; tempoOverride = newTempo; lastBeat = -1; if (runStart !== null) runStart = when; }
    let swapped = 0;
    for (const [id, buf] of results) {
      const st = stems.get(id);
      if (!buf) continue;
      if (st.voice) { stopVoice(st.voice, when, st); setBuf(st, buf, (when - ctx.currentTime) * 1000); st.voice = startVoice(st, when); swapped++; } /* (its notes reach the phones when the new loop does) */
      else setBuf(st, buf);
    }
    if (retime) { $('#tempo').textContent = `${cfg.tempo} BPM · ${meterText()}`; }
    if (!only) send({ type: 'reseed', seed, key });
    $('#regen').disabled = false; $('#applyBpm').disabled = false; $('#key').disabled = false; $('#applyBpm').hidden = true;
    updateRunInfo();
    const wait = Math.max(0, when - ctx.currentTime);
    if (swapped && wait > 0.3) { toast('regen', 'work', `${what}: ready, swapping in at the next bar (${wait.toFixed(1)} s)…`); btnState(bar, 'Waiting for bar…', 'work'); await sleep(wait * 1000 + 100); }
    const tn = only && results[0] && results[0][1] && results[0][1].roll && results[0][1].roll.name; toast('regen', 'ok', `✓ ${what}${tn ? ' (' + tn + ')' : ''} applied` + (swapped ? ` (${swapped} playing stem${swapped > 1 ? 's' : ''} swapped)` : ' (takes effect when stems start)'));
    btnState(bar, '✓ Applied', 'ok');
    return true;
  }
  function rollViewFor(id) { /* the pad's piano roll, the same view the phones get: where the notes are now, and when a layer that was just switched on comes in */
    const st = stems.get(id), r = st && st.roll; if (!r || !started || !ctx) return null;
    const now = ctx.currentTime, bl = beatLen(), pos = songOn ? (now - t0) / bl : 0, on = desired.has(id), xy = xyState[id] || ResonanceXY.XY_DEFAULT;
    const sounding = (st.voice && st.voice.start <= now) || st.stopUntil > now;
    let mode = 'off', start = null, label = 'Off';
    if (sounding) { mode = 'playing'; label = on ? 'Playing' : 'Fading out'; }
    else if (on && st.voice && st.voice.start > now) { mode = 'waiting'; start = (st.voice.start - t0) / bl; const left = Math.max(0, start - pos); label = left < 1 ? 'Starting' : `Starts in ${Math.ceil(left)} beat${Math.ceil(left) > 1 ? 's' : ''}`; }
    if (mode === 'off' && on && !songOn) label = 'Armed: starts with the song';
    return { notes: r.notes, beats: r.beats, pos, bpb: cfg.beatsPerBar || 4, color: st.def.color || '#8fb8ff', mode, start, label, gains: st.def.complexity ? [1, ResonanceXY.layerGain(xy.x, 0), ResonanceXY.layerGain(xy.x, 1)] : [1, 0, 0] };
  }
  setInterval(() => { /* the little piano rolls in the instrument cards */
    if (document.hidden || document.body.dataset.tab !== 'perform' || !window.ResonanceRoll) return;
    document.querySelectorAll('.xy-roll-mini').forEach((cv) => {
      const row = cv.closest('.stemrow'), v = row && rollViewFor(Number(row.dataset.id));
      if (v) ResonanceRoll.draw(cv, v); else if (cv.width) cv.getContext('2d').clearRect(0, 0, cv.width, cv.height);
    });
  }, 80);
  async function varyStem(id, btn) { /* "New variation" on one instrument: only its stem is rendered again, with a seed of its own, and swapped in on the next bar */
    const def = cfg.stems.find((d) => d.id === id); if (!def || def.file) return;
    const had = varSeed.has(id), prev = varSeed.get(id);
    varSeed.set(id, 1 + Math.floor(Math.random() * 999999));
    if (!(await regenerate(cfg.tempo, `New variation: ${def.name}`, btn, def))) { if (had) varSeed.set(id, prev); else varSeed.delete(id); } else saveSettingsSoon();
  }
  function setBuf(st, buf, delayMs = 0) { /* a rendered stem with complexity carries its two extra layers on the buffer, and its notes for the phones' piano roll */
    st.buffer = buf; st.layers = buf.layers || []; st.roll = buf.roll || null;
    if (st.roll && started) { if (delayMs > 50) setTimeout(() => sendRoll(st), delayMs); else sendRoll(st); }
  }
  /* The notes of a stem go to the phones through the server (it keeps the latest for phones that join later). [start beat, length in beats, pitch, layer] */
  function sendRoll(st) { if (st.roll) send({ type: 'notes', stem: st.def.id, beats: st.roll.beats, notes: st.roll.notes }); }
  function sendAllRolls() { for (const st of stems.values()) sendRoll(st); }
  function setBuffers(results) { for (const [id, buf] of results) if (buf) setBuf(stems.get(id), buf); }

  // ---------------- The song: Start song, the count-in, and Stop all (back to bar 1) ----------------
  function songBtn() {
    const b = $('#startSong'), h = $('#songHint'); if (!b) return;
    b.textContent = precount ? 'Count-in…' : songOn ? 'Song running' : 'Start song'; b.disabled = !!precount || songOn;
    if (h) { h.hidden = songOn || !!precount; h.textContent = desired.size ? `${desired.size} instrument${desired.size > 1 ? 's' : ''} armed. Press Start song: a two-bar count-in, then they all enter on bar 1.` : 'Song not started. Switch on the instruments for bar 1, then press Start song.'; }
  }
  function songIdle() { /* Stop all finished (or a pack change): the progression stops and the next song begins again at bar 1 */
    if (!songOn && !precount) return;
    songOn = false; precount = null; lastBeat = -1; runStart = null; $('#pos').textContent = '–.–'; const p = $('#precount'); if (p) p.hidden = true; songBtn(); updateRunInfo();
  }
  function precountTick(now) { /* the four beats before bar 1 flash on screen: 1 2 3 4, then the song */
    const p = $('#precount'); if (!p || !precount) return;
    const k = Math.floor((now - (precount.t0 - precount.n * precount.bl)) / precount.bl);
    if (now >= precount.t0) { precount = null; p.hidden = true; songBtn(); return; }
    if (k < 0) { const lead = precount.t0 - precount.n * precount.bl - now; if (lead < 0.5) return; const s = Math.ceil(lead); if (precount.shown === -2 && precount.sec === s) return; precount.shown = -2; precount.sec = s; p.hidden = false; p.innerHTML = `<div class="pccue">READY<small>count-in starts in ${s} s</small></div>`; return; } /* waiting for the loop start: the count-in begins two bars before it */
    if (k >= 0 && k !== precount.shown) { precount.shown = k; p.hidden = false; p.innerHTML = `<span>${(k % (cfg.beatsPerBar || 4)) + 1}</span>`; }
  }
  let carryUnit = 0; /* the loop length of tracks carried over from the last song (see playSong) */
  async function startSong() {
    if (!started || !ctx) { toast('song', 'err', 'Start the engine first.'); return; }
    if (songOn || precount) return;
    if (rendering || switching || freshening) { toast('song', 'err', 'Still rendering: try again in a moment.'); return; }
    if (stale) { await freshen(); }
    if (tonight.ready && !tonight.current && !tonight.busy) { /* Start song with the set list's first song loaded (the engine went on air silent): that song is now the one playing. Its saved instruments come on, and the next song is loaded in the background */
      const id = tonight.ready; tonight.ready = null; tonight.current = id;
      if (tonight.heldPlay && tonight.heldPlay.id === id) { fpApplyPlay(tonight.heldPlay.play, (k) => k === 'active'); tonight.heldPlay = null; await sleep(400); } /* (the server answers with what is on) */
      renderTonight(); preloadNext();
    }
    const bl = beatLen(), nIn = 2 * (cfg.beatsPerBar || 4) /* a two-bar count-in */; let tStart = ctx.currentTime + 0.2 + nIn * bl;
    if (anyVoice() && tStart > t0) { const u = barLen(); tStart = t0 + Math.ceil((tStart - t0) / u) * u; } /* stems are already sounding (the core synth, or tracks carried over from the last song): bar 1 lands on their grid, so they stay in time. For carried tracks that is the next loop start: the count-in runs on until then. */
    carryUnit = 0;
    const nShow = Math.max(nIn, Math.round((tStart - ctx.currentTime - 0.2) / bl));
    t0 = tStart; lastBeat = -1; runStart = null; runEnded = false; songOn = true; precount = { t0: tStart, bl, n: nIn, shown: -1 }; /* the 2-bar count-in always comes last: until it begins, the screen says Ready */
    const sched = {};
    for (const [id, st] of stems) if (st.buffer && desired.has(id) && !st.voice) { st.voice = startVoice(st, tStart); if (st.roll) sched[id] = 0; }
    if (Object.keys(sched).length) send({ type: 'sched', at: sched });
    send({ type: 'newShow' }); songBtn(); toast('song', 'ok', nShow > nIn ? `✓ Ready: the song starts at the next loop start (${Math.round((tStart - ctx.currentTime) * 10) / 10} s), after a 2-bar count-in` : `✓ Song starts after a 2-bar count-in (${Math.round((tStart - ctx.currentTime) * 10) / 10} s)`);
  }

  // ---------------- Clock loop: UI + reporting ----------------
  let lastBeat = -1;
  function clockLoop() {
    const now = ctx.currentTime;
    const pos = now - t0;
    if (precount) precountTick(now);
    if (songOn && pos >= 0) {
      const beatIdx = Math.floor(pos / beatLen());
      if (beatIdx !== lastBeat) {
        lastBeat = beatIdx;
        const bpb = cfg.beatsPerBar;
        const bar = Math.floor(beatIdx / bpb) % 8 + 1, beat = (beatIdx % bpb) + 1;
        $('#pos').textContent = `${bar}.${beat}`;
        send({ type: 'tick', bar, beat, bpb, n: beatIdx, bpm: cfg.tempo }); /* n = beats since the loop start: the phones' piano roll runs on it */
        updateRunInfo();
      }
    }
    const playing = [];
    for (const [id, st] of stems) {
      const v = st.voice;
      if (v && v.end && now > v.end) { if (!v.done) { v.done = true; send({ type: 'set', stem: id, on: false }); } continue; } /* the strike has finished: free the stem for the next vote */
      if ((v && v.start <= now) || st.stopUntil > now) playing.push(id);
    }
    /* progression-run timer: starts with the first sound, fades everything out when the chosen number of runs is done */
    if (runStart === null) {
      let first = Infinity;
      for (const st of stems.values()) if (st.voice) first = Math.min(first, st.voice.start);
      if (isFinite(first)) { runStart = first; runEnded = false; }
    } else if (!runEnded && runs > 0 && !finale && !finaleDone) {
      let fo = 0; for (const st of stems.values()) if (st.voice) fo = Math.max(fo, fadeOut(st));
      if (now >= runStart + runs * cycleSec() - fo - exitSpan() - beatLen()) { runEnded = true; send({ type: 'stopAll' }); }
    }
    if (runEnded && !playing.length) { runStart = null; songIdle(); }
    if (pendingStop && !playing.length) { endStop('All stems stopped'); songIdle(); }
    const key = playing.join(',');
    if (key !== lastPlayingSent) { lastPlayingSent = key; send({ type: 'playing', playing }); renderRows(); }
  }

  // ---------------- UI ----------------
  /* Perform shows the same eleven boxes as Step II (the kit's slots), in that order. A slot with no instrument behind it is a greyed box; stems that are not a kit slot (core, nature, climax…) are hidden. */
  const KIT_BOXES = [['Chord', 'melodic'], ['Arp', 'melodic'], ['Bell', 'melodic'], ['Melody A', 'melodic'], ['Melody B', 'melodic'], ['Drum', 'rhythmic'], ['Perc 1', 'rhythmic'], ['Perc 2', 'rhythmic'], ['Bass', 'rhythmic'], ['Sampler', 'rhythmic']];
  function kitBoxOf(d, used, explicit) {
    const bySlot = { chords: 'Chord', arp: 'Arp', bell: 'Bell', melodyA: 'Melody A', melodyB: 'Melody B', bass: 'Bass' }, byT = { drum: 'Drum', perc1: 'Perc 1', perc2: 'Perc 2' };
    if (d.synth === 'sub') return null; /* there is no Sub Bass slot */
    let n = (d.group === 'melodic' && bySlot[d.slot]) || (d.group === 'rhythmic' && byT[d.tslot]) || null;
    if (!n && !explicit) {
      if (d.synth === 'arp' || d.synth === 'marp') n = 'Arp'; else if (d.synth === 'bells') n = 'Bell'; else if (d.synth === 'mbass') n = 'Bass'; else if (d.synth === 'pulse') n = 'Drum';
      else if (d.group === 'melodic' && d.synth === 'melody') n = !used.has('Melody A') ? 'Melody A' : 'Melody B';
      else if (d.group === 'rhythmic') n = ['Drum', 'Perc 1', 'Perc 2'].find((x) => !used.has(x)) || null;
    }
    return n && !used.has(n) ? n : null;
  }
  function arrangeKitBoxes() {
    const used = new Map(), rows = [...document.querySelectorAll('.stemrow[data-id]')];
    document.querySelectorAll('.stemrow.slotless').forEach((r) => r.remove());
    const defOf = (r) => cfg.stems.find((q) => q.id === Number(r.dataset.id)), left = [];
    for (const r of rows) { const d = defOf(r); if (!d || d.group === 'climax') continue; /* the Gong stays where it was */ const n = kitBoxOf(d, used, true); if (n) used.set(n, r); else left.push(r); } /* the stems that name their slot claim their box first (the kit's Arp beats a leftover pack arp) */
    for (const r of left) { const n = kitBoxOf(defOf(r), used); if (n) used.set(n, r); else r.style.display = 'none'; }
    for (const [name, group] of KIT_BOXES) {
      const host = document.querySelector(`[data-host="${group}"]`); if (!host) continue;
      let r = used.get(name);
      if (r) { const nm = r.querySelector('.name'); if (nm) nm.textContent = name; r.style.display = ''; }
      else { r = document.createElement('div'); r.className = 'stemrow slotless'; r.style.cssText = 'opacity:.35;pointer-events:none'; r.innerHTML = `<button class="stem" type="button" disabled style="--c:#888"><span class="dot"></span><span class="name">${name}</span><span class="role">Empty</span><span class="st"></span></button>`; }
      host.appendChild(r);
    }
    const nat = document.getElementById('pNatC'); if (nat) nat.style.display = 'none';
  }
  function buildStemRows() {
    document.querySelectorAll('[data-host]').forEach((h) => h.replaceChildren()); /* the rows are placed into the Perform layout below */
    const row = (s) => `
      <div class="stemrow" data-id="${s.id}" data-g="${s.group || ''}" style="--c:${s.color || '#888'}">
      <button class="stem" data-id="${s.id}" style="--c:${s.color || '#888'}">
        <span class="dot"></span>
        <span class="name">${s.name}</span>
        <span class="role">${s.voiceName || s.role || ''}${s.file ? ' · ' + s.file : ''}</span>
        <span class="st"></span>
      </button></div>`;
    const groups = cfg.groups || [];
    $('#stems').innerHTML = groups.length
      ? groups.map((g) => `<div class="ghead" title="Rules for audience phones. Your own taps here are never limited."><b>${g.name}</b><span>${(g.badges || []).join(' · ')}</span></div>${cfg.stems.filter((s) => groupOfDef(s, cfg.stems) === g.id).map(row).join('')}`).join('')
      : cfg.stems.map(row).join('');
    $('#stems').querySelectorAll('.stem').forEach((b) =>
      b.addEventListener('click', () => send({ type: 'toggle', stem: Number(b.dataset.id) })));
    $('#stems').querySelectorAll('.stemrow').forEach((row) => {
      const id = Number(row.dataset.id), def = cfg.stems.find((s) => s.id === id);
      const mini = ResonanceXY.miniButton(xyState[id], !!def.complexity);
      mini.addEventListener('click', () => sheet.open(def, xyState[id] || ResonanceXY.XY_DEFAULT, desired.has(id)));
      if (def.group === 'melodic' || def.group === 'rhythmic') { const cv = document.createElement('canvas'); cv.className = 'xy-roll-mini'; mini._rollcv = cv; } /* the card's window: the piano roll, with the pad's dot on top */
      row.appendChild(mini);
      if (!def.finale && !['nature', 'core'].includes(def.group)) { /* A / B: send this instrument into effect box A (arps, plucks) and/or B (long tones); click again to take it out */
        const wrap = document.createElement('span'); wrap.className = 'fxbtns';
        for (const d of SLOTS) {
          const fx = document.createElement('button'); fx.type = 'button'; fx.className = 'fxbtn'; fx.dataset.id = id; fx.dataset.slot = d.key; fx.textContent = d.tab;
          fx.title = `Send this instrument into Microcosm box ${d.tab} (${d.name}). Click again to remove it.`;
          fx.addEventListener('click', () => { if (slots[d.key]) toggleFxSource(slots[d.key], id); }); wrap.appendChild(fx);
        }
        row.insertBefore(wrap, mini);
      }
      if (mini._rollcv) { /* the card's bottom row: the piano roll in its own window, and the XY pad (its dot) beside it, so the two never overlap */
        const pr = document.createElement('div'); pr.className = 'padrow'; const win = document.createElement('div'); win.className = 'rollwin'; win.title = 'Tap to open the full pad';
        win.appendChild(mini._rollcv); win.addEventListener('click', () => mini.click()); row.insertBefore(pr, mini); pr.append(win, mini);
      }
    });
    mountLiveRow();
    for (const r of [...$('#stems').querySelectorAll('.stemrow[data-id]')]) { /* each instrument goes to its place on the Perform page */
      const d = cfg.stems.find((q) => q.id === Number(r.dataset.id)), h = d && document.querySelector(`[data-host="${groupOfDef(d, cfg.stems)}"]`); if (h) h.appendChild(r);
    }
    { const lr = $('#stems').querySelector('.liverow'), lh = $('#pLiveHost'); if (lr && lh) lh.appendChild(lr); }
    arrangeKitBoxes();
    fillFxSources();
    if (!sheet) sheet = ResonanceXY.createSheet({
      send,
      rollView: rollViewFor,
      onVariation: varyStem, canVary: (def) => !def.file,
      onToggle: (id) => send({ type: 'toggle', stem: id }),
      onLocal: (id, p) => { xyState[id] = { ...p }; keptXY[id] = { ...p }; applyXY(id); saveSettingsSoon(); const m = document.querySelector(`.stemrow[data-id="${id}"] .xy-mini`); if (m) m.setXY(xyState[id]); },
    });
    renderRows();
  }

  function renderRows() {
    const now = ctx ? ctx.currentTime : 0;
    document.querySelectorAll('.stem[data-id]').forEach((b) => {
      const id = Number(b.dataset.id), st = stems.get(id);
      const want = desired.has(id);
      const sounding = st && ((st.voice && st.voice.start <= now) || st.stopUntil > now);
      const pl = playsState[id];
      const label = st && st.def.finale && (finale || finaleDone) ? (finaleDone ? 'done' : 'finale') : want ? (sounding ? 'playing' : 'starting') : (sounding ? 'stopping' : (pl ? (pl.used >= pl.max ? 'spent' : `${pl.max - pl.used} left`) : ''));
      b.dataset.state = label || 'off';
      b.querySelector('.st').textContent = label;
    });
    if (sheet && sheet.stemId != null) sheet.setOn(desired.has(sheet.stemId));
  }

  /* ---- Server status: ok / restarting / down, always visible (pill + banner + drawer) ---- */
  let srvState = 'ok', srvStarted = null, bannerTimer = 0, restartNote = '', restartNoteUntil = 0;
  function setSrv(state, title, detail) {
    srvState = state;
    const pill = $('#srvPill'); pill.className = 'pill ' + state; pill.lastElementChild.textContent = title;
    const big = $('#srvBig'); big.className = state; $('#srvState').textContent = title; $('#srvDetail').textContent = (state === 'ok' && Date.now() < restartNoteUntil ? restartNote + ' · ' : '') + (detail || '');
    const bn = $('#srvBanner'); const keepGood = state === 'ok' && bn.className === 'good' && !bn.hidden; if (!keepGood) clearTimeout(bannerTimer);
    if (state === 'ok' && bn.className === 'good' && !bn.hidden) { /* keep the green "restarted" confirmation up */ }
    else if (state === 'ok') { if (!bn.hidden && bn.dataset.bad) { bn.className = 'good'; bn.textContent = 'Server is back and running'; bn.dataset.bad = ''; bannerTimer = setTimeout(() => { bn.hidden = true; }, 4000); } else bn.hidden = true; }
    else { bn.className = ''; bn.dataset.bad = '1'; bn.hidden = false; bn.textContent = state === 'restarting' ? 'Server restarting… the engine keeps playing and reconnects automatically' : 'Server not reachable. ' + (detail || 'Retrying…'); }
  }
  function setConn(ok) {
    $('#conn').className = ok ? 'ok' : 'bad'; $('#conn').textContent = ok ? 'server connected' : 'reconnecting…';
    if (srvState === 'restarting') return; /* the restart watcher decides when it's over */
    if (ok) { if (srvState !== 'ok') refreshStatus(); } else setSrv('down', 'Server offline', 'Connection lost, retrying…');
  }
  const fmtUp = (u) => u < 90 ? u + ' s' : u < 5400 ? Math.round(u / 60) + ' min' : (u / 3600).toFixed(1) + ' h';
  async function refreshStatus() {
    try {
      const s = await (await fetch('/api/status', { cache: 'no-store' })).json();
      srvStarted = s.started;
      $('#srvInfo').textContent = `${s.clients} phone${s.clients === 1 ? '' : 's'} connected` + (s.supervised ? ' · auto-restart on' : ' · run with npm start for auto-restart');
      $('#restartBtn').disabled = !s.supervised;
      if (srvState !== 'restarting') setSrv('ok', 'Server OK', `up ${fmtUp(s.uptime)} · pack ${s.pack} · ${s.node}`);
      return s;
    } catch { if (srvState !== 'restarting') setSrv('down', 'Server offline', 'Cannot reach the server, retrying…'); return null; }
  }
  /* After a restart request: show "restarting" at once, poll until the server answers with a new start time. */
  async function watchRestart(prevStarted) {
    setSrv('restarting', 'Server restarting…', 'Stopping and starting the process');
    const t0w = Date.now();
    while (Date.now() - t0w < 40000) {
      await sleep(500);
      let s = null; try { s = await (await fetch('/api/status', { cache: 'no-store' })).json(); } catch { /* still down */ }
      if (s && s.started !== prevStarted) {
        srvState = 'ok'; srvStarted = s.started; refreshStatus();
        const bn = $('#srvBanner'); bn.className = 'good'; bn.dataset.bad = ''; bn.hidden = false;
        bn.textContent = `Server restarted successfully (${Math.round((Date.now() - t0w) / 100) / 10} s)`; clearTimeout(bannerTimer); bannerTimer = setTimeout(() => { bn.hidden = true; }, 5000);
        restartNote = `Restarted OK in ${Math.round((Date.now() - t0w) / 100) / 10} s`; restartNoteUntil = Date.now() + 8000; setSrv('ok', 'Server OK', ''); refreshStatus();
        return;
      }
      $('#srvDetail').textContent = s ? 'Server answering, waiting for the new process…' : `Server is down, waiting for it to come back… ${Math.round((Date.now() - t0w) / 1000)} s`;
    }
    setSrv('down', 'Server did not come back', 'Check the terminal running npm start for an error.');
  }
  let restartArm = 0;
  $('#restartBtn').addEventListener('click', async () => {
    const b = $('#restartBtn');
    if (!restartArm) { restartArm = setTimeout(() => { restartArm = 0; b.textContent = 'Restart server'; }, 4000); b.textContent = 'Click again to restart'; return; }
    clearTimeout(restartArm); restartArm = 0; b.textContent = 'Restart server';
    const prev = srvStarted;
    try {
      const r = await fetch('/api/restart?key=' + encodeURIComponent(engineKey), { method: 'POST' });
      if (!r.ok) { setSrv('down', 'Restart refused', `HTTP ${r.status}${r.status === 401 ? ': engine key needed' : ''}`); return; }
    } catch { /* connection dropped because the server is already going down */ }
    watchRestart(prev);
  });
  setInterval(refreshStatus, 5000); refreshStatus();

  try { new MutationObserver(() => { const a = $('#alert'); $('#chNote').textContent = a && !a.hidden ? a.textContent : ''; }).observe($('#alert'), { childList: true, attributes: true, characterData: true, subtree: true }); } catch { /* no notice mirror */ }
  function alertBanner(t) { const el = $('#alert'); el.textContent = t; el.hidden = false; }

  const tmp = new Float32Array(512);
  // ---------------- Chord display: current chord + a fixed 5-bar page (4-bar phrase + next bar on deck) ----------------
  let chordTL = null, chordKey = '', chordShown = '', chordBar = -1, chordCurF = -1;
  let chordTrans = 0; /* display-only transposition in semitones: 0 = concert pitch, 2 = B♭ instruments */
  try { chordTrans = Number(localStorage.getItem('resonance.chordTrans')) === 2 ? 2 : 0; } catch {}
  $('#lushVoices').checked = lush.voices; $('#lushVerb').checked = lush.verb;
  for (const id of ['#lushVoices', '#lushVerb']) $(id).addEventListener('change', async () => {
    const prev = { ...lush }; lush = { voices: $('#lushVoices').checked, verb: $('#lushVerb').checked };
    try { localStorage.setItem('resonance.lush', JSON.stringify(lush)); } catch {}
    if (!started || !cfg) return;
    if (!(await regenerate(cfg.tempo, 'Lush ' + (lush.voices ? 'voices' : 'plain voices') + ', ' + (lush.verb ? 'new reverb' : 'old reverb'), false))) {
      lush = prev; $('#lushVoices').checked = lush.voices; $('#lushVerb').checked = lush.verb;
    }
  });
  $('#chordInst').value = String(chordTrans);
  $('#chordInst').addEventListener('change', (e) => { chordTrans = Number(e.target.value) === 2 ? 2 : 0; try { localStorage.setItem('resonance.chordTrans', chordTrans); } catch {} });

  // ---------------- Chord chart from MusicXML ----------------
  // Pick a file; its chord symbols replace the built-in progression in every generated stem (and in the chord display).
  let xmlBuf = null, xmlName = '', xmlSeq = 0;
  function xmlInfoText(c) {
    const i = c.info, kn = ResonanceSynth.KEYS[c.tonicPc] + (c.mode === 'minor' ? 'm' : '');
    const chain = c.chords.slice(0, 16).map((x) => `${ResonanceSynth.KEYS[(c.tonicPc + x.rel + 120) % 12]}${x.q}`).join(' · ') + (c.chords.length > 16 ? ' …' : '');
    return `<b>${esc(xmlName)}</b>${c.title ? ` · “${esc(c.title)}”` : ''}<br>${c.bars} bars, ${c.chords.length} chords, key ${kn} (concert). Read as ${esc(i.readAs)}.` +
      `<br>Concert: ${esc(chain)}` + (i.tempo ? `<br>The file says ♩ = ${Math.round(i.tempo)}, ${esc(i.timeSig)}. Key, meter and tempo were taken from it; change them in Time and BPM.` : '') +
      c.warnings.map((w) => `<br><span class="warn">${esc(w)}</span>`).join('');
  }
  function showSong() { const el = $('#songName'), t = custom ? (custom.title || xmlName.replace(/\.(musicxml|mxl|xml)$/i, '')) : ''; el.textContent = finaleDone ? 'The end' : t; el.hidden = !(started && (t || finaleDone)) || !!(finale && !finaleDone); } // the song being played, on the main screen
  async function applyChart(buf, name) {
    const mine = ++xmlSeq;
    toast('xml', 'work', `Reading ${name}…`);
    let chart;
    try { chart = await ResonanceXML.parse(buf, { written: $('#xmlRead').value, grain: $('#xmlGrain').value }); }
    catch (err) { toast('xml', 'err', `${name}: ${err.message}`, 9000); $('#xmlInfo').innerHTML = `<span class="warn">${esc(name)}: ${esc(err.message)}</span>`; return false; }
    if (mine !== xmlSeq) return false;
    chart.id = `${name}:${Date.now()}`;
    const prev = { custom, key, name: xmlName }; xmlName = name;
    custom = chart; key = ResonanceSynth.KEYS[chart.tonicPc]; $('#key').value = key;
    /* The file's meter and tempo are taken too (Key, Meter, Tempo all come from the file; the Time and BPM controls can still change them).
       A MusicXML tempo is quarter notes per minute; in 6/8 the engine counts eighths, so it is doubled there. */
    const ts = chart.info && chart.info.timeSig, fileTempo = chart.info && chart.info.tempo;
    const prevTime = { ...timeSel }, prevBpb = cfg.beatsPerBar, prevTempo = cfg.tempo, prevOvr = tempoOverride;
    const nextTime = { meter: ['4/4', '3/4', '6/8'].includes(ts) ? ts : prevTime.meter, feel: prevTime.feel };
    if (ts && nextTime.meter !== ts) toast('xmlmeter', 'err', `${name} is in ${ts}, which the engine does not play (4/4, 3/4 and 6/8 only). Keeping ${prevTime.meter}.`, 9000);
    let nextTempo = fileTempo ? Math.round(fileTempo * (nextTime.meter === '6/8' ? 2 : 1) * nextTime.feel) : Math.round(cfg.tempo / timeMul(prevTime) * timeMul(nextTime));
    nextTempo = Math.max(20, Math.min(240, nextTempo));
    const timeChanged = nextTime.meter !== prevTime.meter || nextTempo !== cfg.tempo;
    const undoTime = () => { timeSel = prevTime; cfg.beatsPerBar = prevBpb; cfg.tempo = prevTempo; tempoOverride = prevOvr; $('#meter').value = prevTime.meter; $('#bpm').value = prevTempo; showBpm(); $('#tempo').textContent = `${prevTempo} BPM · ${meterText()}`; };
    const applyTimeNow = () => { timeSel = nextTime; cfg.beatsPerBar = timeBpb(nextTime); cfg.tempo = nextTempo; tempoOverride = nextTempo; lastBeat = -1; $('#meter').value = nextTime.meter; $('#bpm').value = nextTempo; showBpm(); $('#tempo').textContent = `${nextTempo} BPM · ${meterText()}`; };
    const label = `Chord chart ${chart.title || name}`;
    if (!started) { if (timeChanged) applyTimeNow(); toast('xml', 'ok', `✓ ${name} loaded: ${chart.bars} bars, ${nextTime.meter}, ${nextTempo} BPM. It will be used when the engine starts`); }
    else {
      if (timeChanged) { timeSel = nextTime; cfg.beatsPerBar = timeBpb(nextTime); stale = true; }
      if (!(await regenerate(nextTempo, label, false))) { custom = prev.custom; key = prev.key; xmlName = prev.name; $('#key').value = key; if (timeChanged) undoTime(); toast('xml', 'err', `${name} could not be applied`); return false; }
      if (timeChanged) { $('#meter').value = nextTime.meter; $('#bpm').value = nextTempo; showBpm(); $('#tempo').textContent = `${nextTempo} BPM · ${meterText()}`; updateRunInfo(); }
    }
    $('#xmlInfo').innerHTML = xmlInfoText(chart); updateRunInfo(); showSong(); syncChartButtons();
    toast('xml', 'ok', `✓ ${name}: ${chart.bars} bars, ${chart.chords.length} chords, key ${key}`);
    return true;
  }
  $('#xmlPick').addEventListener('click', () => $('#xmlFile').click());
  $('#xmlFile').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0]; e.target.value = ''; if (!f) return;
    if (f.size > 8 * 1024 * 1024) { toast('xml', 'err', `${f.name} is too large for a chord chart (over 8 MB)`); return; }
    const buf = await f.arrayBuffer(); xmlBuf = buf; await applyChart(buf, f.name);
  });
  for (const id of ['#xmlRead', '#xmlGrain']) $(id).addEventListener('change', () => { if (xmlBuf && custom) applyChart(xmlBuf, xmlName); });
  /* the button of the source in use is lit: "Built-in progression" while the built-in one is in use (also before the engine starts, where it suggests loading a file), "Choose file…" while a chart is loaded */
  const syncChartButtons = () => { $('#xmlReset').classList.toggle('lit', !custom); $('#xmlPick').classList.toggle('lit', !!custom); };
  setInterval(syncChartButtons, 300); syncChartButtons();
  $('#xmlReset').addEventListener('click', async () => {
    if (!custom) { toast('xml', 'ok', 'Already using the built-in progression. “Choose file…” loads a chord chart'); return; }
    const prev = { custom, key, name: xmlName }; custom = null; xmlBuf = null; key = (cfg && cfg.key) || 'D'; $('#key').value = key;
    if (started && !(await regenerate(cfg.tempo, 'Built-in progression', false))) { custom = prev.custom; key = prev.key; $('#key').value = key; return; }
    $('#xmlInfo').textContent = 'Using the built-in progression.'; xmlName = ''; updateRunInfo(); showSong(); syncChartButtons();
    if (!started) toast('xml', 'ok', '✓ Built-in progression will be used');
  });
  function updateChords(pos) {
    const panel = $('#chordPanel');
    const ref = cfg && cfg.stems.find((s) => s.synth);
    if (!ref) { panel.hidden = true; return; } // audio-file pack: no chord data
    const k = `${curPackId}|${key}|${cfg.mode}|${chordTrans}|${songChart().id}`;
    if (k !== chordKey) {
      chordKey = k; chordShown = ''; chordBar = -1;
      chordTL = ResonanceSynth.chordTimeline({ synth: ref.synth, bars: ref.bars || 8, key, mode: cfg.mode, transpose: chordTrans, custom: songChart() });
    }
    panel.hidden = false;
    const L = chordTL.bars, barF = ((pos / barLen()) % L + L) % L, bar = Math.floor(barF);
    const idxAt = (b) => { const x = ((b % L) + L) % L; return chordTL.chords.findIndex((c) => x >= c.start && x < c.start + c.len); };
    const curF = idxAt(barF); /* the chord sounding right now (a chart can change chords mid-bar) */
    const within = (b) => chordTL.chords.filter((c) => c.start < b + 1 && c.start + c.len > b); /* every chord that sounds in bar b */
    const label = (b) => { const w = within(((b % L) + L) % L); return { n: w.map((c) => c.name).join('  '), r: w.map((c) => c.roman).join(' ') }; };
    // Fixed page of 5 bars: the 4 bars of the current phrase + the first bar of the next phrase ("on deck").
    // The page only changes when a new phrase starts; the highlight is what moves.
    const ph = Math.floor(bar / 4), start = ph * 4, deckBar = start + 4 >= L ? 0 : start + 4;
    const cells = [0, 1, 2, 3].map((j) => (start + j < L ? start + j : null)).concat([deckBar]);
    const pageSig = `${chordKey}|${ph}`;
    if (pageSig !== chordShown) {
      chordShown = pageSig;
      $('#chordBars').innerHTML = cells.map((b, j) => {
        if (b === null) return '<div class="cb empty"></div>';
        const ch = chordTL.custom ? label(b) : { n: chordTL.chords[idxAt(b)].name, r: chordTL.chords[idxAt(b)].roman };
        const same = j > 0 && j < 4 && cells[j - 1] !== null && (chordTL.custom ? label(cells[j - 1]).n === ch.n : idxAt(cells[j - 1]) === idxAt(b));
        return `<div class="cb${same ? ' same' : ''}${j === 4 ? ' deck' : ''}" data-bar="${b}" data-ci="${idxAt(b)}"><div class="b">${j === 4 ? 'next · ' : ''}${b + 1}</div><div class="n">${ch.n}</div><div class="r">${ch.r}</div><div class="fill"></div></div>`;
      }).join('');
    }
    if (bar !== chordBar || curF !== chordCurF) { // move the highlight (cheap: class changes only)
      chordBar = bar; chordCurF = curF;
      const cur = idxAt(bar), c = chordTL.chords[curF >= 0 ? curF : cur];
      $('#cName').textContent = c.name; $('#cRoman').textContent = c.roman;
      $('#cBar').textContent = (chordTL.custom ? `bar ${bar + 1} of ${L} · phrase ${ph + 1}` : `bar ${bar - c.start + 1} of ${c.len} · loop bar ${bar + 1}/${L} · phrase ${ph + 1}`) + (chordTrans ? ` · B♭ parts, key of ${chordTL.keyName} (concert +${chordTrans})` : '');
      const els = [...document.querySelectorAll('#chordBars .cb[data-bar]')];
      const nowI = els.findIndex((el, j) => j < 4 && Number(el.dataset.bar) === bar);
      els.forEach((el, j) => {
        let run = false;
        if (j < 4 && Number(el.dataset.ci) === cur) { run = true; const st = j < nowI ? 1 : -1; for (let m = j; m !== nowI; m += st) if (Number(els[m].dataset.ci) !== cur) run = false; }
        el.classList.toggle('cur', run);
        el.classList.toggle('now', j === nowI);
        const fl = el.querySelector('.fill'); if (fl && j !== nowI) fl.style.width = '0';
      });
    }
    const f = document.querySelector('#chordBars .now .fill'); if (f) f.style.width = ((barF - bar) * 100).toFixed(1) + '%';
  }

  /* Perform header: song title, key / meter / tempo, the loaded fingerprint */
  function pHeadSync() {
    if (!cfg) return;
    const put = (sel, t) => { const e = $(sel); if (e && e.textContent !== t) e.textContent = t; };
    const txt = (id) => { const e = $(id); return e && e.selectedOptions && e.selectedOptions[0] ? e.selectedOptions[0].text : ''; };
    const title = custom ? (custom.title || String(xmlName || '').replace(/\.(musicxml|mxl|xml)$/i, '')) : (fp.active ? fp.active.name : 'Built-in progression');
    put('#pSong', title || 'RESONANCE');
    put('#pMeta', `Key ${txt('#key')} · ${txt('#meter')} · ${Math.round(cfg.tempo)} BPM · ${chordTrans ? 'B♭ parts' : 'concert pitch'}`);
    put('#pFp', fp.active ? `Fingerprint: ${fp.active.name}${fp.active.mood ? ' · ' + fp.active.mood : ''}` : 'Fingerprint: none loaded');
    const tp = cfg.pack && cfg.pack.tpl;
    put('#pTplM', tp ? `Template: ${tp.melodic}. Tap an instrument to open its full XY pad.` : 'Tap an instrument to open its full XY pad.');
    put('#pTplR', tp ? `Template: ${tp.rhythmic}` : '');
    put('#pLiveLine', live && live.on ? 'Live input on' : 'Line in');
  }
  setInterval(() => { if (!document.hidden) pHeadSync(); }, 600);

  /* Chords tab: the whole progression, four bars to a row, the bar that is sounding lit, with the beat. */
  let chBuilt = '', chBar = -1, chBeat = -1, onAirAt = 0;
  function updateChordsTab() {
    if (document.body.dataset.tab !== 'chords') return;
    const grid = $('#chGrid');
    if (!chordTL || !ctx) { grid.innerHTML = '<div class="bn" style="grid-column:1/-1">Press ON AIR on the Perform tab to see the chart.</div>'; chBuilt = ''; return; }
    if (!onAirAt) onAirAt = Date.now();
    const L = chordTL.bars, bpb = cfg.beatsPerBar || 4, pos = ctx.currentTime - t0, barF = pos >= 0 ? ((pos / barLen()) % L + L) % L : -1, bar = barF >= 0 ? Math.floor(barF) : -1, beat = barF >= 0 ? Math.floor((barF - bar) * bpb) : -1;
    const within = (b) => chordTL.chords.filter((c) => c.start < b + 1 && c.start + c.len > b);
    if (chBuilt !== chordKey) {
      chBuilt = chordKey; chBar = -2;
      grid.innerHTML = Array.from({ length: L }, (_, b) => { const w = within(b), two = w.length > 1; return `<div class="chc${two ? ' two' : ''}" data-b="${b}"><div class="bn">${b + 1}</div><div class="nm">${w.map((c) => c.name).join('<i>·</i>')}</div><div class="dots">${Array.from({ length: bpb }, () => '<span></span>').join('')}</div></div>`; }).join('');
      const title = custom ? (custom.title || xmlName.replace(/\.(musicxml|mxl|xml)$/i, '')) : ((tonight && tonight.items && tonight.items.find((x) => x.id === tonight.current) || {}).name || 'Built-in progression');
      $('#chTitle').textContent = title;
      $('#chInfo').textContent = `Key ${chordTL.keyName || key} · ${(timeSel && timeSel.meter) || '4/4'} · ${cfg.tempo} BPM · ${L} bars, repeats until the gong`;
    }
    if (bar !== chBar || beat !== chBeat) {
      chBar = bar; chBeat = beat;
      grid.querySelectorAll('.chc').forEach((el) => { const on = Number(el.dataset.b) === bar; el.classList.toggle('now', on); el.querySelectorAll('.dots span').forEach((d, k) => d.classList.toggle('on', on && k === beat)); });
    }
    const mm = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`, up = (Date.now() - onAirAt) / 1000;
    $('#chClock').innerHTML = `<span>Song ${pos >= 0 ? mm(pos) : '--:--'}</span><i>Engine up ${Math.floor(up / 3600)}:${mm(up % 3600)}</i>`;
    const items = (tonight && tonight.items) || [], i = items.findIndex((x) => x.id === tonight.current), nx = i >= 0 ? items[i + 1] : null;
    $('#chNext').textContent = nx ? `Next: ${nx.name}, after the fade-out and a 2-bar count-in.` : i >= 0 ? 'This is the last song in the set list.' : '';
  }
  setInterval(() => { if (!document.hidden) updateChordsTab(); }, 100);

  function draw() { /* (the background ring picture is gone: this keeps the chord display and the instrument levels for the mixer meters) */
    requestAnimationFrame(draw);
    const now = ctx.currentTime, pos = songOn ? now - t0 : 0; /* before Start song (and after Stop all) the chord display waits at bar 1 */
    if (pos >= 0 && !switching) updateChords(pos);
    { /* the beat inside the bar: one circle per beat under the chord that is sounding */
      const bpb = cfg.beatsPerBar, bi = Math.floor((((pos / barLen()) % 1) + 1) % 1 * bpb), nowEl = document.querySelector('#chordBars .cb.now');
      document.querySelectorAll('#chordBars .bd').forEach((d) => { if (d.parentNode !== nowEl) d.remove(); });
      if (nowEl) {
        let d = nowEl.querySelector('.bd');
        if (!d || d.children.length !== bpb) { if (d) d.remove(); d = document.createElement('div'); d.className = 'bd'; d.innerHTML = '<i></i>'.repeat(bpb); nowEl.appendChild(d); }
        for (let k = 0; k < bpb; k++) d.children[k].classList.toggle('on', k === bi);
      }
    }
    for (const st of stems.values()) {
      st.analyser.getFloatTimeDomainData(tmp);
      let sum = 0; for (let k = 0; k < tmp.length; k++) sum += tmp[k] * tmp[k];
      const rms = Math.sqrt(sum / tmp.length);
      st.level += (Math.min(1, rms * 6) - st.level) * 0.15;
    }
  }

  // ---------------- Pack browser ----------------
  const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtSize = (b) => (b ? (b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB') : 'no files');
  let packData = null;

  function openPacks() { showTab('samples'); }
  function closePacks() { showTab('explore'); }

  async function loadPackList() {
    try {
      const res = await fetch('/api/packs', { cache: 'no-store' }); // the server re-scans packs/ on every request
      packData = await res.json();
      renderPackList();
    } catch (e) { $('#packList').innerHTML = `<p class="muted">Couldn't load the pack list: ${esc(e.message)}</p>`; }
  }

  function renderPackList() {
    const cur = cfg && cfg.pack ? cfg.pack.id : packData.active;
    $('#packList').innerHTML = packData.packs.map((p) => {
      const isActive = p.id === cur;
      const notes = [...p.skipped.map((x) => `✗ ${x.name}: ${x.reason}`), ...p.warnings.map((w) => `⚠ ${w}`)];
      const src = /^https?:\/\//.test(p.source) ? ` · <a href="${esc(p.source)}" target="_blank" rel="noopener">source</a>` : '';
      const credits = p.credits.length ? `<details><summary>Credits</summary><ul>${p.credits.map((c) => `<li>${esc(c)}</li>`).join('')}</ul></details>` : '';
      return `<article class="pack${isActive ? ' active' : ''}${p.playable ? '' : ' off'}">
        <header><b>${esc(p.name)}</b>${isActive ? '<span class="badge on">Active</span>' : ''}</header>
        ${p.description ? `<p class="pd">${esc(p.description)}</p>` : ''}
        <div class="badges">
          <span class="badge">${p.tempo} BPM · ${p.beatsPerBar}/4</span>
          <span class="badge">${p.key ? 'Key ' + esc(p.key) + (p.mode === 'major' ? ' major' : ' minor') : 'Key-agnostic'}</span>
          <span class="badge">${p.stems.length} stem${p.stems.length === 1 ? '' : 's'}</span>
          ${p.sizeBytes ? `<span class="badge">${fmtSize(p.sizeBytes)}</span>` : ''}
          ${p.tags.map((t) => `<span class="badge tag">${esc(t)}</span>`).join('')}${p.auto ? '<span class="badge tag">auto-detected</span>' : ''}
        </div>
        <div class="chips">${p.stems.map((x) => `<span class="chip" style="--c:${esc(x.color)}" title="${esc(x.role)} · ${x.bars} bars · ${x.kind === 'file' ? 'audio file' : 'generated'}">${esc(x.name)}</span>`).join('')}</div>
        ${p.groups && p.groups.length ? `<div class="groups">${p.groups.map((g) => `<div class="grule"><b>${esc(g.name)}</b> <span>${p.stems.filter((x) => x.group === g.id).map((x) => esc(x.name)).join(', ')}</span><div>${g.badges.length ? g.badges.map((b) => `<span class="badge tag">${esc(b)}</span>`).join('') : '<span class="badge tag">no limits</span>'}</div></div>`).join('')}</div>` : ''}
        ${notes.length ? `<ul class="notes">${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
        <footer>
          <span class="lic">${esc(p.license)}${src}${credits}</span>
          <button class="use" data-use="${esc(p.id)}" data-reload="${isActive ? 1 : 0}" ${p.playable ? '' : 'disabled'}>${!p.playable ? 'Unavailable' : isActive ? 'Reload' : 'Use this pack'}</button>
        </footer>
      </article>`;
    }).join('') || '<p class="muted">No packs found. Add a folder to packs/.</p>';
    $('#packList').querySelectorAll('.use').forEach((b) => b.addEventListener('click', () => {
      send({ type: 'pack', id: b.dataset.use, reload: b.dataset.reload === '1' });
      closePacks();
    }));
  }

  // ---------------- Kits ----------------
  let kitData = null;
  const kitNameOf = (id, role) => { const r = kitData && kitData.roles[role]; const x = r && r.sets.find((q) => q.id === id); return x ? x.name : (id || 'pack default'); };
  function kitBar() { /* the button in the effect column: the live kit's name, and a pulse while a swap is waiting */
    const b = $('#kitBtn'); if (!b) return;
    const k = cfg && cfg.pack && cfg.pack.kit;
    b.textContent = kitPendingNow ? 'Changing…' : k ? 'Favorite: ' + k.name : 'Kit · Templates…'; b.classList.toggle('busy', !!kitPendingNow);
    const t = $('#kitTpl'), tp = cfg && cfg.pack && cfg.pack.tpl; /* the live templates, under the picker */
    if (t) { if (tp) { t.hidden = false; t.innerHTML = `<span>Melodic: <b>${esc(tp.melodic)}</b></span> · <span>Rhythmic: <b>${esc(tp.rhythmic)}</b></span>`; t.title = tp.custom ? 'The templates loaded with Kit · Templates' : 'The live pack plays its own stems'; } else t.hidden = true; }
  }
  let kitPendingNow = null;
  const MOCK_SLOTS = [["Chord", "Warm pad", "Mixolydian", "60%", "m"], ["Arp", "Cimbalon", "Circle of 4ths", "70%", "m"], ["Bell", "Glass bells", "Pentatonic", "80%", "m"], ["Melody A", "Lotusland", "Jazz licks", "90%", "m"], ["Melody B", "303 bass", "Pentatonic", "70%", "m"], ["Drum", "Breakbeat kit", "Funk drum", "90%", "r"], ["Perc 1", "Darbuka", "Darbuka", "80%", "r"], ["Perc 2", "Congas", "Latin drum", "80%", "r"], ["Bass", "Funky bass", "Funk bass", "90%", "r"], ["Sampler", "Rain loop 84 BPM", "Tempo-fit loop", "70%", "r"]]; /* Step II is a copy of the design mockup: nothing here is wired yet */
  let drumKits = [];
  const DRUM_SLOTS = { 'Drum': 0, 'Perc 1': 1, 'Perc 2': 2 }; /* the slots whose Sound menu lists the hip-hop drum kits (the SoundFont kits cut with tools/sf2-drumkit.js) */
  let drumCtx = null; const drumBufs = new Map();
  async function previewDrums(kit) { /* listen to a drum kit: kick, hat, snare, hat, twice */
    if (!kit || !kit.pads.length) return;
    const c = drumCtx || (drumCtx = new (window.AudioContext || window.webkitAudioContext)()); if (c.state === 'suspended') c.resume();
    const pick = (re, i) => kit.pads.find((p) => re.test(p.name)) || kit.pads[Math.min(i, kit.pads.length - 1)];
    const K = pick(/kick|kik|808/i, 1), S = pick(/snr|snare/i, 4), H = pick(/hat/i, 8), seq = [K, H, S, H, K, K, S, H];
    const buf = async (p) => { const k = kit.id + '/' + p.file; if (!drumBufs.has(k)) drumBufs.set(k, await c.decodeAudioData(await (await fetch('/drumkits/' + kit.id + '/' + encodeURIComponent(p.file))).arrayBuffer())); return drumBufs.get(k); };
    const bufs = await Promise.all(seq.map(buf)); let t = c.currentTime + 0.05;
    bufs.forEach((b, i) => { const s = c.createBufferSource(), g = c.createGain(); s.buffer = b; g.gain.value = 0.9; s.connect(g); g.connect(c.destination); s.start(t + i * 0.26); });
  }
  const ROW_KEY = { 'Chord': 'chords', 'Arp': 'arp', 'Bell': 'bell', 'Melody A': 'melodyA', 'Melody B': 'melodyB', 'Bass': 'bass', 'Drum': 'drum', 'Perc 1': 'perc1', 'Perc 2': 'perc2' };
  async function loadKits() {
    const b = $('#kitBody'); if (!b) return;
    try { drumKits = (await (await fetch('/api/drumkits', { cache: 'no-store' })).json()).kits || []; } catch { drumKits = []; }
    try { kitData = await (await fetch('/api/kits', { cache: 'no-store' })).json(); } catch { kitData = null; }
    let grooveSets = []; try { grooveSets = (await (await fetch('/api/grooves', { cache: 'no-store' })).json()).grooves || []; } catch { grooveSets = []; } /* the sets cut in the Groove maker */
    const gParse = (v) => { const m = /^groove:([a-z0-9-]+)(?:@([a-z0-9-]+))?$/.exec(v || ''); return m ? { set: m[1], kit: m[2] || (grooveSets.find((x) => x.name === m[1]) || {}).kit || '' } : null; };
    const d = kitData || { slots: [], voiceLib: [], tslots: [], current: {} }, cur = d.current || {}, picks = cur.picks || {}, lib = d.voiceLib || [];
    const mixSel = { ...(cur.mix || {}) }, tmixSel = { ...(cur.tmix || {}) };
    const slotOf = (k) => (d.slots || []).find((x) => x.id === k), tslotOf = (k) => (d.tslots || []).find((x) => x.id === k);
    const soundSel = (n, k) => {
      const sl = slotOf(k); if (!sl) return null;
      const synth = sl.voices.filter((v) => v.id !== 'sample').map((v) => `<option value="synth:${esc(v.id)}" ${mixSel[k] === 'synth:' + v.id ? 'selected' : ''}>${esc(v.name)} (synth)</option>`).join('');
      const cats = [...new Set(lib.map((v) => v.cat || 'Other'))];
      const rec = cats.map((c) => `<optgroup label="${esc(c)}">${lib.filter((v) => (v.cat || 'Other') === c).map((v) => `<option value="${esc(v.key)}" ${mixSel[k] === v.key ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</optgroup>`).join('');
      return `<select class="c2 mkdd" data-mixslot="${esc(k)}" aria-label="Sound for ${esc(n)}"><option value="">Kit's own</option><optgroup label="Built-in synth">${synth}</optgroup>${rec}</select>`;
    };
    const tplSel = (n, k, fallback) => {
      const t = tslotOf(k), perc = k === 'perc1' || k === 'perc2';
      if (!t || !t.choices.length) return `<span class="c3 mkdd tpl dim"><span>${esc(fallback)}</span><span class="dd">▾</span></span>`;
      const cur2 = tmixSel[k] || (perc ? 'none' : ''), gp = gParse(cur2);
      const grooves = grooveSets.length ? `<optgroup label="Grooves from MIDI">${grooveSets.map((g) => `<option value="groove:${esc(g.name)}" ${gp && gp.set === g.name ? 'selected' : ''}>${esc(g.name)} (${g.count} × ${g.bars} bars${g.style ? ' · ' + esc(g.style) : ''})</option>`).join('')}</optgroup>` : '';
      return `<select class="c3 mkdd tpl" data-tslot="${esc(k)}" aria-label="Template for ${esc(n)}"><option value="${perc ? 'none' : ''}" ${cur2 === (perc ? 'none' : '') ? 'selected' : ''}>${perc ? 'None' : "Pack's own"}</option>${t.choices.map((c) => `<option value="${esc(c.ref)}" ${c.ok ? '' : 'disabled'} ${cur2 === c.ref ? 'selected' : ''}>${esc(c.name)}${c.ok ? '' : ' — ' + esc(c.reason)}</option>`).join('')}${k === 'drum' || perc ? grooves : ''}</select>`;
    };
    const rows = MOCK_SLOTS.map(([n, s, t, c, g]) => {
      const k = ROW_KEY[n];
      const snd = n in DRUM_SLOTS ? `<select class="c2 mkdd" data-slot="${esc(n)}" aria-label="Sound for ${esc(n)}"><option value="">${n === 'Drum' ? 'Original drum (built-in)' : 'Original percussion'}</option>${drumKits.map((kk) => { const gp = gParse(tmixSel[k]); return `<option value="${esc(kk.id)}" ${gp && gp.kit === kk.id ? 'selected' : ''}>${esc(kk.name)}</option>`; }).join('')}</select>` : (k && soundSel(n, k)) || `<span class="c2 mkdd dim"><span>${esc(s)}</span><span class="dd">▾</span></span>`;
      const tpl = (k && tplSel(n, k, t)) || `<span class="c3 mkdd tpl dim"><span>${esc(t)}</span><span class="dd">▾</span></span>`;
      return `<div class="mkrow"><span class="c1 ${g === 'm' ? 'mel' : 'rhy'}">${esc(n)}</span>${snd}${tpl}<span class="c5"><button type="button" data-preview="${esc(n)}" title="Listen to the combined result of this slot">Preview</button><button type="button" aria-label="Remove slot" class="x">✕</button></span></div>`;
    }).join('');
    b.innerHTML = `<div class="mkkit" style="gap:8px;flex-wrap:wrap;align-items:center"><span>Kit: <b>${esc((cfg && cfg.pack && cfg.pack.kit && cfg.pack.kit.name) || 'Custom sounds')}</b> <em id="mkDirty" hidden>· changed since saved</em></span>
        <span style="display:flex;gap:6px;flex-wrap:wrap;align-items:center"><select id="mkLoadSel" aria-label="Saved kits" style="max-width:180px"><option value="">Saved kits…</option>${(d.kits || []).map((k) => `<option value="${esc(k.id)}" ${cur.kit === k.id ? 'selected' : ''}>${esc(k.name)}</option>`).join('')}</select><button type="button" id="mkLoad">Load</button><button type="button" id="mkRemove" title="Delete the saved kit chosen on the left">Remove</button>
        <input id="mkNameIn" type="text" maxlength="60" placeholder="Kit name" value="${esc((cfg && cfg.pack && cfg.pack.kit && cfg.pack.kit.id && cfg.pack.kit.name) || '')}" style="width:140px"><button type="button" id="mkSave">Save as</button></span></div>
      <div class="mkhead"><span class="c1">Slot</span><span class="c2">Sound (any type in any slot)</span><span class="c3">Template</span><span class="c5"></span></div>
      ${rows}
      <div class="mkadd"><button type="button">+ Add slot</button><span>Any sound in any slot, then its template. Changes apply to the music while it plays.</span></div>`;
    let timer = 0;
    const ensure = () => {
      if (!picks.melodic) { const need = ['chords', 'bass', 'arp', 'bell', 'melodyA', 'melodyB'], full = ((d.roles && d.roles.melodic.sets) || []).find((x) => x.ok && need.every((q) => x.stems.some((st) => st.slot === q))); picks.melodic = full ? full.id : 'melodic-synth'; } /* a set with all five melodic slots, so every row can take a voice */ if (!picks.rhythmic) picks.rhythmic = 'rhythmic-synth'; /* a kit needs a template set for each group: the synth sets when none is chosen */
    };
    const dirty = () => { const el = $('#mkDirty'); if (el) el.hidden = false; };
    const apply = () => { dirty(); clearTimeout(timer); timer = setTimeout(() => {
      const m = {}, t = {}; for (const [k, v] of Object.entries(mixSel)) if (v) m[k] = v; for (const [k, v] of Object.entries(tmixSel)) if (v) t[k] = v;
      ensure();
      send({ type: 'kit', kit: picks.kit || null, melodic: picks.melodic, rhythmic: picks.rhythmic, mix: m, tmix: t, hot: true, name: 'Custom sounds' });
      toast('kit', 'work', 'Changing sounds: the music keeps playing where it can; the new sound comes in on the next bar…', 15000);
    }, 500); };
    b.querySelectorAll('select[data-mixslot]').forEach((el) => el.addEventListener('change', () => { if (el.value) mixSel[el.dataset.mixslot] = el.value; else delete mixSel[el.dataset.mixslot]; apply(); }));
    $('#mkLoad').addEventListener('click', () => { const id = $('#mkLoadSel').value; if (!id) { toast('kit', 'err', 'Pick a saved kit first.'); return; } send({ type: 'kit', id }); toast('kit', 'work', 'Loading the saved kit…', 15000); });
    $('#mkRemove').addEventListener('click', () => { const id = $('#mkLoadSel').value, k = (d.kits || []).find((x) => x.id === id); if (!k) { toast('kit', 'err', 'Pick a saved kit first.'); return; } if (!twoStep($('#mkRemove'), 'Really delete?')) return; send({ type: 'kitDelete', id }); toast('kit', 'ok', `Removed “${k.name}”`); setTimeout(loadKits, 600); });
    $('#mkSave').addEventListener('click', () => {
      const name = $('#mkNameIn').value.trim(); if (!name) { toast('kit', 'err', 'Give the kit a name first.'); return; }
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48), clash = (d.kits || []).find((x) => x.id === slug);
      if (clash && !twoStep($('#mkSave'), 'Replace “' + clash.name + '”? Click again')) return;
      clearTimeout(timer); ensure(); const m = {}, t = {}; for (const [k, v] of Object.entries(mixSel)) if (v) m[k] = v; for (const [k, v] of Object.entries(tmixSel)) if (v) t[k] = v;
      send({ type: 'kitSave', name, kit: picks.kit || undefined, melodic: picks.melodic, rhythmic: picks.rhythmic, mix: m, tmix: t, micro: microNow() });
      toast('kit', 'ok', `✓ Saved kit “${name}”`); setTimeout(loadKits, 600);
    });
    const kitSelOf = (k) => b.querySelector(`select[data-slot="${Object.keys(ROW_KEY).find((n) => ROW_KEY[n] === k)}"]`);
    b.querySelectorAll('select[data-tslot]').forEach((el) => el.addEventListener('change', () => {
      const k = el.dataset.tslot;
      if (el.value.startsWith('groove:')) { /* a groove set: it plays with the drum kit it was cut for, unless another kit is picked in the Sound menu */
        const g = grooveSets.find((x) => 'groove:' + x.name === el.value), ks = kitSelOf(k), want = ks && ks.value, kitId = want && drumKits.some((q) => q.id === want) && want === (g && g.kit) ? want : (g && g.kit) || want || '';
        tmixSel[k] = el.value + (kitId ? '@' + kitId : ''); if (ks && kitId) ks.value = kitId;
      } else { if (el.value && !(el.value === '' )) tmixSel[k] = el.value; else delete tmixSel[k]; const ks = kitSelOf(k); if (ks) ks.value = ''; } /* a built-in template: the original drum */
      apply();
    }));
    b.querySelectorAll('select[data-slot]').forEach((el) => el.addEventListener('change', () => { /* a drum kit picked for Drum / Perc: it takes over the groove that is chosen, or the first groove set cut for it */
      const k = ROW_KEY[el.dataset.slot]; if (!k) return; const gp = gParse(tmixSel[k]);
      if (!el.value) { if (gp) { delete tmixSel[k]; apply(); } return; }
      const set = gp ? gp.set : (grooveSets.find((x) => x.kit === el.value) || {}).name;
      if (!set) { toast('kit', 'err', 'No grooves are cut for this kit yet. Open the MIDI browser, press “Cut grooves” on a performance, and save a set with this kit.', 8000); return; }
      tmixSel[k] = `groove:${set}@${el.value}`; const ts = b.querySelector(`select[data-tslot="${k}"]`); if (ts) ts.value = 'groove:' + set; apply();
    }));
    b.querySelectorAll('button[data-preview]').forEach((bt) => bt.addEventListener('click', () => { const n = bt.dataset.preview; if (!(n in DRUM_SLOTS)) return; const sel = b.querySelector(`select[data-slot="${n}"]`), kit = drumKits.find((k) => k.id === (sel && sel.value)); if (!kit) { toast('kit', 'ok', 'The original drum is built in: start the music to hear it.', 5000); return; } previewDrums(kit); }));
  }
  function renderKits() {
    const d = kitData, cur = d.current || {}, picks = cur.picks || {};
    if (!d.canKit) { $('#kitBody').innerHTML = `<p class="muted">Favorites swap the Melodic and Rhythmic groups, and the live pack has no such groups. Use a pack like “Layers” first.</p>`; return; }
    const sk = d.soundKits || [], slots = d.slots || [];
    const voiceName = (slot, v) => { const s = slots.find((x) => x.id === slot), q = s && s.voices.find((x) => x.id === v); return q ? q.name : (v || '—'); };
    const kitLine = (k) => slots.map((s) => `<span class="kv"><b>${esc(s.name)}</b> ${esc((k.voiceNames && k.voiceNames[s.id]) || voiceName(s.id, k.voices[s.id]))}</span>`).join('');
    const lib = d.voiceLib || [], curMix = cur.mix || {};
    const tmixSel = { ...(cur.tmix || {}) }, tsl = d.tslots || [], tChoice = (slot, ref) => { const t = tsl.find((x) => x.id === slot); return t && t.choices.find((c) => c.ref === ref); };
    const mixSel = { ...curMix }; /* the voice chosen for each role: "<kit id>:<slot>", "synth:<voice>" or nothing (the kit's own) */
    const opts = (role) => {
      const r = d.roles[role];
      return `<option value="">Pack's own (${r.slots} stems)</option>` + r.sets.map((x) => `<option value="${esc(x.id)}" ${x.ok ? '' : 'disabled'} ${picks[role] === x.id ? 'selected' : ''}>${esc(x.name)}${x.ok ? '' : ' — ' + esc(x.reason)}</option>`).join('');
    };
    const setsLine = (role, id) => { const x = d.roles[role].sets.find((q) => q.id === id); return x ? x.stems.map((s) => esc(s.name) + (s.tpl ? ` (${esc(s.tpl)})` : '')).join(' · ') + (x.warnings.length ? '<br>⚠ ' + esc(x.warnings.join('; ')) : '') : 'The sounds the pack came with.'; };
    const favKit = (k) => k.kit ? (sk.find((x) => x.id === k.kit) || { name: k.kit }).name : null;
    $('#kitBody').innerHTML = `
      <section><h3>1 · Kit — the sound</h3>
        <label class="kitone"><select id="kitSound"><option value="">None: the template's own sounds</option>${sk.map((k) => `<option value="${esc(k.id)}" ${picks.kit === k.id ? 'selected' : ''}>${esc(k.name)}</option>`).join('')}</select></label>
        <div class="kitvoices" id="kitVoices"></div>
        <div class="kitmix"><div class="label">Try voices — pick any recording or synth for a role; the music keeps playing and the new sound comes in on the next bar</div>
          <div class="label" style="margin-top:4px">Melodic · voice and notes</div>
          <div class="kitgrid" id="kitMix">${slots.map((s) => `<button type="button" class="vbtn" data-mix="${esc(s.id)}" title="Find a voice and a template for ${esc(s.name)}"><span class="label">${esc(s.name)}</span><b></b><small></small></button>`).join('')}</div>
          <div class="label" style="margin-top:8px">Rhythmic · template</div>
          <div class="kitgrid" id="kitMixR">${tsl.filter((t) => t.role === 'rhythmic').map((t) => `<button type="button" class="vbtn" data-tslot="${esc(t.id)}" title="Choose the rhythm for ${esc(t.name)}"><span class="label">${esc(t.name)}</span><b></b></button>`).join('')}</div>
          <div class="kitsave" style="margin-top:8px"><button id="kitMixReset" type="button" class="kitrm">Back to the kit's own voices</button><input id="skName" type="text" maxlength="60" placeholder="Name this set of voices"><button id="skSave" type="button">Save kit</button></div></div>
      </section>
      <section><h3>2 · Templates — the notes</h3>
        <div class="kitpick">
          <label><span class="label">Melodic template</span><select id="kitMel">${opts('melodic')}</select><span class="kitsets" id="kitMelSets"></span></label>
          <label><span class="label">Rhythmic template</span><select id="kitRhy">${opts('rhythmic')}</select><span class="kitsets" id="kitRhySets"></span></label>
        </div>
        <p class="muted" style="margin:8px 0 0;font-size:12px">The template decides the chords and which notes play. The kit decides what they sound like: Melody A and Melody B can play any melody.</p>
        <div style="margin-top:10px"><button id="kitLoad">Load kit + templates</button></div>
      </section>
      <section><h3>3 · Favorites</h3>${d.kits.length ? d.kits.map((k) => `<div class="kit${cur.kit === k.id ? ' active' : ''}">
        <div><b>${esc(k.name)}</b><small>${esc(k.description || '')}${k.description ? '<br>' : ''}${favKit(k) ? 'Kit: ' + esc(favKit(k)) + ' · ' : ''}Melodic: ${esc(kitNameOf(k.melodic, 'melodic'))} · Rhythmic: ${esc(kitNameOf(k.rhythmic, 'rhythmic'))}${k.micro ? ' · with Microcosm settings' : ''}</small></div>
        <div class="kitbtns"><button data-kit="${esc(k.id)}">${cur.kit === k.id ? 'Reload' : 'Load'}</button><button class="kitrm" data-rm="${esc(k.id)}" title="Delete this favorite">Remove</button></div></div>`).join('') : '<p class="muted">No favorites yet. Pick a kit and templates above, load them, and save the combination below.</p>'}
        <div class="kitsave" style="margin-top:10px"><input id="kitName" type="text" maxlength="60" placeholder="Favorite name" value="${esc(cfg && cfg.pack && cfg.pack.kit && cfg.pack.kit.name || '')}"><button id="kitSave">Save favorite</button></div>
        <p class="muted" style="margin:6px 0 0;font-size:12px">Saves the kit, both templates that are live, and both Microcosm boxes (presets, knobs, which instruments feed them). Saving with an existing name updates it.</p>
      </section>`;
    const kitNow = () => sk.find((k) => k.id === $('#kitSound').value);
    const upd = () => {
      $('#kitMelSets').innerHTML = setsLine('melodic', $('#kitMel').value); $('#kitRhySets').innerHTML = setsLine('rhythmic', $('#kitRhy').value);
      if ($('#kitMix')) paintMix();
      const k = kitNow(); $('#kitVoices').innerHTML = k ? kitLine(k) + (k.warnings.length ? '<br>⚠ ' + esc(k.warnings.join('; ')) : '') + (k.description ? `<br><span class="muted">${esc(k.description)}</span>` : '') : '<span class="muted">Each template plays with its own sounds.</span>';
    };
    const tmixNow = () => { const m = {}; for (const [k, v] of Object.entries(tmixSel)) if (v) m[k] = v; return m; };
    const mixNow = () => { const m = {}; for (const [k, v] of Object.entries(mixSel)) if (v) m[k] = v; return m; };
    const ownName = (role) => { const k = kitNow() || sk.find((x) => x.id === d.base); return k ? ((k.voiceNames && k.voiceNames[role]) || voiceName(role, k.voices[role])) : "Template's own"; };
    const mixName = (role, key) => { if (!key) return ownName(role); if (key.startsWith('synth:')) { const sl = slots.find((x) => x.id === role), vv = sl && sl.voices.find((x) => 'synth:' + x.id === key); return (vv ? vv.name : key.slice(6)) + ' (synth)'; } const e = lib.find((x) => x.key === key); return e ? e.name : key; };
    const tplName = (slot) => { const k = tmixSel[slot]; if (k === 'none') return 'None'; const c = k && tChoice(slot, k); return c ? c.name : (slot === 'perc1' || slot === 'perc2' ? 'None' : "Pack's own"); };
    const paintMix = () => {
      $('#kitMix').querySelectorAll('.vbtn').forEach((b) => { const k = mixSel[b.dataset.mix]; b.querySelector('b').textContent = mixName(b.dataset.mix, k); b.querySelector('small').textContent = tplName(b.dataset.mix); b.classList.toggle('set', !!k || !!tmixSel[b.dataset.mix]); });
      $('#kitMixR').querySelectorAll('.vbtn').forEach((b) => { b.querySelector('b').textContent = tplName(b.dataset.tslot); b.classList.toggle('set', !!tmixSel[b.dataset.tslot]); });
    };
    /* The voice finder: a search box and category chips over one list. Categories only help to find a sound; any voice can play any role. */
    const openFinder = (role) => {
      const slot = slots.find((x) => x.id === role), cats = d.voiceCats || [];
      const items = [{ key: '', name: ownName(role), cat: 'Kit', sub: "the kit's own voice" }, ...lib.map((v) => ({ key: v.key, name: v.name, cat: v.cat || 'Other', sub: v.kit })), ...slot.voices.filter((v) => v.id !== 'sample').map((v) => ({ key: 'synth:' + v.id, name: v.name, cat: ({ solina: 'Strings & orchestra', fmep: 'Keys', fmbell: 'Bells & mallets', fmkoto: 'Plucked & strummed', fmbass: 'Bass', odbass: 'Bass', odlead: 'Synth leads', odpluck: 'Synth leads', odpad: 'Pads & atmospheres' })[v.id] || 'Built-in synth', sub: 'no recording' }))];
      const order = [...cats, 'Built-in synth'], present = order.filter((c) => items.some((i) => i.cat === c));
      let cat = 'All', q = '';
      const tchs = (tsl.find((x) => x.id === role) || { choices: [] }).choices, tplRow = tchs.length ? `<div class="vtpl"><label>Notes (template) <select>${[`<option value="">Pack's own</option>`, ...tchs.map((c) => `<option value="${esc(c.ref)}" ${c.ok ? '' : 'disabled'} ${tmixSel[role] === c.ref ? 'selected' : ''}>${esc(c.name)}${c.ok ? '' : ' — ' + esc(c.reason)}</option>`)].join('')}</select></label></div>` : '';
      const root = document.createElement('div'); root.className = 'vfind'; root.innerHTML = `<div class="vbox" role="dialog" aria-label="Find a voice for ${esc(slot.name)}"><header><b>Voice for ${esc(slot.name)}</b><input type="search" placeholder="Search ${items.length - 1} sounds…" autocomplete="off"><button type="button" class="vclose" aria-label="Close">✕</button></header>${tplRow}<div class="vchips"></div><div class="vlist" role="listbox"></div></div>`;
      document.body.appendChild(root);
      const input = root.querySelector('input'), chips = root.querySelector('.vchips'), list = root.querySelector('.vlist');
      const shown = () => { const w = q.toLowerCase().split(/\s+/).filter(Boolean); return items.filter((i) => (cat === 'All' || i.cat === cat || i.cat === 'Kit') && w.every((t) => (i.name + ' ' + i.cat + ' ' + i.sub).toLowerCase().includes(t))); };
      const paint = () => {
        const count = (c) => items.filter((i) => i.cat === c).length;
        chips.innerHTML = [['All', items.length - 1], ...present.map((c) => [c, count(c)])].map(([c, n]) => `<button type="button" class="vchip${c === cat ? ' on' : ''}" data-cat="${esc(c)}">${esc(c)} <i>${n}</i></button>`).join('');
        const rows = shown(); list.innerHTML = rows.length ? rows.map((i) => `<button type="button" class="vrow${mixSel[role] === i.key || (!mixSel[role] && i.key === '') ? ' cur' : ''}" data-key="${esc(i.key)}" role="option"><span>${esc(i.name)}</span><small>${esc(i.cat === 'Kit' ? i.sub : i.cat + ' · ' + i.sub)}</small></button>`).join('') : '<p class="muted" style="padding:10px">No sound matches.</p>';
      };
      const done = () => root.remove();
      const pick = (key) => { if (key) mixSel[role] = key; else delete mixSel[role]; paintMix(); done(); applyMix(); };
      const tsel = root.querySelector('.vtpl select'); if (tsel) tsel.addEventListener('change', () => { if (tsel.value) tmixSel[role] = tsel.value; else delete tmixSel[role]; paintMix(); applyMix(); });
      input.addEventListener('input', () => { q = input.value; paint(); });
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const r = shown().find((i) => i.key !== '' || q === ''); if (r) pick(r.key); } });
      root.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(); } });
      root.addEventListener('click', (e) => { if (e.target === root || e.target.closest('.vclose')) { done(); return; } const c = e.target.closest('.vchip'); if (c) { cat = c.dataset.cat; paint(); input.focus(); return; } const r = e.target.closest('.vrow'); if (r) pick(r.dataset.key); });
      paint(); input.focus();
    };
    const openTpl = (slot) => {
      const t = tsl.find((x) => x.id === slot), perc = slot === 'perc1' || slot === 'perc2';
      const rows = [{ ref: '', name: perc ? 'None' : "Pack's own", sub: perc ? 'leave this instrument out' : 'the template chosen below' }, ...(perc ? [{ ref: 'none', name: 'None (explicit)', sub: '', hide: true }] : []), ...t.choices.map((c) => ({ ref: c.ref, name: c.name, sub: c.set, ok: c.ok, reason: c.reason }))].filter((r) => !r.hide);
      const root = document.createElement('div'); root.className = 'vfind';
      root.innerHTML = `<div class="vbox" role="dialog" aria-label="Rhythm for ${esc(t.name)}"><header><b>Rhythm for ${esc(t.name)}</b><span style="flex:1"></span><button type="button" class="vclose" aria-label="Close">✕</button></header><div class="vlist" role="listbox">${rows.map((r) => `<button type="button" class="vrow${(tmixSel[slot] || (perc ? 'none' : '')) === (r.ref === '' && perc ? 'none' : r.ref) ? ' cur' : ''}" data-ref="${esc(r.ref)}" ${r.ok === false ? 'disabled' : ''} role="option"><span>${esc(r.name)}</span><small>${esc(r.ok === false ? r.reason : r.sub)}</small></button>`).join('')}</div></div>`;
      document.body.appendChild(root);
      const done = () => root.remove();
      root.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(); } });
      root.addEventListener('click', (e) => { if (e.target === root || e.target.closest('.vclose')) { done(); return; } const r = e.target.closest('.vrow'); if (!r || r.disabled) return; const ref = r.dataset.ref; if (ref === '') { if (perc) tmixSel[slot] = 'none'; else delete tmixSel[slot]; } else tmixSel[slot] = ref; paintMix(); done(); applyMix(); });
      root.querySelector('.vrow').focus();
    };
    $('#kitMixR').querySelectorAll('.vbtn').forEach((b) => b.addEventListener('click', () => openTpl(b.dataset.tslot)));
    let mixTimer = 0;
    const applyMix = () => { clearTimeout(mixTimer); mixTimer = setTimeout(() => { send({ type: 'kit', kit: $('#kitSound').value || null, melodic: $('#kitMel').value || null, rhythmic: $('#kitRhy').value || null, mix: mixNow(), tmix: tmixNow(), hot: true, name: 'Custom sounds' }); toast('kit', 'work', 'Changing voices: the music keeps playing; the new sound comes in on the next bar…'); }, 700); };
    $('#kitMix').querySelectorAll('.vbtn').forEach((b) => b.addEventListener('click', () => openFinder(b.dataset.mix))); paintMix();
    $('#kitMixReset').addEventListener('click', () => { for (const k of Object.keys(mixSel)) delete mixSel[k]; for (const k of Object.keys(tmixSel)) delete tmixSel[k]; paintMix(); applyMix(); });
    $('#kitMel').addEventListener('change', upd); $('#kitRhy').addEventListener('change', upd); $('#kitSound').addEventListener('change', upd); upd();
    $('#skSave').addEventListener('click', () => {
      const name = $('#skName').value.trim(); if (!name) { toast('kit', 'err', 'Give the kit a name first.'); return; }
      const base = (kitNow() || sk.find((x) => x.id === d.base) || {}).id || null;
      send({ type: 'soundKitSave', name, base, mix: mixNow() }); toast('kit', 'ok', `✓ Saved kit “${name}” with the voices shown above`); setTimeout(loadKits, 700);
    });
    $('#kitBody').querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', () => { /* two clicks: the second one removes */
      if (!b.classList.contains('armed')) { b.classList.add('armed'); b.textContent = 'Really remove?'; setTimeout(() => { b.classList.remove('armed'); b.textContent = 'Remove'; }, 3500); return; }
      send({ type: 'kitDelete', id: b.dataset.rm }); toast('kit', 'ok', 'Favorite removed.'); setTimeout(loadKits, 500);
    }));
    $('#kitBody').querySelectorAll('[data-kit]').forEach((b) => b.addEventListener('click', () => { send({ type: 'kit', id: b.dataset.kit }); toast('kit', 'work', 'Favorite requested: the Melodic and Rhythmic sounds are fading out…', 60000); closeKits(); }));
    $('#kitLoad').addEventListener('click', () => { send({ type: 'kit', kit: $('#kitSound').value || null, melodic: $('#kitMel').value || null, rhythmic: $('#kitRhy').value || null, mix: mixNow(), tmix: tmixNow(), name: 'Custom sounds' }); toast('kit', 'work', 'Requested: the Melodic and Rhythmic sounds are fading out…', 60000); closeKits(); });
    $('#kitSave').addEventListener('click', async () => {
      const name = $('#kitName').value.trim(); if (!name) { toast('kit', 'err', 'Give the favorite a name first.'); return; }
      send({ type: 'kitSave', name, micro: microNow() }); toast('kit', 'ok', `✓ Saved favorite “${name}”`); setTimeout(loadKits, 500);
    });
  }
  const openKits = () => { showTab('explore'); };
  const closeKits = () => {};

  // ---------------- Fingerprints: a saved, proven performance state (docs/FINGERPRINTS.md) ----------------
  // The recipe (text) says how to build every stem; the frozen audio (FLAC, checked by SHA-256) means loading it renders nothing.
  // Every generated stem gets a render key: a hash of everything its render depends on. A fingerprint's audio is used for a stem only when the keys match.
  const RENDER_VER = 1; /* bump when synth.js changes how a stem sounds for the same inputs */
  const fp = { active: null, cache: new Map(), hits: 0, misses: 0, missed: [], status: null, busy: false };
  async function sha256hex(data) {
    const b = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    if (!(window.crypto && crypto.subtle)) throw new Error('SHA-256 needs a secure page: open the engine as localhost or over https');
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
  }
  function renderInputs(def, tempo) {
    return { v: RENDER_VER, def, tempo, bpb: cfg.beatsPerBar, mode: cfg.mode, key, seed: varSeed.has(def.id) ? varSeed.get(def.id) : seed, planSeed: seed, custom: songChart(), lush,
      with: def.synth === 'sub' || def.synth === 'mbass' ? { bass: cfg.stems.some((x) => x.synth === 'mbass'), sub: cfg.stems.some((x) => x.synth === 'sub') } : null, /* (only the low stems care which of them are present) */ sr: ctx.sampleRate, bars: def.bars || 8 };
  }
  const rkParts = new Map(); /* render key -> a short hash of each input, so a changed key can say which input changed */
  async function renderKeyOf(def, tempo) {
    try {
      const inp = renderInputs(def, tempo), k = await sha256hex(JSON.stringify(inp));
      if (!rkParts.has(k)) { const parts = {}; for (const [n, v] of Object.entries(inp)) parts[n] = (await sha256hex(JSON.stringify(v ?? null))).slice(0, 8); rkParts.set(k, parts); }
      return k;
    }
    catch { return null; } /* no SHA-256 on this page: no render keys, so no fingerprints (the stems just render as always) */
  }
  const fpStemOrder = () => [...stems.values()].filter((st) => !st.def.file && st.buffer && st.buffer.rkey);
  /* A coarse loudness shape of a buffer: 64 windows, RMS in dB rounded to half a dB (floor -70). Web Audio's offline render is not bit-exact from one run to the next (differences around -115 dB, from the reverb), so a
     rebuilt stem can not be checked byte for byte; this shape is what a rebuild is compared with. It catches different notes, a different arrangement or a missing layer, and ignores the last decimals. */
  function fpSig(buf) {
    const n = buf.length, W = 64, out = [], ch = [buf.getChannelData(0), buf.numberOfChannels > 1 ? buf.getChannelData(1) : buf.getChannelData(0)];
    for (let w = 0; w < W; w++) {
      const a = Math.floor(w * n / W), z = Math.floor((w + 1) * n / W); let s = 0;
      for (const d of ch) for (let i = a; i < z; i++) s += d[i] * d[i];
      const rms = Math.sqrt(s / Math.max(1, 2 * (z - a))), db = rms > 0 ? 20 * Math.log10(rms) : -70;
      out.push(Math.round(Math.max(-70, db) * 2));
    }
    return out;
  }
  const fpSigsOf = (b) => [b, ...(b.layers || [])].map(fpSig);
  const fpSigGap = (a, b) => (a.length !== b.length || a.some((s, k) => s.length !== b[k].length)) ? Infinity : Math.max(...a.map((s, k) => Math.max(...s.map((v, i) => Math.abs(v - b[k][i])))), 0) / 2; /* the largest difference in dB */
  const fpSigClose = (a, b) => fpSigGap(a, b) <= 1;
  async function fpEncode(buf) { return ResonanceFlac.encodeAudioBuffer(buf); }
  async function fpFetchJson(url, opt) {
    const r = await fetch(url, { cache: 'no-store', ...opt });
    if (!r.ok) { let m = ''; try { m = (await r.json()).error; } catch { /* no body */ } throw new Error(m || `HTTP ${r.status}`); }
    return r.json();
  }
  /* The instruments that are on (by name, which survives a kit change). A fingerprint saves them and switches them on again when it loads. */
  const activeNames = () => [...desired].map((id) => { const st = stems.get(id); return st && st.def.name; }).filter(Boolean);
  function armNames(names) { /* switch these instruments on (armed: they sound when the song starts; the core synth sounds at once) */
    const want = new Set(names || []);
    for (const [id, st] of stems) if (want.has(st.def.name) && !desired.has(id)) { send({ type: 'set', stem: id, on: true }); }
  }
  const ceilByName = () => { const o = {}; for (const [id, v] of Object.entries(ceil)) { const st = stems.get(Number(id)); if (st && v < 0.995) o[st.def.name] = +v.toFixed(3); } return o; }; /* the mixer's ceilings, by instrument name (they survive a kit change) */
  function applyCeil(byName) { for (const k of Object.keys(ceil)) delete ceil[k]; for (const [id, st] of stems) { const v = byName && byName[st.def.name]; if (typeof v === 'number') ceil[id] = Math.max(0, Math.min(1, v)); applyXY(id); } }
  /* The performance parameters of a fingerprint (recipe.play). The table of names, versions and 'when missing' rules is public/fp-schema.js; this is how each one is read and applied. */
  const fpEl = (sel, v, evt) => { const e = $(sel); if (!e) throw new Error('control not found'); if (e.tagName === 'SELECT' && ![...e.options].some((o) => o.value === String(v))) throw new Error(`no such choice: ${v}`); if (e.value === String(v)) return; e.value = String(v); if (evt) e.dispatchEvent(new Event(evt, { bubbles: true })); };
  const stemIdOf = (k) => { for (const [id, st] of stems) if (st.def.name === k) return id; return /^\d+$/.test(String(k)) && stems.has(Number(k)) ? Number(k) : null; }; /* by name; old fingerprints used ids */
  const FP_PLAY = {
    active:   { get: () => activeNames(), set: (v) => armNames(v) },
    xy:       { get: () => { const o = {}; for (const [id, p] of Object.entries(keptXY)) { const st = stems.get(Number(id)); o[st ? st.def.name : id] = { x: p.x, y: p.y, v: p.v }; } return o; },
                set: (v) => { for (const [k, p] of Object.entries(v || {})) { const id = stemIdOf(k); if (id == null) continue; xyState[id] = { x: p.x, y: p.y, v: p.v }; keptXY[id] = { x: p.x, y: p.y, v: p.v }; applyXY(id); send({ type: 'xy', stem: id, x: p.x, y: p.y, v: p.v }); } } },
    ceil:     { get: () => ceilByName(), set: (v) => applyCeil(v) },
    quantize: { get: () => $('#quantize').value, set: (v) => fpEl('#quantize', v, 'change') },
    runs:     { get: () => $('#runs').value, set: (v) => fpEl('#runs', v, 'change') },
    fadeIn:   { get: () => Number($('#fadeIn').value), set: (v) => fpEl('#fadeIn', v, 'input') },
    fadeOut:  { get: () => Number($('#fadeOut').value), set: (v) => fpEl('#fadeOut', v, 'input') },
    chordInst: { get: () => $('#chordInst').value, set: (v) => fpEl('#chordInst', v, 'change') },
    xmlRead:  { get: () => $('#xmlRead').value, set: (v) => fpEl('#xmlRead', v) }, /* (no event: the chart is already parsed and saved in the recipe) */
    xmlGrain: { get: () => $('#xmlGrain').value, set: (v) => fpEl('#xmlGrain', v) }
  };
  function fpPlayNow() { const p = { v: FpSchema.PLAY_V, ...(fp.unknown || {}) }; for (const k of Object.keys(FpSchema.PLAY)) { try { p[k] = FP_PLAY[k].get(); } catch { /* not readable now: left out, so loading keeps the current setting */ } } return p; }
  function fpApplyPlay(play, only) { /* returns the names of parameters that could not be applied: a failure never stops the load */
    const bad = [];
    for (const [k, meta] of Object.entries(FpSchema.PLAY)) {
      if (only && !only(k)) continue; const f = FP_PLAY[k]; if (!f) continue;
      try { if (play && k in play) f.set(play[k]); else if (meta.miss === 'default') f.set(meta.dflt); }
      catch (e) { bad.push(k); console.warn(`fingerprint: could not apply "${k}": ${e.message}`); }
    }
    return bad;
  }
  async function fpGet(id) { const o = FpSchema.migrate(await fpFetchJson(`/api/fingerprints/${id}`)); if (o.newer) o.manifest._newer = true; return o.manifest; } /* a fingerprint from any version, in the current shape */
  async function fpRecipe() {
    const kd = await fpFetchJson('/api/kits'), pk = (kd.current && kd.current.picks) || {};
    const varSeeds = {}; for (const [id, v] of varSeed) varSeeds[id] = v;
    return { base: kd.base, picks: { kit: pk.kit && pk.kit !== 'mix' ? pk.kit : null, mix: pk.mix || null, melodic: pk.melodic || null, rhythmic: pk.rhythmic || null },
      tempo: cfg.tempo, tempoOverride, beatsPerBar: cfg.beatsPerBar, timeSel: { ...timeSel }, key, seed, varSeeds, lush: { ...lush }, custom: custom || null, xmlName: typeof xmlName === 'string' ? xmlName : null,
      micro: slotList().length ? microNow() : null, sampleRate: ctx.sampleRate, v: FpSchema.V, play: fpPlayNow() };
  }
  /* Freeze what is live: encode every generated stem (and its layers) as FLAC, hash the bytes, upload, then save the manifest. */
  async function fpSave({ name, mood, asNew, reprove }) {
    if (fp.busy) throw new Error('A fingerprint is being saved or loaded');
    fp.busy = true;
    try {
      while (rendering || switching) await sleep(150);
      const list = fpStemOrder(); if (!list.length) throw new Error('Nothing rendered to freeze yet: start the engine and let the stems render');
      const idHint = reprove ? fp.active.id : null;
      const recipe = await fpRecipe();
      const files = {}, stemMap = {}; const uploads = [];
      let i = 0;
      for (const st of list) {
        const bufs = [st.buffer, ...(st.buffer.layers || [])], names = [];
        bufs.forEach((b, k) => { names.push(`s${i}-${k}.flac`); uploads.push([`s${i}-${k}.flac`, b]); });
        stemMap[st.def.id] = { renderKey: st.buffer.rkey, files: names, parts: rkParts.get(st.buffer.rkey) || null, sig: fpSigsOf(st.buffer), roll: st.buffer.roll || null, tplName: st.buffer.tplName || null, name: st.def.name };
        i++;
      }
      const total = uploads.length, tag = reprove ? `?replace=1` : '';
      let id = idHint;
      if (!id) { const probe = await fpFetchJson('/api/fingerprints'); const taken = new Set(probe.fingerprints.map((f) => f.id)); id = fpSlug(name); let n = 2; const base = id; while (taken.has(id)) id = `${base}-${n++}`; }
      let n = 0;
      for (const [fname, b] of uploads) {
        toast('fp', 'work', `Freezing ${name}… ${n + 1}/${total}`);
        const bytes = await fpEncode(b); files[fname] = { sha256: await sha256hex(bytes), bytes: bytes.length };
        const r = await fetch(`/api/fingerprints/${id}/audio/${fname}${tag}`, { method: 'PUT', body: bytes, headers: { 'Content-Type': 'audio/flac' } });
        if (!r.ok) throw new Error(`upload ${fname}: HTTP ${r.status}`); n++;
      }
      const audio = { files, stems: stemMap };
      let m;
      if (reprove) m = await fpFetchJson(`/api/fingerprints/${id}/reprove`, { method: 'POST', body: JSON.stringify({ audio }) });
      else {
        const parent = asNew && fp.active ? fp.active.id : null;
        m = await fpFetchJson('/api/fingerprints', { method: 'POST', body: JSON.stringify({ id, name, mood, parent, recipe, audio, provenance: { build: cfg.build || null, browser: navigator.userAgent, sampleRate: ctx.sampleRate, renderVersion: RENDER_VER, savedWith: 'flac16' } }) });
      }
      fp.active = m; fp.status = { kind: 'proven', text: 'Proven: this is exactly what was saved' };
      /* the saved audio is what plays from now on, so the live stems should be the same thing */
      toast('fp', 'ok', `✓ Fingerprint saved: ${m.name}`); fpBar(); return m;
    } finally { fp.busy = false; }
  }
  const fpSlug = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'fingerprint';
  /* Download, check and decode a fingerprint's audio into the render cache. A file that is missing or fails its checksum is simply left out: that stem will be rebuilt from the recipe. */
  async function fpPrepare(m, quiet) { /* quiet: a preload in the background, no progress messages. Returns { cache, problems }; fpLoad puts the cache in use. */
    const cache = new Map(); const problems = [];
    const stemsM = (m.audio && m.audio.stems) || {}, filesM = (m.audio && m.audio.files) || {};
    let done = 0; const total = Object.keys(stemsM).length;
    for (const [sid, sm] of Object.entries(stemsM)) {
      if (!quiet) toast('fp', 'work', `Loading ${m.name}: checking audio ${done + 1}/${total}…`);
      try {
        const bufs = [];
        for (const f of sm.files) {
          let ab = null, last = null; /* a dropped connection is retried for about 20 s: only a file the server says is not there is rebuilt */
          for (let tryN = 0; tryN < 8 && !ab; tryN++) {
            try { const r = await fetch(`/api/fingerprints/${m.id}/audio/${f}`, { cache: 'no-store' }); if (r.status === 404) { last = new Error('missing'); break; } if (!r.ok) throw new Error(`HTTP ${r.status}`); ab = await r.arrayBuffer(); }
            catch (err) { last = err; await sleep(500 + tryN * 400); }
          }
          if (!ab) throw last || new Error('could not be read');
          if ((await sha256hex(new Uint8Array(ab))) !== filesM[f].sha256) throw new Error('damaged');
          bufs.push(await ctx.decodeAudioData(ab));
        }
        const b = bufs[0]; if (bufs.length > 1) b.layers = bufs.slice(1); if (sm.roll) b.roll = sm.roll; if (sm.tplName) b.tplName = sm.tplName;
        cache.set(sm.renderKey, { buf: b, id: sid });
      } catch (e) { problems.push({ stem: sm.name || sid, why: e.message }); }
      done++;
    }
    return { cache, problems };
  }
  const fpWait = async (cond, ms, what) => { const t = Date.now(); while (!cond()) { if (Date.now() - t > ms) throw new Error(`Timed out waiting for ${what}`); await sleep(120); } };
  /* Everything a render depends on, from the recipe. It is applied before the kit and again just before the stems are checked, because a reconnect of the page to the server resets some of it. */
  function fpApplyState(r) {
    key = r.key; $('#key').value = key; seed = r.seed; varSeed.clear(); for (const [k, v] of Object.entries(r.varSeeds || {})) varSeed.set(k, v);
      lush = { voices: r.lush.voices !== false, verb: r.lush.verb !== false }; $('#lushVoices').checked = lush.voices; $('#lushVerb').checked = lush.verb;
      custom = r.custom || null; if (typeof xmlName !== 'undefined') xmlName = r.xmlName || '';
      timeSel = r.timeSel || { meter: '4/4', feel: 1 }; $('#meter').value = timeSel.meter; $('#feel').value = String(timeSel.feel);
      tempoOverride = r.tempoOverride || null; cfg.beatsPerBar = r.beatsPerBar; cfg.tempo = r.tempo; $('#bpm').value = r.tempo; $('#tempo').textContent = `${r.tempo} BPM · ${meterText()}`;
  }
  async function fpLoad(id, opts) { /* opts.carry: some stems are playing on into this song; keep them and the bar grid (opts.t0) they run on */
    if (fp.busy) throw new Error('A fingerprint is being saved or loaded');
    if (!started) throw new Error('Start the engine first');
    if (anyVoice() && !(opts && opts.carry)) throw new Error('Stop all instruments first: a fingerprint replaces every stem');
    fp.busy = true;
    try {
      const m = await fpGet(id), r = m.recipe, warns = []; fp.unknown = FpSchema.unknownPlay(r.play); if (m._newer) warns.push('saved by a newer version of Resonance');
      if (fp.preP && fp.preId === id) { toast('fp', 'work', `Loading ${m.name}: the download is already under way…`); await fp.preP; }
      const prep = fp.pre && fp.pre.id === id ? fp.pre : await fpPrepare(m); /* the next song's audio may already be downloaded and decoded (see preloadNext) */
      fp.pre = null; fp.cache = prep.cache; const problems = prep.problems;
      toast('fp', 'work', `Loading ${m.name}: setting up…`);
      while (rendering || switching) await sleep(150);
      /* 1. the base pack */
      let kd = await fpFetchJson('/api/kits');
      if (kd.base !== r.base) { send({ type: 'pack', id: r.base, reload: true }); await fpWait(() => cfg.pack && cfg.pack.id === r.base && curPackId === r.base && !switching && !rendering, 180000, 'the pack'); kd = await fpFetchJson('/api/kits'); }
      /* 2. the state every render depends on, before anything renders */
      fpApplyState(r);
      fp.active = m; fp.hits = 0; fp.misses = 0; fp.missed = [];
      /* 3. the kit */
      const cur = (kd.current && kd.current.picks) || {}, want = r.picks || {};
      const mixKey = (x) => JSON.stringify(x || {});
      const same = (cur.kit && cur.kit !== 'mix' ? cur.kit : null) === (want.kit || null) && (cur.melodic || null) === (want.melodic || null) && (cur.rhythmic || null) === (want.rhythmic || null) && mixKey(cur.mix) === mixKey(want.mix);
      const plain = !want.kit && !want.mix && !want.melodic && !want.rhythmic;
      if (plain && same && kd.current.composed) { /* the pack's own sounds were saved, and the live ones went through a kit swap (which changes a few stem settings): reload the pack as it is */
        const rev0 = cfg.pack.rev ?? 0; send({ type: 'pack', id: r.base, reload: true });
        await fpWait(() => (cfg.pack.rev ?? 0) !== rev0 && !switching && !rendering, 240000, 'the pack');
      } else if (!same) {
        const rev0 = cfg.pack.rev ?? 0;
        if (plain) send({ type: 'pack', id: r.base, reload: true }); else send({ type: 'kit', name: m.name, kit: want.kit || undefined, mix: want.mix || undefined, melodic: want.melodic || undefined, rhythmic: want.rhythmic || undefined, micro: r.micro || undefined });
        await fpWait(() => (cfg.pack.rev ?? 0) !== rev0 && !switching && !rendering, 240000, 'the kit');
      }
      /* 4. every generated stem whose render key is not the one it should have is built now (from the fingerprint's audio where it has it) */
      fpApplyState(r); /* (a reconnect while the kit loaded may have reset the seed, tempo or key) */
      const want2 = [];
      for (const st of stems.values()) { if (st.def.file) continue; const rk = await renderKeyOf(st.def, cfg.tempo); const cached = fp.cache.has(rk), b = st.buffer;
        if (!b || b.rkey !== rk || (cached && !b.fromFp) || (!cached && b.fromFp)) want2.push(st.def); /* the live stem must come from the fingerprint's audio exactly when the fingerprint has it */
        else if (!cached) { fp.misses++; fp.missed.push(st.def.id); } /* already rendered the same way just now: kept, but it counts as rebuilt */
      }
      if (want2.length) { progressHook = (d, n) => toast('fp', 'work', `Loading ${m.name}: ${d}/${n}`); try { setBuffers(await loadAll(cfg.tempo, want2)); } finally { progressHook = null; } }
      /* 5. pads and effect boxes */
      warns.push(...fpApplyPlay(r.play, (k) => k !== 'active')); /* pads, mixer ceilings, quantize, runs, fades, brightness, volume, ... (the table is in fp-schema.js) */
      if (r.micro) applyKitMicro(r.micro);
      stale = false; t0 = opts && opts.carry ? opts.t0 : ctx.currentTime + 0.1; lastBeat = -1; if (runStart !== null) runStart = null;
      buildStemRows(); applyFx(); reconcile(); renderRows(); kitBar(); updateRunInfo();
      if (opts && opts.quiet) tonight.heldPlay = { id, play: r.play }; else warns.push(...fpApplyPlay(r.play, (k) => k === 'active')); /* the instruments this fingerprint was saved with come on (armed); not when the engine has just started: it begins silent, and the core synth is there to be played */
      /* 6. what we can say about it */
      const rebuilt = fp.misses;
      if (!rebuilt && !problems.length) fp.status = { kind: 'proven', text: `Proven: ${[...stems.values()].filter((s) => s.buffer && s.buffer.fromFp).length} stems from the saved audio, nothing rendered`, rebuilt: 0 };
      else fp.status = { kind: 'rebuilt', text: `${rebuilt} stem${rebuilt === 1 ? '' : 's'} rebuilt from the recipe` + (problems.length ? ` (${problems.map((p) => `${p.stem}: ${p.why}`).join('; ')})` : ''), rebuilt, problems };
      if (rebuilt) fpCompareRebuilt(m); /* in the background: does the rebuild match the proven audio? */
      toast('fp', rebuilt ? 'err' : 'ok', rebuilt ? `Loaded ${m.name}, but ${fp.status.text}. Listen before the show.` : `✓ ${m.name} is live (proven)`, rebuilt ? 15000 : undefined);
      if (warns.length) { fp.status.text += ` · not applied: ${warns.join(', ')}`; toast('fpw', 'err', `${m.name}: some settings were not applied (${warns.join(', ')}). The rest loaded.`, 12000); }
      fpBar(); return fp.status;
    } finally { fp.busy = false; settingsReady = true; }
  }
  /* A rebuilt stem is compared with the proven one by loudness shape (see fpSig): same shape means the recipe reproduced the arrangement; it can not be called bit-identical. */
  async function fpCompareRebuilt(m) {
    const stemsM = m.audio.stems; let same = 0; const differ = [];
    for (const st of stems.values()) {
      const sm = stemsM[st.def.id]; if (!sm || !sm.sig || !st.buffer || st.buffer.fromFp) continue;
      if (sm.renderKey !== st.buffer.rkey) { const now = rkParts.get(st.buffer.rkey) || {}, was = sm.parts || {}, names = Object.keys({ ...now, ...was }).filter((n) => now[n] !== was[n]); differ.push(`${sm.name || st.def.name} (inputs changed: ${names.join(', ') || 'unknown'})`); continue; } /* the recipe, the synth or a setting is not what it was when proven */
      const gap = fpSigGap(fpSigsOf(st.buffer), sm.sig);
      if (gap <= 1) same++; else differ.push(`${sm.name || st.def.name} (up to ${gap === Infinity ? 'a different length' : gap.toFixed(1) + ' dB'} off)`);
    }
    if (!fp.active || fp.active.id !== m.id) return;
    fp.status = differ.length ? { kind: 'differs', text: `Rebuilt from the recipe, but not the same as the proven audio: ${differ.join(', ')}. Listen before the show.`, differ }
      : !same ? { kind: 'rebuilt', text: 'Rebuilt from the recipe; there was nothing to compare it with' }
      : { kind: 'rebuilt-same', text: `Rebuilt from the recipe. Loudness shape matches the proven audio on ${same} stem${same === 1 ? '' : 's'} (equivalent, not bit-identical)` };
    fpBar();
  }
  function fpBar() { const e = $('#fpStatus'); if (!e) return; const a = fp.active; e.hidden = !a; if (!a) return; const k = fp.status ? fp.status.kind : ''; e.className = 'fpstatus ' + (k === 'proven' || k === 'rebuilt-same' ? 'ok' : k ? 'warn' : ''); e.textContent = `Fingerprint: ${a.name}${fp.status ? ' · ' + fp.status.text : ''}`; const b = $('#fpBtn'); if (b) b.textContent = 'Fingerprint · ' + a.name; }
  async function fpSheet() {
    const body = $('#fpBody'); let list = [];
    try { list = (await fpFetchJson('/api/fingerprints')).fingerprints; } catch (e) { body.innerHTML = `<p class="muted">Could not read the fingerprints: ${esc(e.message)}</p>`; return; }
    const a = fp.active;
    const row = (f) => `<div class="fprow"><div><b>${esc(f.name)}</b>${f.mood ? ` <span class="muted">· ${esc(f.mood)}</span>` : ''}${f.parent ? ` <span class="muted">· from ${esc(f.parent)}</span>` : ''}<div class="muted">${f.stems} stems · audio ${f.audio === 'ok' ? 'on disk' : f.audio === 'partial' ? '<b>partly missing</b> (will rebuild)' : '<b>missing</b> (will rebuild)'}</div></div><span class="fpbtns"><button data-load="${esc(f.id)}">Load</button> <button data-del="${esc(f.id)}" data-name="${esc(f.name)}" title="Remove this fingerprint and its audio">Remove</button></span></div>`;
    body.innerHTML = `<div class="fpsave"><h3>Save what is live</h3><div class="fpform"><input id="fpName" placeholder="Name, e.g. Peace desert" value="${a ? esc(a.name) : ''}"><input id="fpMood" placeholder="Mood (optional)" value="${a ? esc(a.mood || '') : ''}"></div>
      <div class="fpform"><button id="fpSaveBtn">Save as new fingerprint</button>${a && fp.status && fp.status.kind !== 'proven' ? `<button id="fpReproveBtn" title="Replace the audio of ${esc(a.name)} with what is live now (after you listened)">Accept as proven audio</button>` : ''}</div>
      <p class="muted">${a ? `Loaded: <b>${esc(a.name)}</b>. Saving makes a new fingerprint that remembers it as its parent; the loaded one never changes.` : 'Stems are frozen as lossless FLAC next to the recipe, so loading renders nothing.'}</p></div>
      <h3>Saved fingerprints</h3>${list.length ? list.map(row).join('') : '<p class="muted">None yet.</p>'}`;
    $('#fpSaveBtn').onclick = async () => { const n = $('#fpName').value.trim(); if (!n) { $('#fpName').focus(); return; } $('#fpSaveBtn').disabled = true; try { await fpSave({ name: n, mood: $('#fpMood').value.trim(), asNew: true }); } catch (e) { toast('fp', 'err', `Could not save: ${e.message}`); } fpSheet(); };
    const rp = $('#fpReproveBtn'); if (rp) rp.onclick = async () => { rp.disabled = true; try { await fpSave({ name: a.name, mood: a.mood, reprove: true }); } catch (e) { toast('fp', 'err', `Could not accept: ${e.message}`); } fpSheet(); };
    for (const b of body.querySelectorAll('[data-del]')) b.onclick = async () => {
      if (!twoStep(b, 'Really remove? Audio is deleted')) return;
      b.disabled = true;
      try { await fpFetchJson(`/api/fingerprints/${b.dataset.del}`, { method: 'DELETE' }); if (fp.active && fp.active.id === b.dataset.del) { fp.active = null; fp.status = null; fp.cache = new Map(); fpBar(); } toast('fp', 'ok', `✓ Removed ${b.dataset.name}`); }
      catch (err) { toast('fp', 'err', `Could not remove: ${err.message}`); }
      fpSheet();
    };
    for (const b of body.querySelectorAll('[data-load]')) b.onclick = async () => { b.disabled = true; try { await fpLoad(b.dataset.load); } catch (e) { toast('fp', 'err', `Could not load: ${e.message}`, 12000); } };
  }
  window.__fp = { sig: fpSigsOf, sigClose: fpSigClose, fp, save: fpSave, load: fpLoad, renderKeyOf, sha256hex, encode: fpEncode, async renderOne(name) { const def = cfg.stems.find((d) => d.name === name); const saved = fp.cache; fp.cache = new Map(); try { return (await loadAll(cfg.tempo, [def]))[0][1]; } finally { fp.cache = saved; } } };

  // ---------------- Wire up ----------------
  $('#key').innerHTML = ResonanceSynth.KEYS.map((k) => `<option>${k}</option>`).join('');
  if ($('#packBtn')) $('#packBtn').addEventListener('click', () => { window.closeMenu && window.closeMenu(); openPacks(); });
  $('#packsClose').addEventListener('click', closePacks);
  $('#fpBtn').addEventListener('click', () => { showTab('explore'); });
  $('#kitBtn').addEventListener('click', openKits); $('#kitsClose').addEventListener('click', closeKits); $('#kitsRescan').addEventListener('click', loadKits);
  $('#packsRescan').addEventListener('click', loadPackList);
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#kits').hidden) closeKits(); });
  $('#startBtn').addEventListener('click', async () => { $('#startBtn').disabled = true; await start(); });
  $('#quantize').addEventListener('change', (e) => { quantize = e.target.value; reportQuantize(); toast('quant', 'ok', `✓ Quantize: ${e.target.selectedOptions[0].textContent}. Taps now land on the next ${quantize === 'bar' ? 'bar line' : quantize === 'half' ? 'half bar' : 'beat'}`); });
  const showFade = () => { $('#fadeInVal').textContent = Number($('#fadeIn').value).toFixed(1) + ' s'; $('#fadeOutVal').textContent = Number($('#fadeOut').value).toFixed(1) + ' s'; };
  $('#fadeIn').addEventListener('input', (e) => { fadeInSec = Number(e.target.value); showFade(); });
  $('#fadeOut').addEventListener('input', (e) => { fadeOutSec = Number(e.target.value); showFade(); });
  $('#vol').addEventListener('input', (e) => master && master.gain.setTargetAtTime(Number(e.target.value), ctx.currentTime, 0.05));
  $('#bright').addEventListener('input', (e) => send({ type: 'param', name: 'brightness', value: Number(e.target.value) }));
  /* A song that is being replaced keeps sounding on a bus of its own (a "ghost") while the next one loads and counts in, and fades out across the count-in. */
  const ghosts = new Set();
  function ghostAll(carry) { /* carry: ids of stems that go on sounding into the next song; they are left alone */
    if (!ctx) return null;
    cancelFinale();
    const gb = ctx.createGain(); gb.gain.value = 1; gb.connect(master);
    const g = { gb, voices: [] }, now = ctx.currentTime;
    for (const [id, st] of stems) {
      const v = st.voice; if (!v || (carry && carry.has(id))) continue;
      if (v.start > now + 0.05) { try { stopVoice(v, now + LEAD, st, 0.05); } catch {} st.voice = null; continue; } /* not audible yet: cancelled */
      try { /* the voice leaves its stem's chain for a copy of it (pack gain, pad volume, cutoff), so the stems can be rebuilt under it */
        const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.Q.value = st.filter.Q.value; f.frequency.value = st.filter.frequency.value;
        const gg = ctx.createGain(); gg.gain.value = st.bus.gain.value * st.xyGain.gain.value;
        v.g.disconnect(); v.g.connect(f); f.connect(gg); gg.connect(gb); g.voices.push(v);
      } catch { /* leave it to the normal stop */ }
      st.voice = null; st.stopUntil = 0;
    }
    ghosts.add(g); return g;
  }
  function ghostFadeTo(g, tEnd) { /* the old song fades to silence, arriving at tEnd (the new song's bar 1); then it is stopped and removed */
    if (!g || !ctx) return;
    const now = ctx.currentTime, end = Math.max(tEnd, now + 0.3);
    try { g.gb.gain.cancelScheduledValues(now); g.gb.gain.setValueAtTime(g.gb.gain.value, now); g.gb.gain.linearRampToValueAtTime(0, end); } catch {}
    for (const v of g.voices) for (const x of (v.srcs || [v.src])) { try { x.stop(end + 0.1); } catch {} }
    setTimeout(() => { try { g.gb.disconnect(); } catch {} ghosts.delete(g); }, (end - now + 0.6) * 1000);
  }
  function fadeStopAll() { /* STOP ALL: everything fades out over one second, right now, and the engine stays on air */
    const n = [...stems.values()].filter((s) => s.voice).length;
    send({ type: 'stopAll' }); desired = new Set();
    if (ctx) { cancelFinale(); for (const st of stems.values()) if (st.voice) { st.stopUntil = stopVoice(st.voice, ctx.currentTime + LEAD, st, 1); st.voice = null; } }
    for (const g of ghosts) ghostFadeTo(g, ctx.currentTime + 1); /* a song still fading under a count-in goes too */
    pendingStop = false; clearTimeout(stopTimer); songIdle(); return n;
  }
  $('#stopAll').addEventListener('click', () => {
    const n = fadeStopAll();
    toast('stop', 'ok', n ? `✓ Stopped ${n} stem${n > 1 ? 's' : ''} (1 s fade). Still on air.` : '✓ Nothing was playing');
    btnState($('#stopAll'), '✓ Stopped', 'ok'); tonight.current = null; renderTonight();
  });

  // ---------------- Tonight: the set list. Click a song: fade out the current one (1 s), load its fingerprint, start it after the two-bar count-in ----------------
  const tonight = { ready: null, name: '', items: [], current: null, loading: null, busy: false, secs: {}, total: 0 };
  const mmss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  function renderTonight() {
    const rows = $('#slRows'); if (!rows) return;
    rows.innerHTML = tonight.items.length ? tonight.items.map((it, i) => {
      const cls = tonight.loading === it.id ? 'load' : tonight.current === it.id ? 'cur' : it.ok ? '' : 'bad';
      const st = tonight.loading === it.id ? 'loading…' : tonight.current === it.id ? 'playing' : (tonight.ready === it.id ? 'loaded' : fp.pre && fp.pre.id === it.id ? 'ready' : (tonight.secs[it.id] ? 'played' : ''));
      return `<button data-i="${i}" class="${cls}" ${it.ok ? '' : 'disabled title="No fingerprint with this id"'}><span class="tn">${i + 1}. ${esc(it.name)}${it.mood ? ` · ${esc(it.mood)}` : ''}</span><span class="tt">${mmss(tonight.secs[it.id] || 0)}</span><span class="ts">${st || (it.ok ? 'ready' : 'missing')}</span></button>`;
    }).join('') : '<span class="muted">No songs. Add fingerprint ids to a file in setlists/.</span>';
    const t = $('#slTotal'); if (t) t.textContent = tonight.total ? `Total ${mmss(tonight.total)}` : '';
  }
  async function loadSetlist(name) {
    try { const d = await fpFetchJson(`/api/setlists/${name}`); tonight.name = d.name; tonight.items = d.items; } catch (e) { tonight.items = []; toast('tonight', 'err', `Set list: ${e.message}`); }
    renderTonight(); preloadFirst();
  }
  function loadingCue() { const p = $('#precount'); if (p) { p.hidden = false; p.innerHTML = '<div class="pccue">LOADING<small>next song</small></div>'; } } /* the screen answers the click at once */
  async function playSong(i) {
    const it = tonight.items[i]; if (!it || !it.ok || tonight.busy) return;
    if (!started) { toast('tonight', 'err', 'Press ON AIR first.'); return; }
    tonight.busy = true; tonight.loading = it.id; renderTonight(); loadingCue();
    try {
      const armed = activeNames(); /* what the performer switched on (the core synth, say) is kept for the next song */
      let ghost = null;
      let carry = new Set(), carryT0 = 0;
      if (songOn || precount || anyVoice()) { /* the song in the room keeps playing while the next one loads, then fades out across the count-in and is cut over at the new bar 1 */
        carry = await carryPlan(it.id, armed); carryT0 = t0; /* tracks both songs share carry on, without a fade */
        { const names = [...carry].map((c) => stems.get(c) && stems.get(c).def.name).filter(Boolean); toast('carry', carry.size ? 'ok' : 'work', carry.size ? `Carrying over, no fade: ${names.join(', ')}` : `Nothing carries over: ${carry.why || ''}`, 12000); }
        ghost = ghostAll(carry);
        if (carry.size) { for (const id of [...desired]) if (!carry.has(id)) send({ type: 'set', stem: id, on: false }); desired = new Set(carry); }
        else { send({ type: 'stopAll' }); desired = new Set(); }
        songIdle();
      }
      tonight.current = null;
      loadingCue(); /* the screen answers the click at once; the count-in can only begin when the song is loaded */
      try {
        if (tonight.ready === it.id) { tonight.ready = null; if (tonight.heldPlay && tonight.heldPlay.id === it.id) { fpApplyPlay(tonight.heldPlay.play, (k) => k === 'active'); tonight.heldPlay = null; } } /* (its instruments were held back when the engine went on air: they come on now) */ /* it was loaded when the engine went on air: nothing to load */
        else { tonight.ready = null; await fpLoad(it.id, carry.size ? { carry: true, t0: carryT0 } : undefined); }
        carryUnit = 0; for (const cid of carry) { const cs = stems.get(cid); if (cs && !cs.def.file && cs.buffer) carryUnit = Math.max(carryUnit, loopLen(cs)); }
        armNames(armed);
        await startSong();
      } catch (err) { if (ghost) ghostFadeTo(ghost, ctx.currentTime + 3); ghost = null; throw err; }
      if (ghost) ghostFadeTo(ghost, precount ? precount.t0 : ctx.currentTime + 3);
      tonight.current = it.id; preloadNext();
    } catch (e) { toast('tonight', 'err', `${it.name}: ${e.message}`, 9000); }
    finally { tonight.busy = false; tonight.loading = null; renderTonight(); if (!precount) { const p = $('#precount'); if (p) p.hidden = true; } }
  }
  /* Which of the playing stems go on sounding into the next song. A stem carries over when the next song wants it on, it is in a group a kit change does not
     touch (or the kit is the same), and its audio is the very same (same render key; for recorded loops, same tempo): then it just keeps playing, in phase. */
  async function carryPlan(id, armed) {
    const none = (why) => { const s = new Set(); s.why = why; return s; };
    try {
      const m = await fpGet(id), r = m.recipe, kd = await fpFetchJson('/api/kits');
      if (kd.base !== r.base) return none(`the next song uses another base pack (${r.base})`);
      const cur = (kd.current && kd.current.picks) || {}, want = r.picks || {}, mk = (x) => JSON.stringify(x || {});
      const samePicks = (cur.kit && cur.kit !== 'mix' ? cur.kit : null) === (want.kit || null) && (cur.melodic || null) === (want.melodic || null) && (cur.rhythmic || null) === (want.rhythmic || null) && mk(cur.mix) === mk(want.mix);
      if (!want.kit && !want.mix && !want.melodic && !want.rhythmic && samePicks && kd.current.composed) return none('the next song reloads the whole pack');
      const sameTime = r.tempo === cfg.tempo && r.beatsPerBar === cfg.beatsPerBar;
      const on = new Set([...armed, ...((r.play && r.play.active) || [])]), out = new Set(), sm = (m.audio && m.audio.stems) || {}, now = ctx.currentTime, why = [];
      for (const [sid, st] of stems) {
        const v = st.voice; if (!v || v.start > now + 0.05 || st.def.oneShot) continue;
        const nm = st.def.name;
        if (!on.has(nm)) { why.push(`${nm}: not on in the next song`); continue; }
        const grp = st.def.group;
        if (!(grp === 'core' || grp === 'nature' || samePicks)) { why.push(`${nm}: the next song has other ${grp} sounds`); continue; }
        if (st.def.file) { if (sameTime) out.add(sid); else why.push(`${nm}: the tempo changes`); continue; }
        const e = sm[sid];
        if (e && e.name === nm && st.buffer && st.buffer.rkey && st.buffer.rkey === e.renderKey) out.add(sid);
        else why.push(`${nm}: different audio (key, tempo or sound)`);
      }
      out.why = why.join('; ') || 'nothing is playing';
      return out;
    } catch (err) { return none(`could not check (${err.message})`); }
  }
  /* Preload: a song's audio is downloaded, checked and decoded in the background before it is clicked, so its start is quicker. One song ahead (it takes memory):
     the first song of the set list as soon as the engine is ON AIR, and after any song starts, the one after it. */
  function preloadItem(nx) {
    if (!ctx || !nx || !nx.ok || fp.busy || fp.preBusy || (fp.pre && fp.pre.id === nx.id)) return;
    fp.preBusy = true; fp.pre = null; fp.preId = nx.id;
    fp.preP = (async () => {
      try { const m = await fpGet(nx.id); const prep = await fpPrepare(m, true); fp.pre = { id: nx.id, ...prep }; renderTonight(); }
      catch { /* the song then loads the normal way when it is clicked */ }
      finally { fp.preBusy = false; fp.preP = null; }
    })();
  }
  function preloadNext() { const i = tonight.items.findIndex((x) => x.id === tonight.current); if (i >= 0) preloadItem(tonight.items[i + 1]); }
  function preloadFirst() { if (started && !tonight.current && !tonight.ready) preloadItem(tonight.items[0]); }
  $('#slRows').addEventListener('click', (e) => { const b = e.target.closest('button[data-i]'); if (b) playSong(Number(b.dataset.i)); });
  $('#slSel').addEventListener('change', (e) => { if (e.target.value) loadSetlist(e.target.value); });
  setInterval(() => { if (songOn && tonight.current) { tonight.secs[tonight.current] = (tonight.secs[tonight.current] || 0) + 1; tonight.total++; renderTonight(); } }, 1000);
  (async () => {
    const sel = $('#slSel');
    try {
      const d = await fpFetchJson('/api/setlists');
      sel.innerHTML = d.setlists.length ? d.setlists.map((n) => `<option>${esc(n)}</option>`).join('') : '<option value="">(no set lists: add a .txt file to setlists/)</option>';
      if (d.setlists.length) await loadSetlist(d.setlists[0]); else renderTonight();
    } catch (e) {
      sel.innerHTML = '<option value="">(set lists unavailable: restart the server)</option>'; /* an older server has no /api/setlists: the select would be empty and would not open */
      renderTonight();
    }
  })();
  $('#startSong').addEventListener('click', startSong);
  $('#regen').addEventListener('click', async () => { const k = $('#key').value, s0 = seed; key = k; varSeed.clear(); seed = Math.floor(Math.random() * 1e6); if (!(await regenerate(cfg.tempo, 'New variation', $('#regen')))) seed = s0; else saveSettingsSoon(); });
  $('#key').addEventListener('change', async () => { const prev = key; key = $('#key').value; if (!(await regenerate(cfg.tempo, `Key ${key}`, $('#key')))) { key = prev; $('#key').value = prev; } });
  $('#export').addEventListener('click', () => {
    let n = 0; toast('exp', 'work', 'Exporting WAV loops…'); btnState($('#export'), 'Exporting…', 'work');
    for (const st of stems.values()) {
      if (!st.buffer || st.def.file) continue; n++;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(ResonanceSynth.toWav(fullMix(st)));
      a.download = `${String(st.def.id).padStart(2, '0')}_${st.def.name.toLowerCase()}_${cfg.tempo}bpm_${key}_${st.def.bars}bars.wav`;
      a.click();
    }
    toast('exp', n ? 'ok' : 'err', n ? `✓ Exported ${n} WAV loop${n > 1 ? 's' : ''} (check your Downloads folder)` : 'Nothing to export: no generated stems loaded'); btnState($('#export'), n ? '✓ Exported' : 'Nothing to export', n ? 'ok' : 'err');
  });

  /* the exported loop of a stem with complexity layers is the full mix: base plus both layers at full */
  function fullMix(st) {
    if (!st.layers || !st.layers.length) return st.buffer;
    const out = new AudioBuffer({ length: st.buffer.length, numberOfChannels: 2, sampleRate: st.buffer.sampleRate });
    for (let ch = 0; ch < 2; ch++) { const d = out.getChannelData(ch); for (const b of [st.buffer, ...st.layers]) { const a = b.getChannelData(ch); for (let i = 0; i < d.length; i++) d[i] += a[i]; } }
    return out;
  }

  // Expose a tiny debug surface (used by automated tests).
  window.__engine = { get ctx() { return ctx; }, get slots() { return slots; }, get micro() { return slots.a && slots.a.micro; }, get t0() { return t0; }, stems, xyState, varSeed, settingsNow, beatLen, barLen, nextBoundary, get cfg() { return cfg; } };
  connect();
})();
