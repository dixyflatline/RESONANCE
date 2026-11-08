#!/usr/bin/env python3
"""Imports the instruments you starred in the listening sheet as sound kits: soundkits/lib-<family>-<name>/ (git-ignored: personal samples, not for redistribution).
Usage: python3 tools/import-library.py <keepers.json> <catalog-raw.json> <Expansions folder> [--only "Inst name"]
Each kit holds one recorded voice: its zones (one velocity layer, ~100), loop points read from the WAV files, a level matched to the other instruments, and a category for the voice finder."""
import os, sys, json, re, struct, collections
import numpy as np
RULES = {"lowSplit": True, "followProg": True, "upperRub": True, "subOctave": False, "registerSplit": True}
CATEGORY = {'Keys': 'Keys', 'Organ': 'Keys', 'Bass': 'Bass', 'Guitars': 'Plucked & strummed', 'Plucks': 'Plucked & strummed', 'Percussion': 'Bells & mallets', 'Strings': 'Strings & orchestra', 'Brass': 'Brass & horns', 'Wind': 'Winds & flutes', 'Voice': 'Voices & choir', 'Leads': 'Synth leads', 'Synths': 'Synth leads', 'Pads': 'Pads & atmospheres', 'FX': 'Other'}
SLOT = {'Bass': 'bass', 'Keys': 'chords', 'Organ': 'chords', 'Pads': 'chords', 'Strings': 'chords', 'Brass': 'chords', 'Voice': 'chords', 'Wind': 'melodyA', 'Plucks': 'arp', 'Guitars': 'arp', 'Percussion': 'arp', 'Leads': 'melodyA', 'Synths': 'melodyA', 'FX': 'arp'}
STEREO = {'Pads', 'Strings', 'Brass', 'Voice', 'Leads', 'Synths', 'Organ', 'Keys', 'Wind'}
DECAY = {'Keys', 'Plucks', 'Guitars', 'Percussion'}  # decaying instruments: played through, not looped
SOFT = {'Pads', 'Strings', 'Brass', 'Voice', 'Wind'}
def readwav(p):
    b = open(p, 'rb').read(); pos = 12; fmt = data = None
    while pos + 8 <= len(b):
        cid = b[pos:pos+4]; sz = struct.unpack('<I', b[pos+4:pos+8])[0]
        if cid == b'fmt ': fmt = struct.unpack('<HHIIHH', b[pos+8:pos+24])
        elif cid == b'data': data = b[pos+8:pos+8+sz]
        pos += 8 + sz + (sz & 1)
    tag, ch, sr, _, _, bits = fmt
    if tag == 3: x = np.frombuffer(data, '<f4').astype(np.float32)
    elif bits == 16: x = np.frombuffer(data, '<i2').astype(np.float32) / 32768
    elif bits == 24:
        a = np.frombuffer(data[:len(data)//3*3], np.uint8).reshape(-1, 3).astype(np.int32); v = a[:,0] | (a[:,1]<<8) | (a[:,2]<<16); v = np.where(v >= 1<<23, v - (1<<24), v); x = (v / (1<<23)).astype(np.float32)
    else: x = (np.frombuffer(data, '<i4').astype(np.float64) / 2**31).astype(np.float32)
    return x[:len(x)//ch*ch].reshape(-1, ch), sr
def writewav(p, x, sr):
    pcm = (np.clip(x, -1, 1) * 32767).astype('<i2'); ch = pcm.shape[1]; d = pcm.tobytes()
    open(p, 'wb').write(b'RIFF' + struct.pack('<I', 36 + len(d)) + b'WAVEfmt ' + struct.pack('<IHHIIHH', 16, 1, ch, sr, sr * ch * 2, ch * 2, 16) + b'data' + struct.pack('<I', len(d)) + d)
def slug(s): return re.sub(r'[^a-z0-9]+', '-', s.lower()).strip('-')
def main():
    keepers = json.load(open(sys.argv[1])); keepers = keepers['keepers'] if isinstance(keepers, dict) else keepers
    cat = json.load(open(sys.argv[2])); root = sys.argv[3]; only = sys.argv[sys.argv.index('--only') + 1] if '--only' in sys.argv else None
    out_root = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'soundkits'); made = []
    ms = [r for r in cat if r['kind'] == 'multisample']
    for k in keepers:
        if only and k['inst'] != only: continue
        recs = [r for r in ms if r['family'] == k['family'] and r['inst'] == k['inst'] and r['exp'] == k['pack']] or [r for r in ms if r['family'] == k['family'] and r['inst'] == k['inst']]
        vels = sorted(set(r.get('vel') or 0 for r in recs)); target = min(vels, key=lambda v: abs(v - 100)) if len(vels) > 1 and any(vels) else vels[0]
        by = {}
        for r in recs:
            if (r.get('vel') or 0) == target: by.setdefault(r['midi'], r)
        if not by:
            for r in recs: by.setdefault(r['midi'], r)
        fam = k['family']; kid = f"lib-{slug(fam)}-{slug(k['inst'])}"; d = os.path.join(out_root, kid); os.makedirs(d, exist_ok=True)
        loaded = {}; rms = []
        for m, r in sorted(by.items()):
            x, sr = readwav(os.path.join(root, r['rel']))
            if fam not in STEREO or x.shape[1] == 1: x = x.mean(1, keepdims=True)
            loaded[m] = (x, sr, r); mid = x[int(0.1 * sr):int(1.1 * sr)]; rms.append(np.sqrt((mid ** 2).mean() + 1e-12))
        scale = float(np.clip(0.07 / np.median(rms), 0.1, 8)) if rms else 1  # about -23 dBFS for the first second
        roots = sorted(loaded); zones = []; has_loop = False
        for i, m in enumerate(roots):
            x, sr, r = loaded[m]; loop = r.get('loops') and r['loops'][0]; lp = None
            if loop and loop[1] > loop[0] + 200 and fam not in DECAY: lp = (loop[0] / sr, min(loop[1], len(x) - 1) / sr); has_loop = True
            cap = (max(lp[1] + 0.3, 1.0) if lp else 6.0); n = min(len(x), int(cap * sr)); y = x[:n] * scale
            fade = int(min(0.3, n / sr / 4) * sr)
            if n < len(x) or True: y[-fade:] *= np.linspace(1, 0, fade)[:, None]
            fn = f"{m:03d}-{slug(k['inst'])}.wav"; writewav(os.path.join(d, fn), y, sr)
            lo = 21 if i == 0 else (roots[i-1] + m) // 2 + 1; hi = 108 if i == len(roots) - 1 else (m + roots[i+1]) // 2
            z = {"file": fn, "root": m, "lo": lo, "hi": hi}
            if lp: z["loopStart"] = round(lp[0], 4); z["loopEnd"] = round(lp[1], 4)
            zones.append(z)
        v = {"voice": "sample", "name": k['inst'], "gain": 1.5, "loop": has_loop, "attack": 0.25 if fam in SOFT else 0.005, "release": 0.6 if fam in SOFT else 0.25 if fam in DECAY else 0.15,
             "range": [max(12, roots[0] - 5), min(120, roots[-1] + 5)], "zones": zones}
        if fam in DECAY: v["feel"] = "keys"
        kit = {"name": f"Library: {k['inst']}", "description": f"{k['inst']} from {k['pack']}. Your purchased samples: personal use only, git-ignored, not for redistribution.", "order": 70, "category": CATEGORY[fam], "rules": RULES, "voices": {SLOT[fam]: v}}
        json.dump(kit, open(os.path.join(d, 'kit.json'), 'w'), indent=2)
        sz = sum(os.path.getsize(os.path.join(d, f)) for f in os.listdir(d)); made.append((kid, len(zones), sz))
        print(f"{kid:46} {len(zones):3} zones  {sz/1e6:5.1f} MB  slot={SLOT[fam]} loop={has_loop} scale={scale:.2f}", flush=True)
    print('kits', len(made), 'total MB', round(sum(m[2] for m in made) / 1e6, 1))
main()
