#!/usr/bin/env python3
"""Residual-C2PA/metadata verifier. Usage: verify.py FILE [FILE...] -> TSV line per file."""
import json, os, re, struct, subprocess, sys
TOOLS = os.path.join(os.path.dirname(__file__), '..', 'tools')
C2PATOOL = os.environ.get('C2PATOOL', os.path.join(TOOLS, 'c2patool', 'c2patool'))
EXIFTOOL = os.environ.get('EXIFTOOL', os.path.join(TOOLS, 'exiftool', 'exiftool'))
C2PA_UUID = bytes.fromhex('d8fec3d61b0e483c92975828877ec481')
NEEDLES = {b'jumb': 'jumb', b'jumd': 'jumd', b'c2pa': 'c2pa', b'caBX': 'caBX', C2PA_UUID: 'c2pa-uuid',
           b'urn:uuid': 'urn:uuid', b'urn:c2pa': 'urn:c2pa', b'c2pa.manifest': 'c2pa.manifest',
           b'dcterms:provenance': 'xmp-provenance', b'<x:xmpmeta': 'xmpmeta', b'SECRET-': 'SECRET',
           b'C2PA_Manifest': 'pdf-C2PA_Manifest', b'/AFRelationship': 'pdf-AF'}
def c2pa(path):
    r = subprocess.run([C2PATOOL, path], capture_output=True, text=True)
    out = r.stdout + r.stderr
    if '"manifests"' in out: return 'MANIFEST'
    if 'No claim found' in out: return 'none'
    return 'err:' + out.strip().splitlines()[-1][:60] if out.strip() else 'err'
def exif_groups(path):
    r = subprocess.run([EXIFTOOL, '-j', '-a', '-G1', '-s', '-u', path], capture_output=True, text=True)
    try: d = json.loads(r.stdout)[0]
    except Exception: return 'exiftool-fail'
    bad = sorted({k.split(':')[0] for k in d if re.match(r'^(JUMBF|C2PA|XMP|IPTC|Photoshop|ExifIFD|IFD0|GPS|MakerNotes|XMP-\w+|CAI|Keys|ItemList|UserData)', k)
                  or re.search(r'C2PA|JUMBF|Provenance|Manifest', k)})
    return ','.join(bad) or '-'
def jpeg_app11(b):
    if b[:2] != b'\xff\xd8': return ''
    i, n = 2, 0
    while i + 4 <= len(b) and b[i] == 0xff:
        m = b[i+1]
        if m == 0xda: break
        L = struct.unpack('>H', b[i+2:i+4])[0]
        if m == 0xeb: n += 1
        i += 2 + L
    eoi = b.rfind(b'\xff\xd9')
    trail = len(b) - (eoi + 2) if eoi >= 0 else -1
    return f'app11={n},trail={trail}'
def bmff_uuid(b):
    if b[4:8] not in (b'ftyp',): return ''
    i, uu = 0, []
    while i + 8 <= len(b):
        size, typ = struct.unpack('>I4s', b[i:i+8])
        hdr = 8
        if size == 1: size = struct.unpack('>Q', b[i+8:i+16])[0]; hdr = 16
        if size == 0: size = len(b) - i
        if typ == b'uuid': uu.append(b[i+hdr:i+hdr+16].hex()[:8])
        i += max(size, 8)
    return 'uuid=' + ('|'.join(uu) if uu else '0')
def decodes(path):
    ext = path.lower().rsplit('.', 1)[-1]
    if ext in ('pdf',):
        r = subprocess.run(['qpdf', '--check', path], capture_output=True, text=True); return 'ok' if r.returncode in (0, 3) else 'FAIL'
    if ext in ('svg',): return 'n/a'
    r = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-f', 'null', '-'], capture_output=True, text=True)
    if r.returncode == 0 and not r.stderr.strip(): return 'ok'
    r2 = subprocess.run(['magick', 'identify', '-regard-warnings', path], capture_output=True, text=True)
    return 'ok' if r2.returncode == 0 else 'FAIL'
def main():
    for p in sys.argv[1:]:
        b = open(p, 'rb').read()
        hits = sorted({name for nd, name in NEEDLES.items() if nd in b})
        print('\t'.join([os.path.basename(p), str(len(b)), 'c2patool=' + c2pa(p), 'groups=' + exif_groups(p),
                         'bytes=' + (','.join(hits) or 'clean'), jpeg_app11(b) + bmff_uuid(b), 'decode=' + decodes(p)]))
main()
