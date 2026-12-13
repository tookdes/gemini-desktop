"""Fetch and unpack the pinned Windows Teamfood 1.27.2 CRX3 for teamfood builds.

Verifies the pinned SHA-256, extracts the inner NSIS installer, then unpacks
app.asar, LICENSE, and GEMINI_BUILD_INFO.txt into .tmp/windows/1.27.2.
"""
import hashlib
import io
import json
import re
import struct
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEST = ROOT / '.tmp' / 'windows' / '1.27.2'
CRX3 = ('https://dl.google.com/release2/Google%20DeepMind/adpjpo2ppqr6kxrmhi5ixvddioqq_1.27.2/'
        '-533dd80c-942a-4464-b6a9-2e59428d784e-_1.27.2_all_adgjgb2hyxufhvkbrciodgwo4jvq.crx3')
SHA = 'e443312d9ae2abb62a8af7d613bf167febbc095d5d26db3554c5c47df8120e80'


def download(url):
    import urllib.request
    print('Downloading', url.rsplit('/', 1)[1], flush=True)
    req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
    with urllib.request.urlopen(req, timeout=120) as resp:
        buf = resp.read()
    if hashlib.sha256(buf).hexdigest() != SHA:
        raise ValueError('CRX3 hash mismatch: ' + hashlib.sha256(buf).hexdigest())
    print('CRX3 verified', len(buf), 'bytes', flush=True)
    return buf


def crx3_zip(buf):
    pk = buf.find(b'PK\x03\x04')
    if pk < 0:
        raise ValueError('No ZIP payload in CRX3')
    return zipfile.ZipFile(io.BytesIO(buf[pk:]))


def nsis_records(buf):
    marker = buf.find(b'NullsoftInst')
    if marker < 0:
        raise ValueError('NullsoftInst marker not found')
    start = marker - 8
    size = struct.unpack_from('<I', buf, start + 28)[0]
    base = start + 32 + size
    hdr = buf[start + 32:base]
    entries, count, strings = struct.unpack_from('<III', hdr, 20)
    print('NSIS header at', start, 'block', size, 'count', count, 'entries', entries, 'strings', strings, flush=True)
    for i in range(0, min(count, 100000)):
        op, _, name_at, offset = struct.unpack_from('<4I', hdr, entries + 28 * i)
        if op != 20:
            continue
        name = hdr[strings + name_at * 2:strings + name_at * 2 + 512].decode('utf-16-le', errors='replace').split('\0')[0]
        if base + offset + 4 > len(buf):
            raise ValueError('Bad offset for ' + name)
        n = struct.unpack_from('<I', buf, base + offset)[0]
        if n & 0x80000000 or base + offset + 4 + n > len(buf):
            raise ValueError('Bad size for ' + name + ' ' + str(n))
        yield name, memoryview(buf)[base + offset + 4:base + offset + 4 + n]


def unpack_asar(asar_bytes, loose_entries, dest):
    _, hs, _, size = struct.unpack_from('<4I', asar_bytes)
    def walk(node, parent):
        for name, entry in node['files'].items():
            if name in ('.', '..') or re.search(r'[\\/:]', name):
                raise ValueError(name)
            path = parent / name
            if 'files' in entry:
                walk(entry, path)
                continue
            if entry.get('unpacked'):
                candidates = loose_entries.get(name, [])
            else:
                pos = 8 + hs + int(entry['offset'])
                candidates = [asar_bytes[pos:pos + entry['size']]]
            expected = (entry['size'], entry['integrity']['hash'])
            if name == 'gemini_native.node' and entry.get('unpacked'):
                # Authenticode signing after ASAR creation changes this external file.
                if not candidates:
                    raise ValueError('Missing loose native module')
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(candidates[0])
                continue
            for candidate in candidates:
                if len(candidate) == expected[0] and hashlib.sha256(candidate).hexdigest() == expected[1]:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(candidate)
                    break
            else:
                raise ValueError('Missing or invalid app file ' + str(path))
    walk(json.loads(bytes(asar_bytes[16:16 + size])), dest)


def main():
    crx_path = DEST / 'teamfood.crx3'
    if crx_path.exists():
        print('Using cached CRX3', flush=True)
        crx = crx_path.read_bytes()
        if hashlib.sha256(crx).hexdigest() != SHA:
            raise ValueError('Cached CRX3 hash mismatch')
    else:
        crx = download(CRX3)
        DEST.mkdir(parents=True, exist_ok=True)
        crx_path.write_bytes(crx)
        print('CRX3 cached', flush=True)
    with crx3_zip(crx) as archive:
        names = archive.namelist()
        exe_name = next((n for n in names if n.endswith('_uncompressed.exe')), None)
        if not exe_name:
            print('CRX3 entries:', names, file=sys.stderr)
            raise ValueError('No uncompressed installer inside CRX3')
        exe = archive.read(exe_name)
        print('Extracted', exe_name, len(exe), 'bytes', flush=True)
    exe_path = DEST / 'GeminiSetup-teamfood-1.27.2_uncompressed.exe'
    exe_path.write_bytes(exe)
    loose = {}
    app_asar = None
    build_info = None
    for name, content in nsis_records(exe):
        loose.setdefault(name, []).append(bytes(content))
        if name == 'app.asar':
            app_asar = bytes(content)
        if name == 'GEMINI_BUILD_INFO.txt':
            build_info = bytes(content)
    if app_asar is None or build_info is None:
        raise ValueError('app.asar or GEMINI_BUILD_INFO.txt missing from installer')
    (DEST / 'GEMINI_BUILD_INFO.txt').write_bytes(build_info)
    if 'LICENSE' in loose:
        (DEST / 'LICENSE').write_bytes(loose['LICENSE'][0])
    print('build info:', build_info.decode('ascii').replace('\n', ' | '), flush=True)
    for name, blobs in loose.items():
        if name.endswith('.node'):
            for blob in blobs:
                print('loose native:', name, len(blob), hashlib.sha256(blob).hexdigest(), flush=True)
    unpack_asar(app_asar, loose, DEST / 'app')
    print('app unpacked', flush=True)


if __name__ == '__main__':
    main()
