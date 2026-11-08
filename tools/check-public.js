#!/usr/bin/env node
// Check that a public address reaches this show, the way a phone in the audience would.
//   node tools/check-public.js <the show's tunnel address> [--page=<the Netlify page address>] [--key=ENGINE_KEY] [--pings=10]
// --page: also check that the audience page hosted elsewhere (Netlify) loads and points at this show's address.
// Run it from any device or network (best: a phone's hotspot with the Wi-Fi of this machine off).
// It checks: the audience page loads, a phone can open the WebSocket and get the show's settings, the round-trip time,
// and that everything except the audience page stays closed to strangers (the server must run with PUBLIC_URL and ENGINE_KEY).
// The key is optional; give it to also check that the operator can get in. Note: use a throwaway wrong key never; 5 wrong keys lock an address out for a minute.
const { WebSocket } = require('ws');

const args = process.argv.slice(2);
const base = (args.find((a) => /^https?:\/\//.test(a)) || '').replace(/\/+$/, '');
const opt = (n, d) => { const a = args.find((x) => x.startsWith('--' + n + '=')); return a ? a.slice(n.length + 3) : d; };
const key = opt('key', '');
const pings = Number(opt('pings', 10)) || 10;
const page = opt('page', '').replace(/\/+$/, '');
if (!base) { console.error('Usage: node tools/check-public.js <tunnel address> [--page=<Netlify page>] [--key=ENGINE_KEY] [--pings=10]'); process.exit(2); }
const wsBase = base.replace(/^http/, 'ws');

let failed = 0, warned = 0;
const ok = (m) => console.log('  ok    ' + m);
const bad = (m) => { failed++; console.log('  FAIL  ' + m); };
const warn = (m) => { warned++; console.log('  warn  ' + m); };

function open(query, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${wsBase}/ws?${query}`);
    const t = setTimeout(() => { ws.terminate(); resolve({ ws, error: 'timed out' }); }, timeoutMs);
    ws.on('open', () => { clearTimeout(t); resolve({ ws }); });
    ws.on('close', (code) => { clearTimeout(t); resolve({ ws, closed: code }); });
    ws.on('error', (e) => { clearTimeout(t); resolve({ ws, error: e.message }); });
  });
}
const firstMessage = (ws, type, ms = 8000) => new Promise((resolve) => {
  const t = setTimeout(() => resolve(null), ms);
  ws.on('message', (d) => { try { const m = JSON.parse(d); if (m.type === type) { clearTimeout(t); resolve(m); } } catch { /* ignore */ } });
});

(async () => {
  console.log(`Checking ${base}\n`);

  // 1. The audience page
  try {
    const t0 = Date.now(); const r = await fetch(base + '/', { redirect: 'follow' }); const body = await r.text();
    if (r.ok && /<html/i.test(body)) ok(`audience page loads (${Date.now() - t0} ms, ${(body.length / 1024).toFixed(0)} KB)`); else bad(`audience page answered ${r.status}`);
    if (!/^https:/.test(base)) warn('the address is not HTTPS: phones may refuse some features, and a tunnel normally gives HTTPS');
  } catch (e) { bad('audience page unreachable: ' + e.message); }

  // 1b. The audience page hosted elsewhere (Netlify) points at this show
  if (page) {
    try {
      const r = await fetch(page + '/'); const html = await r.text();
      if (!r.ok || !/<html/i.test(html)) bad(`the hosted page answered ${r.status}`);
      else {
        const c = await (await fetch(page + '/show-config.js', { cache: 'no-store' })).text();
        const host = new URL(base).host;
        if (c.includes(host)) ok(`hosted page loads and points at ${host}`); else bad(`the hosted page's show-config.js does not point at ${host}: rebuild it with tools/build-netlify.js --server ${wsBase}`);
      }
    } catch (e) { bad('hosted page unreachable: ' + e.message); }
  }

  // 2. A phone joins (the audience gate starts CLOSED in public mode: it opens when you press Start on the engine)
  let phone = await open('role=client');
  let gateClosed = false;
  if (phone.closed === 4004) { gateClosed = true; warn('the audience gate is CLOSED, so phones are told to wait. That is right before the show; press Start on the engine (or click the Audience pill) to test a full join.'); }
  else if (phone.error || phone.closed) bad(`a phone could not open the WebSocket (${phone.error || 'closed ' + phone.closed})`);
  else {
    const cfg = await firstMessage(phone.ws, 'config');
    if (cfg) {
      ok(`a phone can join and gets the settings (${cfg.stems ? cfg.stems.length : '?'} instruments, ${cfg.tempo} BPM)`);
      if (cfg.publicUrl) ok(`server PUBLIC_URL is ${cfg.publicUrl}${cfg.publicUrl.replace(/\/$/, '') === base ? '' : ' (differs from the address checked)'}`);
      else warn('server has no PUBLIC_URL: the engine QR code would still show the Wi-Fi address');
      if (cfg.lanUrls && cfg.lanUrls.length) warn('the server tells phones its Wi-Fi addresses: it is not in public mode (set PUBLIC_URL)');
    } else bad('connected, but no settings arrived');
  }

  // 3. Round trip: a WebSocket ping when a phone is in; otherwise the time to be told "closed"
  {
    const rtts = [];
    if (!gateClosed && phone.ws && phone.ws.readyState === 1) {
      let t0 = 0; phone.ws.on('pong', () => rtts.push(Date.now() - t0));
      for (let i = 0; i < pings; i++) { t0 = Date.now(); phone.ws.ping(); await new Promise((r) => setTimeout(r, 300)); }
    } else {
      for (let i = 0; i < pings; i++) { const t0 = Date.now(); const o = await open('role=client'); if (o.closed === 4004) rtts.push(Date.now() - t0); await new Promise((r) => setTimeout(r, 200)); }
    }
    if (rtts.length) {
      const s = [...rtts].sort((a, b) => a - b), med = s[Math.floor(s.length / 2)], max = s[s.length - 1];
      (med < 250 ? ok : warn)(`round trip: median ${med} ms, worst ${max} ms (${rtts.length}/${pings} answered)`);
    } else bad('no answers came back');
  }
  if (phone.ws) try { phone.ws.close(); } catch { /* gone */ }

  // 4. Everything except the audience page stays closed to strangers
  const closedTo = async (path, what) => {
    try { const r = await fetch(base + path, { redirect: 'manual' }); if (path === '/rehearsal' && r.status === 200 && /^(localhost|127\.|\[::1\])/.test(new URL(base).host)) warn('/rehearsal opens here because you are testing from this machine (it only shows a key box). Test again with the public address.'); else if (r.status === 404 || r.status === 401 || r.status === 403) ok(`closed to strangers: ${what}`); else bad(`${what} answered ${r.status} to a stranger: is the server in public mode (PUBLIC_URL and ENGINE_KEY set)?`); }
    catch (e) { warn(`could not test ${what}: ${e.message}`); }
  };
  await closedTo('/rehearsal', '/rehearsal');
  await closedTo('/engine', 'the engine page');
  await closedTo('/soundkits/analog.json', 'the sound kits');
  await closedTo('/packs/', 'the sample packs');
  await closedTo('/api/packs', '/api/packs');
  await closedTo('/api/state', '/api/state');
  await closedTo('/config.json', 'config.json');
  try { const r = await fetch(base + '/%E0%A4%A'); if (r.status < 500) ok('a malformed address is refused politely'); else bad('a malformed address got ' + r.status); } catch (e) { bad('a malformed address broke the connection: ' + e.message); }
  try { const r = await fetch(base + '/', { redirect: 'manual' }); r.ok ? ok('and the server is still up afterwards') : bad('server answered ' + r.status + ' after a malformed address'); } catch (e) { bad('the server stopped answering after a malformed address: ' + e.message); }
  const eng = await open('role=engine&standby=1');
  if (!eng.error && !eng.closed) eng.closed = await new Promise((res) => { eng.ws.on('close', (c) => res(c)); setTimeout(() => res(0), 1500); }); // the server accepts the upgrade, then closes with 4001
  if (eng.closed === 4001) ok('the engine socket refuses a connection without the key');
  else if (!eng.error && !eng.closed) { bad('the engine socket opened WITHOUT a key: set ENGINE_KEY on the server before a public show'); eng.ws.close(); }
  else warn(`engine socket test unclear (${eng.error || 'closed ' + eng.closed})`);
  const lis = await open('role=listener');
  if (!lis.error && !lis.closed) lis.closed = await new Promise((res) => { lis.ws.on('close', (c) => res(c)); setTimeout(() => res(0), 1500); });
  if (lis.closed === 4003) ok('the listening socket is closed to strangers'); else warn('the listening socket is open to strangers (harmless, but public mode closes it)');

  // 5. With the key, the operator can get in
  if (key) {
    const e2 = await open('role=engine&standby=1&key=' + encodeURIComponent(key));
    if (!e2.error && !e2.closed) { ok('the engine socket accepts your key'); e2.ws.close(); } else bad('the engine socket rejected your key (' + (e2.error || e2.closed) + ')');
    try { const r = await fetch(base + '/api/state', { headers: { 'x-engine-key': key } }); r.ok ? ok('the operator pages accept your key') : bad('/api/state with your key answered ' + r.status); } catch (e) { bad('key test failed: ' + e.message); }
  }

  console.log(`\n${failed ? 'NOT READY' : 'READY'}: ${failed} failed, ${warned} warning(s)`);
  process.exit(failed ? 1 : 0);
})();
