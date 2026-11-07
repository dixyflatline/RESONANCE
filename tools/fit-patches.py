"""Fits the built-in FM and analog-style voices (public/synth.js: FM_PATCHES, OD_PATCHES) to recordings in a sample pack the user owns.
A model of the synth is tuned (random search + hill climb) until its band-by-band spectrum over time matches the recording. Only the fitted numbers are used; no audio is copied.
Usage: python3 tools/fit-patches.py fm|an   (reads refs/*.WAV: Orange EP, Raindrops, Koto, Metalizer; MS20 Starbuck, MD Sheriff, PRO5 Hooded, MS20 Seascape, each at MIDI 61)"""
import numpy as np, struct, glob, os
def readwav(p):
    b = open(p, 'rb').read(); pos = 12; fmt = data = None
    while pos + 8 <= len(b):
        cid = b[pos:pos+4]; sz = struct.unpack('<I', b[pos+4:pos+8])[0]
        if cid == b'fmt ': fmt = struct.unpack('<HHIIHH', b[pos+8:pos+24])
        elif cid == b'data': data = b[pos+8:pos+8+sz]
        pos += 8 + sz + (sz & 1)
    tag, ch, sr, _, _, bits = fmt
    if tag == 3: x = np.frombuffer(data, '<f4').astype(np.float64)
    elif bits == 16: x = np.frombuffer(data, '<i2').astype(np.float64) / 32768
    elif bits == 24:
        a = np.frombuffer(data[:len(data)//3*3], np.uint8).reshape(-1, 3).astype(np.int64); v = a[:,0] | (a[:,1]<<8) | (a[:,2]<<16); v = np.where(v >= 1<<23, v - (1<<24), v); x = v / (1<<23)
    else: x = np.frombuffer(data, '<i4').astype(np.float64) / 2**31
    x = x[:len(x)//ch*ch].reshape(-1, ch).mean(1); return x, sr

import copy, numpy as np, json, sys, time, glob, os
SR = 22050
EDGES = np.geomspace(100, 10000, 41); TIMES = np.array([0.03, 0.1, 0.2, 0.35, 0.6, 0.9, 1.3, 1.8, 2.5, 3.5])
def resample(x, sr):
    if sr == SR: return x
    n = int(len(x) * SR / sr); return np.interp(np.linspace(0, len(x) - 1, n), np.arange(len(x)), x)
def feat_td(x, dur):
    out = []; N = 4096; w = np.hanning(N)
    for t in TIMES:
        if t > dur: break
        i = int(t * SR); seg = x[i:i + N]
        if len(seg) < N: seg = np.pad(seg, (0, N - len(seg)))
        P = np.abs(np.fft.rfft(seg * w)) ** 2; fr = np.fft.rfftfreq(N, 1 / SR)
        out.append([P[(fr >= EDGES[b]) & (fr < EDGES[b + 1])].sum() for b in range(40)])
    return np.array(out)
def todb(E, ref): return 10 * np.log10(E / ref + 1e-10)
def dist(Em, Et):
    n = min(len(Em), len(Et))
    a = np.maximum(todb(Em[:n], Em[:n].max() + 1e-30), -70); b = np.maximum(todb(Et[:n], Et[:n].max()), -70)
    # weight loud bands more (perceptually relevant)
    wgt = 0.3 + 0.7 * np.clip((b + 70) / 70, 0, 1)
    return float(np.sqrt((wgt * (a - b) ** 2).mean()))
rng = np.random.default_rng(1)
# ---------------- FM (two operator pairs) ----------------
def fm_render(p, f0, dur):
    t = np.arange(int(dur * SR)) / SR; out = np.zeros_like(t)
    for (c, m, I0, Isus, tI, L, ta, tr) in p['pairs']:
        I = Isus + (I0 - Isus) * np.exp(-t / max(tI, 1e-3))
        a = np.exp(-t / max(ta, 1e-3)) * (1 - np.exp(-t / 0.003))
        out += L * a * np.sin(2 * np.pi * f0 * c * t + I * np.sin(2 * np.pi * f0 * m * t))
    return out
RAT = [0.5, 1, 2, 3, 4, 5, 6, 7, 10, 14]
def fm_rand():
    pr = []
    for k in range(2):
        pr.append([rng.choice([1, 1, 2]) if k else 1, rng.choice(RAT), rng.uniform(0, 5), rng.uniform(0, 1.5), 10 ** rng.uniform(-1.3, 0.7), rng.uniform(0.2, 1), 10 ** rng.uniform(-1, 0.8), 0])
    return {'pairs': pr}
def fm_mut(p):
    q = copy.deepcopy(p); 
    for pr in q['pairs']:
        if rng.random() < 0.5: pr[2] = max(0, pr[2] + rng.normal(0, 0.6))
        if rng.random() < 0.3: pr[3] = max(0, pr[3] + rng.normal(0, 0.3))
        if rng.random() < 0.4: pr[4] = float(np.clip(pr[4] * np.exp(rng.normal(0, 0.4)), 0.05, 6))
        if rng.random() < 0.4: pr[5] = float(np.clip(pr[5] + rng.normal(0, 0.15), 0.02, 1.2))
        if rng.random() < 0.4: pr[6] = float(np.clip(pr[6] * np.exp(rng.normal(0, 0.35)), 0.1, 8))
        if rng.random() < 0.08: pr[1] = rng.choice(RAT)
    if rng.random() < 0.05: q['pairs'][1][0] = rng.choice([1, 2, 3])
    return q
# ---------------- analog (Odyssey-like) ----------------
def an_spec(p, f0, dur):
    H = 60; out = []
    for t in TIMES:
        if t > dur: break
        fc = p['fc'] * 2 ** (p['env'] * np.exp(-t / p['tf'])); A = p['sus'] + (1 - p['sus']) * np.exp(-t / p['ta'])
        A *= 1 - np.exp(-t / max(p['att'], 1e-3)) if p['att'] > 0.01 else 1
        e = np.zeros(40)
        for (mul, lvl, cents, kind, w) in p['oscs']:
            f = f0 * mul * 2 ** (cents / 1200)
            for h in range(1, H + 1):
                fh = f * h
                if fh >= EDGES[-1] or fh < EDGES[0]: continue
                amp = (1 / h) if kind == 0 else abs(np.sin(np.pi * h * w)) / h
                x = fh / fc; g2 = 1 / (((1 - x * x) ** 2 + (x / 0.707) ** 2) * ((1 - x * x) ** 2 + (x / p['q']) ** 2))
                b = np.searchsorted(EDGES, fh) - 1
                e[b] += (lvl * amp) ** 2 * g2 * A * A
        out.append(e)
    return np.array(out)
def an_rand(f0):
    return {'fc': 10 ** rng.uniform(2.3, 3.8), 'env': rng.uniform(0, 4), 'tf': 10 ** rng.uniform(-1.2, 0.5), 'q': rng.uniform(0.6, 6), 'sus': rng.uniform(0, 1), 'ta': 10 ** rng.uniform(-1, 0.8), 'att': rng.choice([0, 0, 0.05, 0.5, 1.5]),
            'oscs': [[1, 1, 0, rng.choice([0, 1]), rng.uniform(0.15, 0.5)], [rng.choice([0.5, 1, 1, 2, 4]), rng.uniform(0, 1), rng.uniform(-14, 14), rng.choice([0, 1]), rng.uniform(0.15, 0.5)]]}
def an_mut(p):
    q = copy.deepcopy(p)
    if rng.random() < .6: q['fc'] = float(np.clip(q['fc'] * np.exp(rng.normal(0, .3)), 80, 12000))
    if rng.random() < .5: q['env'] = float(np.clip(q['env'] + rng.normal(0, .5), 0, 5))
    if rng.random() < .4: q['tf'] = float(np.clip(q['tf'] * np.exp(rng.normal(0, .4)), .04, 5))
    if rng.random() < .3: q['q'] = float(np.clip(q['q'] + rng.normal(0, .5), .5, 8))
    if rng.random() < .4: q['sus'] = float(np.clip(q['sus'] + rng.normal(0, .15), 0, 1))
    if rng.random() < .4: q['ta'] = float(np.clip(q['ta'] * np.exp(rng.normal(0, .4)), .08, 10))
    o = q['oscs'][rng.integers(0, 2)]
    if rng.random() < .5: o[1] = float(np.clip(o[1] + rng.normal(0, .2), 0, 1.2))
    if rng.random() < .4: o[2] = float(np.clip(o[2] + rng.normal(0, 4), -20, 20))
    if rng.random() < .3: o[4] = float(np.clip(o[4] + rng.normal(0, .08), .1, .5))
    if rng.random() < .1: o[3] = 1 - o[3]
    if rng.random() < .08: q['oscs'][1][0] = rng.choice([0.5, 1, 2, 4])
    return q
def fit(kind, path, f0, iters=5000, dur_max=3.5):
    x, sr = readwav(path); x = resample(x, sr); x = x / (np.abs(x).max() + 1e-9); dur = min(len(x) / SR, dur_max)
    Et = feat_td(x, dur); best = None; bs = 1e9
    gen = (lambda: fm_rand()) if kind == 'fm' else (lambda: an_rand(f0))
    mut = fm_mut if kind == 'fm' else an_mut
    ev = (lambda p: dist(feat_td(fm_render(p, f0, dur), dur), Et)) if kind == 'fm' else (lambda p: dist(an_spec(p, f0, dur), Et))
    for i in range(400):
        p = gen(); s = ev(p)
        if s < bs: bs, best = s, p
    for i in range(iters):
        p = mut(best); s = ev(p)
        if s < bs: bs, best = s, p
    return best, bs
if __name__ == '__main__':
    which = sys.argv[1]; res = {}
    jobs = {'fm': [('ep', 'refs/Inst-Keys-DX7 Orange EP-061 Db3 084 f.WAV'), ('rain', 'refs/Inst-Keys-DX7 Raindrops-061 Db3 060 mp.WAV'), ('koto', 'refs/Inst-Pluck-DX7 Koto-061 Db3 084 f.WAV'), ('bass', 'refs/Inst-Bass-DX7 Metalizer-061 Db3 084 f.WAV')],
            'an': [('bass', 'refs/Inst-Bass-MS20 Starbuck-061 Db3.WAV', 138.6), ('lead', 'refs/Inst-Lead-MD Sheriff-061 Db3.WAV', 277.2), ('pluck', 'refs/Inst-Pluck-PRO5 Hooded-061 Db3.WAV', 138.6), ('pad', 'refs/Inst-Pad-MS20 Seascape-061 Db3.WAV', 138.6)]}[which]
    for j in jobs:
        name, path = j[0], j[1]; f0 = j[2] if len(j) > 2 else 277.18
        t0 = time.time(); p, s = fit(which, path, f0); res[name] = {'p': p, 'dist': s}
        print(which, name, 'dB-distance', round(s, 2), f'{time.time()-t0:.0f}s', flush=True)
    json.dump(res, open(f'fit_{which}.json', 'w'), indent=1, default=float)
