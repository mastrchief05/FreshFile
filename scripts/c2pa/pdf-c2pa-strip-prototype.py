#!/usr/bin/env python3
"""Prototype (for MegaMax): strip C2PA from a PDF using only qpdf (already in the image).
1) find Filespecs with /AFRelationship /C2PA_Manifest (or Subtype application/c2pa), objects holding a /C2PA key
2) qpdf --update-from-json: drop /AF entries pointing at them, drop /C2PA keys
3) qpdf --remove-attachment for matching EmbeddedFiles keys
4) full rewrite (qpdf --deterministic-id) so unreachable objects (old revisions) vanish."""
import json, subprocess, sys
src, dst = sys.argv[1], sys.argv[2]
d = json.loads(subprocess.run(['qpdf', '--json=2', '--json-key=qpdf', src], capture_output=True, text=True, check=True).stdout)
objs = d['qpdf'][1]
def is_c2pa_fs(v):
    v = v.get('value', {}) if isinstance(v, dict) else {}
    return isinstance(v, dict) and (v.get('/AFRelationship') == '/C2PA_Manifest' or 'c2pa' in json.dumps(v.get('/Subtype', '')).lower())
c2pa_fs = {k[4:] for k, v in objs.items() if k.startswith('obj:') and is_c2pa_fs(v)}
updates = {}
for k, v in objs.items():
    if not k.startswith('obj:') or 'value' not in v or not isinstance(v['value'], dict): continue
    val = dict(v['value']); changed = False
    if '/C2PA' in val: del val['/C2PA']; changed = True
    if '/AF' in val and isinstance(val['/AF'], list):
        af = [r for r in val['/AF'] if r not in c2pa_fs]
        if len(af) != len(val['/AF']):
            changed = True
            if af: val['/AF'] = af
            else: del val['/AF']
    if changed: updates[k] = {'value': val}
# resolve attachment keys pointing at C2PA filespecs
att = subprocess.run(['qpdf', '--json=2', '--json-key=attachments', src], capture_output=True, text=True, check=True).stdout
keys = [k for k, a in json.loads(att)['attachments'].items() if a.get('filespec') in c2pa_fs]
tmp = dst + '.upd.json'
json.dump({'qpdf': [{'jsonversion': 2, 'pushedinheritedpageresources': False, 'calledgetallpages': False, 'maxobjectid': d['qpdf'][0]['maxobjectid']}, updates]}, open(tmp, 'w'))
args = ['qpdf', '--warning-exit-0', '--deterministic-id', src, f'--update-from-json={tmp}'] + [f'--remove-attachment={k}' for k in keys] + [dst]
subprocess.run(args, check=True)
print(f'removed filespecs={sorted(c2pa_fs)} attachments={keys} updated_objects={sorted(updates)}')
