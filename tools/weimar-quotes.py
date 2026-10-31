#!/usr/bin/env python3
"""Verbatim quotes from the Weimar Jazz Database (wjazzd.db, ODbL; https://jazzomat.hfm-weimar.de).
A quote is the notes a soloist actually played over a ii-V-I (three bars, each chord one bar), with the real chord symbols
and where it came from (performer, tune, instrument, bar). Nothing is generated or simplified: notes keep their own pitch, timing
(in beats from the first bar line) and loudness. A pick-up (notes in the last beat before the first bar, joined to the line) is kept.
Usage: python3 tools/weimar-quotes.py <wjazzd.db> <out.json>"""
import sqlite3, json, re, sys, bisect, statistics

DB, OUT = sys.argv[1], sys.argv[2]
INSTR = {'as': 'alto sax', 'ss': 'soprano sax', 'ts': 'tenor sax', 'tp': 'trumpet', 'cor': 'cornet', 'cl': 'clarinet'}
PC = {'C': 0, 'D': 2, 'E': 4, 'F': 5, 'G': 7, 'A': 9, 'B': 11}
NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B']

def parse(ch):
    m = re.match(r'^([A-G])([b#]?)(.*)$', ch or '')
    if not m: return None
    root = (PC[m.group(1)] + (1 if m.group(2) == '#' else -1 if m.group(2) == 'b' else 0)) % 12
    q = m.group(3)
    if q.startswith(('m7b5', '-7b5')): fam = 'hdim'
    elif q.startswith('j'): fam = 'maj'
    elif q.startswith(('-', 'm')): fam = 'min'
    elif q.startswith('+') or re.match(r'^(7|9|11|13)', q): fam = 'dom'
    elif q == '' or q.startswith('6'): fam = 'maj'
    else: return None
    return root, fam

c = sqlite3.connect('file:' + DB + '?mode=ro', uri=True)
quotes = []
for melid, perf, title, ins, tempo, sig, feel in c.execute("select melid,performer,title,instrument,avgtempo,signature,rhythmfeel from solo_info"):
    if ins not in INSTR or sig != '4/4': continue
    bt = c.execute("select onset,bar,beat,chord from beats where melid=? order by onset", (melid,)).fetchall()
    if len(bt) < 8: continue
    ons = [b[0] for b in bt]; cur = None; chord_at = []
    for b in bt:
        if b[3]: cur = b[3]
        chord_at.append(cur)
    bar_start = {}  # bar number -> beat index of its first beat
    for i, b in enumerate(bt):
        if b[2] == 1 and b[1] >= 0 and b[1] not in bar_start: bar_start[b[1]] = i
    notes = c.execute("select onset,pitch,duration,loud_med from melody where melid=? order by onset", (melid,)).fetchall()
    louds = [n[3] for n in notes if n[3]]; lmed = statistics.median(louds) if louds else 1
    P = []
    for on, pitch, dur, loud in notes:
        i = bisect.bisect_right(ons, on) - 1
        if i < 0 or i + 1 >= len(ons): continue
        w = ons[i + 1] - ons[i]
        P.append((i + (on - ons[i]) / w, i + (on + dur - ons[i]) / w, int(pitch), (loud / lmed if loud else 1.0), on, dur))
    for b in sorted(bar_start):
        if b + 2 not in bar_start or b + 3 not in bar_start and b + 3 != max(bar_start) + 1: pass
        if not all(x in bar_start for x in (b, b + 1, b + 2)): continue
        i0 = bar_start[b]; i1 = bar_start[b + 1]; i2 = bar_start[b + 2]
        end = bar_start.get(b + 3, i2 + 4)
        chs = [chord_at[i0], chord_at[i1], chord_at[i2]]
        pa, pb, pc = (parse(x) for x in chs)
        if not (pa and pb and pc and pa[1] == 'min' and pb[1] == 'dom' and pc[1] == 'maj'): continue
        if (pb[0] - pa[0]) % 12 != 5 or (pc[0] - pb[0]) % 12 != 5: continue
        if len({chord_at[k] for k in range(i0, i1)}) != 1 or len({chord_at[k] for k in range(i1, i2)}) != 1: continue  # one chord per bar: the plain ii-V-I
        core = [n for n in P if i0 <= n[0] < end]
        if len(core) < 6: continue
        a = P.index(core[0]); z = P.index(core[-1])
        while a > 0 and P[a][0] - P[a - 1][1] < 0.45 and P[a - 1][0] >= i0 - 4: a -= 1      # the whole phrase: back to the rest before it ...
        while z + 1 < len(P) and P[z + 1][0] - P[z][1] < 0.45 and P[z + 1][0] < end + 4: z += 1   # ... and on to the rest after it
        sel = P[a:z + 1]
        ncore = len(core)
        T0 = ons[i0]
        quotes.append(dict(
            id=f"{melid}-{b}", performer=perf, title=title, instrument=INSTR[ins], bar=b, tempo=round(tempo or 0), feel=feel,
            chords=chs, root=pc[0], key=NAMES[pc[0]],
            core=ncore, bars_t=[round(ons[i0] - T0, 3), round(ons[i1] - T0, 3), round(ons[i2] - T0, 3), round(ons[min(end, len(ons) - 1)] - T0, 3)],
            notes=[[round(n[0] - i0, 3), round(max(0.05, n[1] - n[0]), 3), n[2], round(min(1.0, max(0.45, n[3])), 2), round(n[4] - T0, 3), round(max(0.04, n[5]), 3)] for n in sel]))
json.dump({'source': 'Weimar Jazz Database v2.1 (ODbL), https://jazzomat.hfm-weimar.de', 'quotes': quotes}, open(OUT, 'w'))
print(len(quotes), 'ii-V-I quotes')
