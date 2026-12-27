"""Build a local, standalone Windows x64 preview from pinned vendor releases.
No installer is run. The NSIS reader is deliberately specific to this exact build.
"""
from __future__ import annotations
import concurrent.futures as futures
import hashlib
import io
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile
from pathlib import Path

if __package__:
    from .app_icon import apply_icons
else:
    from app_icon import apply_icons

ROOT = Path(__file__).resolve().parents[1]
WIN = ROOT / 'windows'
OUT = ROOT / 'dist' / 'GeminiEnhanced'
UPSTREAM_PROD = ROOT / '.tmp' / 'windows' / '1.27.4'
BUILD_CACHE = Path(os.environ.get('GEMINI_BUILD_CACHE', ROOT / '.tmp' / 'windows'))
UPSTREAM_TEAMFOOD = BUILD_CACHE / '1.30.3'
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


def _runtime_ready(root):
    # Older builds could leave a truncated runtime behind. Check the executable
    # and key assets on both sides of electron.exe in the pinned archive.
    files = ('Gemini Enhanced.exe', 'resources.pak', 'icudtl.dat', 'ffmpeg.dll')
    return all(p.is_file() and p.stat().st_size for p in (root / name for name in files))


def electron():
    OUT.mkdir(parents=True, exist_ok=True)
    exe = 'Gemini Enhanced.exe'
    with tempfile.TemporaryDirectory(dir=OUT, prefix='.electron-') as tmp:
        stage = Path(tmp)
        assets = []
        with zipfile.ZipFile(io.BytesIO(download(ELECTRON))) as archive:
            for entry in archive.infolist():
                if entry.filename == 'resources/default_app.asar' or entry.is_dir():
                    continue
                dest = stage / (exe if entry.filename == 'electron.exe' else entry.filename)
                if stage.resolve() not in dest.resolve().parents:
                    raise ValueError(entry.filename)
                dest.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(entry) as source, dest.open('wb') as target:
                    shutil.copyfileobj(source, target)
                if entry.filename != 'electron.exe':
                    assets.append(dest)
        if not _runtime_ready(stage):
            raise ValueError('Incomplete Electron runtime')
        # The executable is the completion marker. Publish it only after all
        # assets have been extracted and moved successfully on the same volume.
        for source in assets:
            dest = OUT / source.relative_to(stage)
            if OUT.resolve() not in dest.resolve().parents:
                raise ValueError(dest)
            dest.parent.mkdir(parents=True, exist_ok=True)
            source.replace(dest)
        (stage / exe).replace(OUT / exe)
    print('Electron runtime unpacked',flush=True)


def _publish(stage_root, backup_root, outputs):
    # Only default_app.asar is under resources/ in the pinned Electron ZIP,
    # and electron() deliberately skips it.
    APP.parent.mkdir(parents=True, exist_ok=True)
    undo = []
    try:
        for dest in outputs:
            if dest.exists():
                backup = backup_root / dest.name
                dest.rename(backup)
                undo.append((backup, dest))
        for dest in outputs:
            staged = stage_root / dest.relative_to(OUT)
            staged.rename(dest)
            undo.append((dest, staged))
    except BaseException as error:
        # Never remove an output whose backup rename failed. Attempt each
        # remaining rollback even if another file is still locked by Windows.
        failures = []
        for src, dest in reversed(undo):
            try:
                if dest.exists():
                    raise FileExistsError(f'Cannot restore over {dest}')
                src.rename(dest)
            except OSError as exc:
                failures.append(f'{src}: {exc}')
        if failures:
            raise RuntimeError(
                f'Build rollback incomplete. Recover remaining files from {backup_root}: '
                + '; '.join(failures)
            ) from error
        raise


def prepare(teamfood_build=False):
    upstream = UPSTREAM_TEAMFOOD if teamfood_build else UPSTREAM_PROD
    if not (upstream / 'app' / 'src' / 'main.js').exists():
        teamfood() if teamfood_build else google()
    stage_root = OUT / '.build-staging'
    stage_app = stage_root / 'resources' / 'app'
    stage_exe = stage_root / 'EnhancedTasks.exe'
    backup_root = OUT / '.build-backup'
    # Reserve the staging area. Never erase a previous incomplete rollback.
    try:
        backup_root.mkdir(parents=True)
    except FileExistsError as exc:
        raise RuntimeError(
            f'Build in progress or incomplete. Check {backup_root} before rebuilding.'
        ) from exc
    published = False
    try:
        if not _runtime_ready(OUT):
            electron()
        if stage_root.exists():
            shutil.rmtree(stage_root)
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
        digest = hashlib.sha256(stage_exe.read_bytes()).hexdigest().encode('ascii')
        for name in ('main.js', 'windows.cjs'):
            if digest not in (stage_app / 'src' / name).read_bytes():
                raise RuntimeError(f'Staged EnhancedTasks.exe hash missing in {name}')

        # Stage the launchers and metadata before touching any existing output.
        extras = {
            'GEMINI_BUILD_INFO.txt': upstream / 'GEMINI_BUILD_INFO.txt',
            'LICENSE.google': upstream / 'LICENSE',
        }
        for name in ('Start Gemini.cmd', 'Start Gemini - Proxy.cmd', 'README.md', 'Safe Mode.cmd'):
            extras[name] = WIN / name
        for name, source in extras.items():
            shutil.copyfile(source, stage_root / name)
        # Branding must also run when reusing a cached Electron runtime.
        runtime = OUT / 'Gemini Enhanced.exe'
        shutil.copyfile(runtime, stage_root / runtime.name)
        apply_icons(stage_root)
        _publish(stage_root, backup_root, [APP, runtime, OUT / stage_exe.name, *(OUT / name for name in extras)])
        published = True
    finally:
        shutil.rmtree(stage_root, ignore_errors=True)
        if published:
            shutil.rmtree(backup_root, ignore_errors=True)
        else:
            # A nonempty backup is the only surviving copy after a failed restore.
            try:
                backup_root.rmdir()
            except OSError:
                pass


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
