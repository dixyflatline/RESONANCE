#!/usr/bin/env python3
"""Mine short licks from the Weimar Jazz Database (wjazzd.db, ODbL; https://jazzomat.hfm-weimar.de).
Each lick is one phrase of one or two bars played over ONE chord, stored relative to that chord's root
(semitones above the root) with the player's own timing (beats) and loudness, so it transposes to any key.
Usage: python3 tools/weimar-licks.py <wjazzd.db> <out.json> [--per-family 150]"""
import sqlite3, json, re, sys, statistics, bisect

DB, OUT = sys.argv[1], sys.argv[2]
SIMPLE = '--simple' in sys.argv  # short, singable, pentatonic / blues phrases only
NMIN, NMAX = (3, 8) if SIMPLE else (5, 14)
PENT = {'maj': {0, 2, 4, 7, 9}, 'dom': {0, 2, 3, 4, 5, 6, 7, 9, 10}, 'min': {0, 3, 5, 6, 7, 10}, 'hdim': {0, 3, 5, 6, 8, 10}, 'dim': {0, 3, 6, 9}}
if SIMPLE: PENT['dom'] = {0, 2, 4, 7, 9, 3, 5, 6, 10}  # major pentatonic plus the blues notes
PER = int(sys.argv[sys.argv.index('--per-family') + 1]) if '--per-family' in sys.argv else 150
INSTR = {'as': 'alto sax', 'ss': 'soprano sax', 'ts': 'tenor sax', 'tp': 'trumpet', 'cor': 'cornet', 'cl': 'clarinet'}
PC = {'C': 0, 'D': 2, 'E': 4, 'F': 5, 'G': 7, 'A': 9, 'B': 11}
TONES = {'maj': {0, 4, 7, 11, 9, 2}, 'min': {0, 3, 7, 10, 2, 5}, 'dom': {0, 4, 7, 10, 2, 9}, 'hdim': {0, 3, 6, 10}, 'dim': {0, 3, 6, 9}}

def parse(ch):
    m = re.match(r'^([A-G])([b#]?)(.*)$', ch or '')
    if not m: return None
    root = (PC[m.group(1)] + (1 if m.group(2) == '#' else -1 if m.group(2) == 'b' else 0)) % 12
    q = m.group(3)
    if q.startswith('sus'): return None
    if q.startswith('m7b5') or q.startswith('-7b5'): fam = 'hdim'
    elif q.startswith('o') or q.startswith('dim'): fam = 'dim'
    elif q.startswith('j'): fam = 'maj'
    elif q.startswith('-') or q.startswith('m'): fam = 'min'
    elif q.startswith('+') or re.match(r'^(7|9|11|13)', q): fam = 'dom'
    elif q == '' or q.startswith('6'): fam = 'maj'
    else: return None
    return root, fam

c = sqlite3.connect('file:' + DB + '?mode=ro', uri=True)
solos = c.execute("select melid,performer,title,instrument,avgtempo,signature from solo_info").fetchall()
cands = []
for melid, perf, title, ins, tempo, sig in solos:
    if ins not in INSTR or sig != '4/4' or not (90 <= (tempo or 0) <= 270): continue
    bt = c.execute("select onset,bar,beat,chord from beats where melid=? order by onset", (melid,)).fetchall()
    if len(bt) < 8: continue
    ons = [b[0] for b in bt]
    chords, cur = [], None
    for b in bt:
        if b[3]: cur = b[3]
        chords.append(cur)
    notes = c.execute("select onset,pitch,duration,loud_med from melody where melid=? order by onset", (melid,)).fetchall()
    louds = [n[3] for n in notes if n[3]]
    lmed = statistics.median(louds) if louds else 1
    P = []
    for on, pitch, dur, loud in notes:
        i = bisect.bisect_right(ons, on) - 1
        if i < 0 or i + 1 >= len(ons): continue
        frac = (on - ons[i]) / (ons[i + 1] - ons[i]); bpm = ons[i + 1] - ons[i]
        end = (on + dur - ons[i]) / bpm
        P.append(dict(pos=i + frac, end=i + end, pitch=int(pitch), beat=bt[i][2], bar=bt[i][1], frac=frac, chord=chords[i], vel=(loud / lmed if loud else 1.0)))
    # phrases: break on a rest > 0.45 beat or an inter-onset gap > 1.6 beat
    ph, cur_p = [], []
    for n in P:
        if cur_p and (n['pos'] - cur_p[-1]['end'] > 0.45 or n['pos'] - cur_p[-1]['pos'] > 1.6): ph.append(cur_p); cur_p = []
        cur_p.append(n)
    if cur_p: ph.append(cur_p)
    for p in ph:
        # chunk at bar lines, at most two bars
        chunks, ck = [], [p[0]]
        for n in p[1:]:
            if n['bar'] != ck[0]['bar'] and (n['bar'] - ck[0]['bar']) >= 2 and n['beat'] == 1 and n['frac'] < 0.3: chunks.append(ck); ck = [n]
            else: ck.append(n)
        chunks.append(ck)
        for ck in chunks:
            if not (NMIN <= len(ck) <= NMAX): continue
            cs = {n['chord'] for n in ck}
            if len(cs) != 1: continue
            pr = parse(ck[0]['chord'])
            if not pr: continue
            root, fam = pr
            pitches = [n['pitch'] for n in ck]
            if max(pitches) - min(pitches) > (12 if SIMPLE else 17): continue
            dur = ck[-1]['end'] - ck[0]['pos']
            if dur > (4.5 if SIMPLE else 8) or dur < (1.2 if SIMPLE else 1.5) or len(ck) / dur > (2.6 if SIMPLE else 3.2): continue
            # relative to the root, lowest note in 0..11
            rel = [(p_ - root) for p_ in pitches]
            sh = -((min(rel)) // 12) * 12
            rel = [r + sh for r in rel]
            leaps = sum(1 for a, b in zip(rel, rel[1:]) if abs(b - a) > 9)
            steps = sum(1 for a, b in zip(rel, rel[1:]) if 0 < abs(b - a) <= 2)
            reps = sum(1 for a, b in zip(rel, rel[1:]) if a == b)
            ds = [b - a for a, b in zip(rel, rel[1:]) if b != a]
            rev = sum(1 for a, b in zip(ds, ds[1:]) if (a > 0) != (b > 0))  # direction changes: a lick that only runs one way is a scale, not a lick
            endtone = (rel[-1] % 12) in TONES[fam]
            lasting = (ck[-1]['end'] - ck[-1]['pos']) >= 0.5
            score = (2.0 if endtone else 0) + (1.0 if lasting else 0) + steps / len(ck) * 2 - leaps * 1.0 - reps * 0.8 + (0.6 if 6 <= len(ck) <= 10 else 0) + min(rev, 2) * 1.2 - (2.5 if rev == 0 else 0)
            pent = sum(1 for r in rel if (r % 12) in PENT[fam]) / len(rel)
            if SIMPLE:
                chrom = sum(1 for a, b in zip(rel, rel[1:]) if abs(b - a) == 1)
                if pent < 0.85 or leaps or chrom > 1 or max(abs(b - a) for a, b in zip(rel, rel[1:])) > 7: continue
                score += pent * 3 - 0.25 * len(ck) + (0.8 if rev >= 1 else 0)
            t0 = ck[0]['pos']
            cands.append(dict(fam=fam, score=round(score, 3), lead=round((ck[0]['beat'] - 1) + ck[0]['frac'], 3),
                              notes=[[round(n['pos'] - t0, 3), round(max(0.05, n['end'] - n['pos']), 3), r, round(min(1.0, max(0.45, n['vel'])), 2)] for n, r in zip(ck, rel)],
                              src=f"{perf} - {title} ({INSTR[ins]})", melid=melid))
out, seen = {}, set()
for fam in ['maj', 'min', 'dom', 'hdim', 'dim']:
    L = sorted([x for x in cands if x['fam'] == fam], key=lambda x: -x['score'])
    keep = []
    for x in L:
        key = tuple(n[2] - x['notes'][0][2] for n in x['notes'])
        if key in seen: continue
        seen.add(key); keep.append(x)
        if len(keep) >= PER: break
    out[fam] = keep
json.dump({'source': 'Weimar Jazz Database v2.1 (ODbL), https://jazzomat.hfm-weimar.de', 'licks': out}, open(OUT, 'w'))
print({k: len(v) for k, v in out.items()}, 'candidates', len(cands))
