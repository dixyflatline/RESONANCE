#!/usr/bin/env node
// Build the audience page as a small static site that can live on Netlify (or any static host).
//   node tools/build-netlify.js --server wss://my-laptop.my-tailnet.ts.net [--out netlify-audience]
// The page loads from the static host (fast, permanent address, nothing heavy on the laptop); its live connection goes to --server,
// the tunnel that reaches server.js on the laptop. Then deploy the folder: drag it into Netlify (Deploys > drag and drop),
// or: npx netlify-cli deploy --prod --dir=netlify-audience
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
let server = opt('server', '').trim();
if (!server) { console.error('Usage: node tools/build-netlify.js --server wss://<tunnel address> [--out netlify-audience]'); process.exit(2); }
if (/^https?:\/\//.test(server)) server = server.replace(/^http/, 'ws'); // an https address is fine: the page needs wss
if (!/^wss?:\/\//.test(server)) server = 'wss://' + server;
try { new URL(server); } catch { console.error('Not a valid address: ' + server); process.exit(2); }
if (!/^wss:/.test(server)) console.warn('Warning: the page will be served over HTTPS, so phones need a wss:// address (a plain ws:// one is blocked by the browser).');

const pub = path.join(__dirname, '..', 'public');
const out = path.resolve(path.join(__dirname, '..'), opt('out', 'netlify-audience'));
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
fs.copyFileSync(path.join(pub, 'client.html'), path.join(out, 'index.html'));
for (const f of ['xy.js', 'roll.js', 'logo.png']) fs.copyFileSync(path.join(pub, f), path.join(out, f));
fs.writeFileSync(path.join(out, 'show-config.js'), `window.RESONANCE_SERVER = ${JSON.stringify(server.replace(/\/+$/, ''))};\n`);
// The page's own files may change on every deploy; the address file must never be cached stale.
fs.writeFileSync(path.join(out, '_headers'), '/show-config.js\n  Cache-Control: no-cache\n/index.html\n  Cache-Control: no-cache\n');
console.log(`Built ${out}\n  files: ${fs.readdirSync(out).join(', ')}\n  server address: ${server}\nDeploy that folder to Netlify; its address is the one for the QR code (PUBLIC_URL).`);
