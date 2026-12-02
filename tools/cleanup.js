// Cleanup for starting and stopping the show (used by `npm start` = tools/run.js and `npm run show` = tools/show.js).
//   on start: a server of THIS project that is still running (a closed terminal, a crashed run) is stopped so the port is free; leftover
//             temp files from an interrupted save are removed; an orphaned tunnel of ours is stopped.
//   on stop : the server (and tunnel) are stopped, anything that will not leave is killed, and the temp files are removed again.
// It only ever stops processes it can tell are this project's own (the command line names this folder's server.js / tools/run.js /
// tools/show.js, or it is the tunnel started by the show). Anything else holding the port is left alone and reported.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { const t = Date.now() + ms; while (Date.now() < t) { /* wait */ } } };
const sh = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const say = (m) => console.log('[cleanup] ' + m);

const commandOf = (pid) => sh('ps', ['-o', 'command=', '-p', String(pid)]).trim();
const parentOf = (pid) => Number(sh('ps', ['-o', 'ppid=', '-p', String(pid)]).trim()) || 0;
const cwdOf = (pid) => { const l = sh('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']).split('\n').find((x) => x.startsWith('n')); return l ? l.slice(1) : ''; };
const same = (a, b) => { try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return a === b; } };

/** Is this process one of this project's own (server, supervisor or show script)? */
function isOurs(pid) {
  const cmd = commandOf(pid); if (!cmd) return false;
  if (cmd.includes(ROOT)) return /server\.js|tools[\\/](run|show)\.js/.test(cmd);
  return /(^|\s)(node|\S*\/node)\s+(\S*[\\/])?(server\.js|tools[\\/]run\.js|tools[\\/]show\.js)/.test(cmd) && same(cwdOf(pid), ROOT);
}

/** Stop a process: politely first, then for good after `graceMs`. */
function stopPid(pid, graceMs = 4000) {
  try { process.kill(pid, 'SIGTERM'); } catch { return true; }
  const end = Date.now() + graceMs;
  while (Date.now() < end && alive(pid)) sleep(100);
  if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } sleep(300); }
  return !alive(pid);
}

const listeners = (port) => [...new Set(sh('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN']).split('\n').map((x) => Number(x.trim())).filter(Boolean))];

/** Make `port` free. Stops this project's own leftover servers; reports (and leaves) anything else. Returns true when the port is free. */
function freePort(port) {
  const pids = listeners(port).filter((p) => p !== process.pid);
  if (!pids.length) return true;
  let free = true;
  for (const pid of pids) {
    if (isOurs(pid)) {
      /* its supervisor (npm start) would start it again: stop that first */
      const parent = parentOf(pid); if (parent > 1 && parent !== process.pid && isOurs(parent)) { say(`stopping the old supervisor (pid ${parent})`); stopPid(parent, 2000); }
      say(`port ${port} is held by an earlier copy of this server (pid ${pid}): stopping it`);
      if (!stopPid(pid)) { say(`could not stop pid ${pid}`); free = false; }
    } else { say(`port ${port} is held by another program (pid ${pid}: ${commandOf(pid).slice(0, 90)}). Not touching it: stop it yourself or use another PORT.`); free = false; }
  }
  return free && !listeners(port).filter((p) => p !== process.pid).length;
}

/** Leftovers of interrupted saves (the server writes "<file>.tmp" and renames it). */
function sweepTemp() {
  let n = 0;
  for (const dir of ['public', 'state', 'licks', 'favorites', 'soundkits', 'grooves', 'setlists', 'fingerprints']) {
    let names = []; try { names = fs.readdirSync(path.join(ROOT, dir)); } catch { continue; }
    for (const f of names) if (/\.tmp$/.test(f)) { try { fs.rmSync(path.join(ROOT, dir, f), { force: true }); n++; } catch { /* in use */ } }
  }
  if (n) say(`removed ${n} leftover temp file${n > 1 ? 's' : ''}`);
}

/** An orphaned tunnel from an earlier show (its parent is gone), so the tunnel does not point at a dead server. */
function sweepTunnel(name) {
  if (!name) return;
  for (const line of sh('pgrep', ['-fl', `cloudflared.*tunnel.*run.*${name}`]).split('\n')) {
    const pid = Number(line.trim().split(/\s+/)[0]); if (!pid || pid === process.pid) continue;
    if (parentOf(pid) <= 1) { say(`stopping an orphaned tunnel from an earlier show (pid ${pid})`); stopPid(pid, 3000); }
  }
}

/** Before starting. Returns false when the port could not be freed (the caller should say so and not start). */
function onStart({ port, tunnel } = {}) {
  sweepTemp(); sweepTunnel(tunnel);
  const ok = freePort(port || Number(process.env.PORT) || 8080);
  return ok;
}

/** After stopping. `kids` = child processes (ChildProcess objects) to be sure of. */
function onStop({ port, kids = [], tunnel } = {}) {
  for (const k of kids) { try { if (k.pid && alive(k.pid)) stopPid(k.pid, 2500); } catch { /* gone */ } }
  freePort(port || Number(process.env.PORT) || 8080); sweepTunnel(tunnel); sweepTemp();
}

module.exports = { onStart, onStop, freePort, sweepTemp, sweepTunnel, isOurs };
