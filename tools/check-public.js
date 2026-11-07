#!/usr/bin/env node
// Check that a public address reaches this show, the way a phone in the audience would.
//   node tools/check-public.js <the show's tunnel address> [--page=<the Netlify page address>] [--key=ENGINE_KEY] [--pings=10]
// --page: also check that the audience page hosted elsewhere (Netlify) loads and points at this show's address.
// Run it from any device or network (best: a phone's hotspot with the Wi-Fi of this machine off).
// It checks: the audience page loads, a phone can open the WebSocket and get the show's settings, the round-trip time,
// and that the operator tools stay closed to strangers (set ENGINE_KEY on the server for a public show).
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

  // 2. A phone joins
  let phone = await open('role=client');
  if (phone.error || phone.closed) bad(`a phone could not open the WebSocket (${phone.error || 'closed ' + phone.closed})`);
  else {
    const cfg = await firstMessage(phone.ws, 'config');
    if (cfg) {
      ok(`a phone can join and gets the settings (${cfg.stems ? cfg.stems.length : '?'} instruments, ${cfg.tempo} BPM)`);
      if (cfg.publicUrl) ok(`server PUBLIC_URL is ${cfg.publicUrl}${cfg.publicUrl.replace(/\/$/, '') === base ? '' : ' (differs from the address checked)'}`);
      else warn('server has no PUBLIC_URL: the engine QR code would still show the Wi-Fi address');
    } else bad('connected, but no settings arrived');
    phone.ws.close();
  }

  // 3. Round trip, over the listening socket (answers clock requests)
  const ls = await open('role=listener');
  if (ls.error || ls.closed) bad('could not open the clock socket: ' + (ls.error || ls.closed));
  else {
    const rtts = [];
    ls.ws.on('message', (d) => { try { const m = JSON.parse(d); if (m.type === 'time') rtts.push(Date.now() - m.c); } catch { /* ignore */ } });
    for (let i = 0; i < pings; i++) { ls.ws.send(JSON.stringify({ type: 'time', c: Date.now() })); await new Promise((r) => setTimeout(r, 250)); }
    await new Promise((r) => setTimeout(r, 600));
    if (rtts.length) {
      const s = [...rtts].sort((a, b) => a - b), med = s[Math.floor(s.length / 2)], max = s[s.length - 1];
      (med < 250 ? ok : warn)(`round trip: median ${med} ms, worst ${max} ms (${rtts.length}/${pings} answered)`);
    } else bad('no clock answers came back');
    ls.ws.close();
  }

  // 4. Operator tools stay closed to strangers
  try {
    const r = await fetch(base + '/rehearsal', { redirect: 'manual' });
    if (r.status === 404) ok('/rehearsal is closed without the key'); else bad(`/rehearsal answered ${r.status} without the key`);
  } catch (e) { warn('could not test /rehearsal: ' + e.message); }
  const eng = await open('role=engine&standby=1');
  if (!eng.error && !eng.closed) eng.closed = await new Promise((res) => { eng.ws.on('close', (c) => res(c)); setTimeout(() => res(0), 1500); }); // the server accepts the upgrade, then closes with 4001
  if (eng.closed === 4001) ok('the engine socket refuses a connection without the key');
  else if (!eng.error && !eng.closed) { bad('the engine socket opened WITHOUT a key: set ENGINE_KEY on the server before a public show'); eng.ws.close(); }
  else warn(`engine socket test unclear (${eng.error || 'closed ' + eng.closed})`);

  // 5. With the key, the operator can get in
  if (key) {
    const e2 = await open('role=engine&standby=1&key=' + encodeURIComponent(key));
    if (!e2.error && !e2.closed) { ok('the engine socket accepts your key'); e2.ws.close(); } else bad('the engine socket rejected your key (' + (e2.error || e2.closed) + ')');
  }

  console.log(`\n${failed ? 'NOT READY' : 'READY'}: ${failed} failed, ${warned} warning(s)`);
  process.exit(failed ? 1 : 0);
})();
