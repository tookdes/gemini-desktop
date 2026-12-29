"""Verify and unpack the pinned Windows x64 Teamfood installer without running it."""
import hashlib
import json
import re
import struct
import tempfile
from pathlib import Path

if __package__:
    from .build import UPSTREAM_TEAMFOOD as DEST, download
else:
    from build import UPSTREAM_TEAMFOOD as DEST, download

INSTALLER = (
    'https://dl.google.com/release2/Google%20DeepMind/awl2zjrp5hvdh27rgaxcqu6s6a_1.30.6/'
    'GeminiSetup-teamfood-1.30.6_uncompressed.exe',
    417478224, 'da16490b2ed14656c04875ba7d8a8f3807f37617be76fd21e09f1c55d3d49eb6',
)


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
    if (DEST / 'app' / 'src' / 'main.js').is_file():
        print('Already unpacked:', DEST)
        return
    exe = download(INSTALLER)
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
    info = dict(line.split('=', 1) for line in build_info.decode('ascii').splitlines() if '=' in line)
    if (info.get('channel'), info.get('version'), info.get('arch')) != ('teamfood', DEST.name, 'x64'):
        raise ValueError('Unexpected Teamfood build metadata')
    DEST.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=DEST.parent, prefix='unpack-') as tmp:
        stage = Path(tmp) / 'bundle'
        stage.mkdir()
        (stage / 'GEMINI_BUILD_INFO.txt').write_bytes(build_info)
        (stage / 'LICENSE').write_bytes(loose['LICENSE'][0])
        unpack_asar(app_asar, loose, stage / 'app')
        stage.rename(DEST)
    print('app unpacked', flush=True)


if __name__ == '__main__':
    main()
