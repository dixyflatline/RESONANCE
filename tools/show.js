#!/usr/bin/env node
// One command for a public show:  npm run show
// Makes a fresh ENGINE_KEY, starts the server in public mode, starts the Cloudflare tunnel, waits until both are up,
// and opens the engine page in your browser with the key. Press Start on that page to open the room to the audience.
// Ctrl-C stops everything.
//   npm run show -- --no-tunnel        server only (practice at home, no internet needed)
//   npm run show -- --no-open          do not open the browser
//   npm run show -- --browser=chrome   open the engine in another browser (firefox is the default; safari, chrome, brave, edge, or 'default' for the system's)
//   npm run show -- --verbose         show every server log line (by default only warnings, the gate and the engine)
//   npm run show -- --key=<key>        reuse a key instead of making a new one (at least 20 characters)
// Settings (environment): RESONANCE_BROWSER (same as --browser), PUBLIC_URL (default https://play.01melody.com), PORT (default 8080), TUNNEL_NAME (default resonance)
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cleanup = require('./cleanup');

const args = process.argv.slice(2);
const flag = (n) => args.includes('--' + n);
const opt = (n) => { const a = args.find((x) => x.startsWith('--' + n + '=')); return a ? a.slice(n.length + 3) : ''; };
const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PORT) || 8080;
const PUBLIC_URL = process.env.PUBLIC_URL || 'https://play.01melody.com';
const TUNNEL = process.env.TUNNEL_NAME || 'resonance';
const KEY = opt('key') || crypto.randomBytes(24).toString('base64url');
const useTunnel = !flag('no-tunnel');
const BROWSER = (opt('browser') || process.env.RESONANCE_BROWSER || 'firefox').trim(); // the engine opens in Firefox unless told otherwise; 'default' = the system's default browser
const say = (m) => console.log('\n' + m);
const die = (m) => { console.error('\n' + m + '\n'); process.exit(1); };

if (KEY.length < 20) die('The key must be at least 20 characters. Leave out --key to make a new one.');
if (useTunnel) {
  if (spawnSync('cloudflared', ['--version'], { stdio: 'ignore' }).error) die('cloudflared is not installed. Install it with:  brew install cloudflared\n(Or practise without the internet:  npm run show -- --no-tunnel)');
  if (!fs.existsSync(path.join(os.homedir(), '.cloudflared', 'config.yml'))) die('~/.cloudflared/config.yml is missing. Follow docs/CLOUDFLARE-SETUP.md, Part 4.');
}

const kids = [];
let stopping = false;
function stopAll(code) { if (stopping) return; stopping = true; say('Stopping the show…'); for (const k of kids) { try { k.kill('SIGTERM'); } catch { /* gone */ } } try { cleanup.onStop({ port: PORT, kids, tunnel: useTunnel ? TUNNEL : '' }); } catch (e) { console.error('[cleanup] ' + e.message); } process.exit(code || 0); } /* the children are stopped for good (the server, the tunnel), the port is checked and temp files removed */
process.on('SIGINT', () => stopAll(0)); process.on('SIGTERM', () => stopAll(0));

function run(label, cmd, cmdArgs, env, onLine, quiet) {
  const p = spawn(cmd, cmdArgs, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const feed = (d) => { for (const line of String(d).split(/\r?\n/)) { if (!line.trim()) continue; if (flag('verbose') || !quiet || /error|warn|fail|cleanup|not available|in use|public mode|gate|audience|locked|refused|rejected|engine (connected|disconnected)|restart|exit|crash|key/i.test(line)) console.log(`[${label}] ${line}`); if (onLine) onLine(line); } };
  p.stdout.on('data', feed); p.stderr.on('data', feed);
  p.on('exit', (c) => { if (!stopping) { console.error(`\n[${label}] stopped (${c}). Stopping everything.\n`); stopAll(1); } });
  kids.push(p); return p;
}

/** Opens the engine page in the chosen browser; if that browser is not installed, falls back to the system's default one. */
function openPage(url) {
  const launch = (cmd, a, done) => { let p; try { p = spawn(cmd, a, { stdio: 'ignore', detached: true }); } catch { return done(false); } p.on('error', () => done(false)); p.on('exit', (c) => done(c === 0)); p.unref(); };
  const system = () => process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  const useDefault = () => { const [c, a] = system(); launch(c, a, () => { /* nothing more to try: open the address by hand */ }); };
  if (/^default$/i.test(BROWSER)) return useDefault();
  const MAC = { firefox: 'Firefox', chrome: 'Google Chrome', safari: 'Safari', brave: 'Brave Browser', edge: 'Microsoft Edge' };
  const name = MAC[BROWSER.toLowerCase()] || BROWSER;
  const [c, a] = process.platform === 'darwin' ? ['open', ['-a', name, url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', BROWSER.toLowerCase(), url]] : [BROWSER.toLowerCase(), [url]];
  launch(c, a, (ok) => { if (!ok) { console.log(`\n  Could not open ${name}; opening the default browser instead.\n`); useDefault(); } });
}

async function waitFor(fn, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await fn()) return true; } catch { /* not yet */ } await new Promise((r) => setTimeout(r, 400)); } return false; }

(async () => {
  try { cleanup.sweepTemp(); cleanup.sweepTunnel(useTunnel ? TUNNEL : ''); } catch { /* the server's own start-up cleanup follows */ }
  say(`Starting the server (public mode, ${PUBLIC_URL})…`);
  run('server', process.execPath, [path.join('tools', 'run.js')], { ENGINE_KEY: KEY, PUBLIC_URL, PORT: String(PORT) }, null, true);
  const up = await waitFor(async () => (await fetch(`http://127.0.0.1:${PORT}/api/status`, { headers: { 'x-engine-key': KEY } })).ok, 20000);
  if (!up) { console.error('\nThe server did not come up in 20 seconds. Read the [server] lines above.\n'); return stopAll(1); }
  say('Server is up.');

  let tunnelUp = !useTunnel;
  if (useTunnel) {
    say('Starting the tunnel…');
    run('tunnel', 'cloudflared', ['tunnel', 'run', TUNNEL], {}, (l) => { if (/Registered tunnel connection|Connection .* registered/i.test(l)) tunnelUp = true; });
    if (!(await waitFor(async () => tunnelUp, 30000))) console.error('\nWarning: the tunnel has not confirmed a connection after 30 s. If this venue blocks outbound port 7844, tether the laptop to your phone. See docs/CLOUDFLARE-SETUP.md.\n');
    else say('Tunnel connected.');
  }

  const engineUrl = `http://localhost:${PORT}/engine?key=${KEY}`;
  if (!flag('no-open')) openPage(engineUrl);
  console.log(`
  ================================================================
   RESONANCE is ready${useTunnel ? '' : ' (no tunnel: this laptop and its Wi-Fi only)'}.

   Engine page (opened in ${/^default$/i.test(BROWSER) ? 'your default browser' : BROWSER}):
     ${engineUrl}
   Audience:  ${useTunnel ? PUBLIC_URL : 'same Wi-Fi only, see the QR code in the engine menu'}
   Key for this show (keep it private):  ${KEY}

   1. On the engine page, press START. That opens the room to the audience.
   2. The "Audience" pill in the header shows who is in; click it to open or close the room.
   3. Afterwards: Ctrl-C here. The room also closes by itself 15 minutes after the engine goes away.
  ================================================================
`);
  if (useTunnel) console.log('  Before doors open, from another network:  npm run check-public -- ' + PUBLIC_URL + ' --key=' + KEY + '\n');
})();
