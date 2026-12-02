#!/usr/bin/env python3
"""Import a Licksmith export (licksmith_licks_*.json) into public/licks.json, the bank the 'licks' melody style plays.

usage: python3 tools/licksmith-import.py ../licksmith_licks_20261202.json [public/licks.json]

A Licksmith lick is a phrase over one or more chords: notes [start beat, length in beats, MIDI note], chords [[beat, name], ...].
The engine plays one lick per chord, moved to that chord's root, so every lick is cut at its chord changes: each piece with at least
MIN_NOTES notes becomes a lick of its chord's family (maj / min / dom / hdim / dim), stored as
  { fam, score, lead, notes: [[beat from the first note, length, semitones above the chord root, loudness 0..1]], src }
(lead = where the first note falls after the chord starts, in beats). Loudness is a gentle accent on the beat; Licksmith keeps none.
"""
import json, re, sys, collections

MIN_NOTES = 3
NAMES = {'C': 0, 'D': 2, 'E': 4, 'F': 5, 'G': 7, 'A': 9, 'B': 11}

def parse_chord(name):
    m = re.match(r'^([A-Ga-g])([b#]?)(.*)$', name.strip())
    if not m: return None
    root = (NAMES[m.group(1).upper()] + (1 if m.group(2) == '#' else -1 if m.group(2) == 'b' else 0)) % 12
    q = m.group(3).split('/')[0]; ql = q.lower()
    if 'ø' in q or ('m' in ql and 'b5' in ql and 'dim' not in ql and not ql.startswith('maj')): fam = 'hdim'
    elif 'dim' in ql or '°' in q: fam = 'dim'
    elif ql.startswith('m') and not ql.startswith('maj'): fam = 'min'
    elif 'maj' in ql or q.startswith('M') or '△' in q or ql in ('', '6', '69', '6/9', 'add9'): fam = 'maj'
    elif any(x in ql for x in ('7', '9', '11', '13', 'alt', 'sus')): fam = 'dom'
    else: fam = 'maj'
    return root, fam

def main(src, dst):
    data = json.load(open(src))
    bank = collections.defaultdict(list); skipped = collections.Counter()
    for l in data['licks']:
        if l.get('archived'): skipped['archived'] += 1; continue
        d = l.get('data') or {}; notes = sorted(d.get('notes') or []); chords = d.get('chords') or []
        if not notes or not chords: skipped['no notes or chords'] += 1; continue
        spans = [(c[0], (chords[i + 1][0] if i + 1 < len(chords) else 1e9), c[1]) for i, c in enumerate(chords)]
        who = ' - '.join(x for x in [l.get('artist') or '', l.get('tune') or ''] if x) or 'Licksmith'
        for t0, t1, name in spans:
            pc = parse_chord(name)
            if not pc: skipped['chord ' + name] += 1; continue
            root, fam = pc
            part = [n for n in notes if t0 - 1e-6 <= n[0] < t1 - 1e-6]
            if len(part) < MIN_NOTES: skipped['too short'] += 1; continue
            first = part[0][0]; out = []
            for n in part:
                on_beat = abs(n[0] - round(n[0])) < 0.02
                out.append([round(n[0] - first, 3), round(n[1], 3), n[2] - root, 0.95 if on_beat else 0.8])  # semitones above the chord root
            lo = min(o[2] for o in out); shift = 12 * (lo // 12)    # sit the lick's lowest note in the octave above the root
            for o in out: o[2] -= shift
            bank[fam].append({'fam': fam, 'score': 0, 'lead': round(first - t0, 3), 'notes': out, 'src': 'Licksmith: ' + who + (f" (lick {l['number']})" if l.get('number') else '')})
    doc = {'source': 'Licksmith export ' + str(data.get('exported', ''))[:10] + ' (the project owner\'s own licks), cut at chord changes by tools/licksmith-import.py', 'licks': {f: bank.get(f, []) for f in ('maj', 'min', 'dom', 'hdim', 'dim')}}
    json.dump(doc, open(dst, 'w'), separators=(',', ':')); open(dst, 'a').write('\n')
    print({f: len(v) for f, v in doc['licks'].items()}, 'skipped:', dict(skipped))

if __name__ == '__main__': main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else 'public/licks.json')
