"""Build a local, standalone Windows x64 preview from pinned vendor releases.
No installer is run. The NSIS reader is deliberately specific to this exact build.
"""
from __future__ import annotations
import concurrent.futures as futures
import hashlib
import io
import json
import re
import shutil
import struct
import subprocess
import sys
import time
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WIN = ROOT / 'windows'
OUT = ROOT / 'dist' / 'GeminiEnhanced'
UPSTREAM_PROD = ROOT / '.tmp' / 'windows' / '1.27.4'
UPSTREAM_TEAMFOOD = ROOT / '.tmp' / 'windows' / '1.27.2'
APP = OUT / 'resources' / 'app'
GOOGLE = ('https://dl.google.com/release2/Google%20DeepMind/i33wzgastro4fkxl34gfxj4rc4_1.27.4/GeminiSetup-1.27.4_uncompressed.exe', 415357632, '45ab8e3efe46777b41c5e97f817599669fa4a7a9dbf98ffe46c37c906023c77f')
ELECTRON = ('https://github.com/electron/electron/releases/download/v45.6.1/electron-v45.6.1-win32-x64.zip', 158652403, 'e7677a96d51a3c6f4eb6b3d9fc68600f50720e31b9d9ce2f5afab1bbe091348d')


def download(spec):
    url, length, digest = spec
    def read(start):
        end = min(start + 8 * 1024 * 1024, length) - 1
        for attempt in range(4):
            try:
                req = urllib.request.Request(url, headers={'Range': f'bytes={start}-{end}'})
                with urllib.request.urlopen(req, timeout=55) as response:
                    if response.status != 206 or response.headers['Content-Range'] != f'bytes {start}-{end}/{length}':
                        raise ValueError('Bad HTTP range')
                    block = response.read(end - start + 1)
                    if len(block) != end - start + 1:
                        raise ValueError('Short response')
                    return block
            except Exception as err:
                print(start, type(err).__name__, str(err)[:90], flush=True)
                if attempt == 3:
                    raise
                time.sleep(1 + attempt)
    print('Verifying', url.rsplit('/',1)[1], flush=True)
    with futures.ThreadPoolExecutor(6) as pool:
        buf = b''.join(pool.map(read, range(0, length, 8 * 1024 * 1024)))
    if hashlib.sha256(buf).hexdigest() != digest:
        raise ValueError('Release hash mismatch')
    print('Verified', digest, flush=True)
    return buf


def nsis(buf):
    # Uncompressed NSIS 3 / Unicode, 32-bit block offsets. Only parse file records.
    start = 408576
    if buf[start + 8:start + 20] != b'NullsoftInst':
        raise ValueError('Unexpected installer')
    size = struct.unpack_from('<I', buf, start + 28)[0]
    base = start + 32 + size
    hdr = buf[start+32:base]
    entries, count, strings = struct.unpack_from('<III', hdr, 20)
    for i in range(80, min(count, 445)):
        op, _, name_at, offset = struct.unpack_from('<4I', hdr, entries + 28*i)
        if op != 20:
            continue
        name = hdr[strings+name_at*2:strings+name_at*2+512].decode('utf-16-le',errors='replace').split('\0')[0]
        n = struct.unpack_from('<I',buf,base+offset)[0]
        if n & 0x80000000 or base+offset+4+n > len(buf):
            raise ValueError(f'Unexpected file size: {name}')
        yield name, memoryview(buf)[base+offset+4:base+offset+4+n]


def unpack(asar, loose, dest):
    _, hs, _, size = struct.unpack_from('<4I', asar)
    def walk(node, parent):
        for name, entry in node['files'].items():
            if name in ('.','..') or re.search(r'[\\/:]',name):
                raise ValueError(name)
            path = parent / name
            if 'files' in entry:
                walk(entry, path)
                continue
            if entry.get('unpacked'):
                candidates = loose.get(name, [])
            else:
                pos = 8 + hs + int(entry['offset'])
                candidates = [asar[pos:pos+entry['size']]]
            expected = (entry['size'], entry['integrity']['hash'])
            if name == 'gemini_native.node' and entry.get('unpacked'):
                # Authenticode signing after ASAR creation changes this external file.
                expected = (7405208, '1c7bfe20715fb80d21d98e7006075f4e909208d25949431c1189083f9231428c')
            for candidate in candidates:
                if len(candidate) == expected[0] and hashlib.sha256(candidate).hexdigest() == expected[1]:
                    path.parent.mkdir(parents=True,exist_ok=True)
                    path.write_bytes(candidate)
                    break
            else:
                raise ValueError(f'Missing or invalid app file {path}')
    walk(json.loads(bytes(asar[16:16+size])), dest)


def google():
    entries = {}
    for name, content in nsis(download(GOOGLE)):
        entries.setdefault(name, []).append(content)
    UPSTREAM_PROD.mkdir(parents=True,exist_ok=True)
    for name in ['GeminiAppLauncher.exe','GeminiConnector.exe','GeminiCrashpadHandler.exe','GEMINI_BUILD_INFO.txt','LICENSE']:
        (UPSTREAM_PROD / name).write_bytes(entries[name][0])
    unpack(entries['app.asar'][0],entries, UPSTREAM_PROD / 'app')
    print('Google resources unpacked',flush=True)


def teamfood():
    if not (UPSTREAM_TEAMFOOD / 'app' / 'src' / 'main.js').exists():
        fetcher = WIN / 'fetch_teamfood.py'
        if not fetcher.is_file():
            raise FileNotFoundError(f'Teamfood bundle not cached at {UPSTREAM_TEAMFOOD} and helper {fetcher} is missing.')
        subprocess.run([sys.executable, '-B', str(fetcher)], check=True)
    if not (UPSTREAM_TEAMFOOD / 'app' / 'src' / 'main.js').exists():
        raise ValueError('Teamfood resources not available')
    print('Teamfood resources ready', flush=True)


def electron():
    with zipfile.ZipFile(io.BytesIO(download(ELECTRON))) as archive:
        for entry in archive.infolist():
            if entry.filename == 'resources/default_app.asar' or entry.is_dir():
                continue
            dest = OUT / ('Gemini Enhanced.exe' if entry.filename == 'electron.exe' else entry.filename)
            if OUT.resolve() not in dest.resolve().parents:
                raise ValueError(entry.filename)
            dest.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(entry) as source, dest.open('wb') as target:
                shutil.copyfileobj(source,target)
    print('Electron runtime unpacked',flush=True)


def prepare(teamfood_build=False):
    upstream = UPSTREAM_TEAMFOOD if teamfood_build else UPSTREAM_PROD
    if not (upstream / 'app' / 'src' / 'main.js').exists():
        teamfood() if teamfood_build else google()
    if not (OUT / 'Gemini Enhanced.exe').exists():
        electron()
    stage_root = OUT / '.build-staging'
    stage_app = stage_root / 'resources' / 'app'
    stage_exe = stage_root / 'EnhancedTasks.exe'
    backup_root = OUT / '.build-backup'
    backup_app = backup_root / 'app'
    backup_exe = backup_root / 'EnhancedTasks.exe'
    final_exe = OUT / 'EnhancedTasks.exe'
    if stage_root.exists():
        shutil.rmtree(stage_root)
    if backup_root.exists():
        shutil.rmtree(backup_root)
    try:
        stage_app.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(upstream / 'app', stage_app)
        from connector_build import build_connector
        build_connector(stage_exe, test=True)
        package = ROOT / 'gemini-desktop-bin'
        for name in ['LICENSE', 'UPSTREAM-NOTICE']:
            shutil.copyfile(package / name, stage_app / name)
        for source, dest in [('linux-userscripts.cjs', 'linux-userscripts.cjs'), ('linux-settings-userscripts.js', 'settings/linux-settings-userscripts.js')]:
            shutil.copyfile(package / source, stage_app / 'src' / dest)
        shutil.copytree(ROOT / 'userscripts', stage_app / 'userscripts', dirs_exist_ok=True)
        # Run prepare script against stage_app so ../../EnhancedTasks.exe hashes stage_exe.
        prep = WIN / ('prepare-teamfood.cjs' if teamfood_build else 'prepare.cjs')
        subprocess.run(['node', str(prep), str(stage_app)], check=True)
        if not stage_exe.exists() or not (stage_app / 'src' / 'windows.cjs').exists():
            raise RuntimeError('Staged build consistency check failed')
        # Commit both app and EnhancedTasks.exe with rollback on failure.
        backup_root.mkdir(parents=True, exist_ok=True)
        had_app = APP.exists()
        had_exe = final_exe.exists()
        try:
            if had_app:
                APP.rename(backup_app)
            if had_exe:
                final_exe.rename(backup_exe)
            stage_app.rename(APP)
            stage_exe.rename(final_exe)
        except Exception:
            if APP.exists():
                shutil.rmtree(APP, ignore_errors=True)
            if final_exe.exists():
                final_exe.unlink(missing_ok=True)
            if had_app and backup_app.exists():
                backup_app.rename(APP)
            if had_exe and backup_exe.exists():
                backup_exe.rename(final_exe)
            raise
        shutil.copyfile(upstream / 'GEMINI_BUILD_INFO.txt', OUT / 'GEMINI_BUILD_INFO.txt')
        shutil.copyfile(upstream / 'LICENSE', OUT / 'LICENSE.google')
        for name in ('Start Gemini.cmd', 'Start Gemini - Proxy.cmd', 'README.md'):
            shutil.copyfile(WIN / name, OUT / name)
        shutil.copyfile(WIN / 'Safe Mode.cmd', OUT / 'Safe Mode.cmd')
    finally:
        if stage_root.exists():
            shutil.rmtree(stage_root, ignore_errors=True)
        if backup_root.exists():
            shutil.rmtree(backup_root, ignore_errors=True)


if __name__ == '__main__':
    if sys.argv[1:] == ['--fetch']:
        with futures.ThreadPoolExecutor(2) as pool:
            list(pool.map(lambda fn: fn(), [google,electron]))
    elif sys.argv[1:] == ['--teamfood']:
        prepare(teamfood_build=True)
    elif not sys.argv[1:]:
        prepare()
    else:
        raise SystemExit('Usage: python windows/build.py [--fetch|--teamfood]')
