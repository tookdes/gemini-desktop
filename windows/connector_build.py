"""Assemble the Windows-only connector using the repository's protocol and session code.
Never edits Linux sources or downloads a Go toolchain.
"""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

WIN = Path(__file__).resolve().parent
ROOT = WIN.parent
LINUX_CONN = ROOT / 'gemini-desktop-bin' / 'connector'
SRC = LINUX_CONN / 'internal'


def between(text, begin, end):
    if text.count(begin) != 1 or text.count(end) != 1:
        raise ValueError(f'IPC source changed: {begin}..{end}')
    return text[text.index(begin):text.index(end)]


def _local_go_minor(env):
    try:
        out = subprocess.check_output(['go', 'env', 'GOVERSION'], env=env, text=True).strip()
    except Exception:
        return None
    if out.startswith('go'):
        parts = out[2:].split('.')
        if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
            return (int(parts[0]), int(parts[1]))
    return None


def assemble(tmp, local_go=None):
    shutil.copytree(WIN / 'connector', tmp, dirs_exist_ok=True)
    # Reuse the canonical go.mod / go.sum from the Linux connector so dependency
    # versions never drift between platforms.
    for modfile in ('go.mod', 'go.sum'):
        src_mod = LINUX_CONN / modfile
        if not src_mod.is_file():
            raise FileNotFoundError(f'Missing {src_mod}')
        text_mod = src_mod.read_text(encoding='utf8')
        if modfile == 'go.mod' and local_go is not None:
            lines = []
            for line in text_mod.splitlines():
                stripped = line.strip()
                if stripped.startswith('go '):
                    ver = stripped[3:].split()[0].split('.')
                    if len(ver) >= 2 and ver[0].isdigit() and ver[1].isdigit():
                        if (int(ver[0]), int(ver[1])) > local_go:
                            line = f'go {local_go[0]}.{local_go[1]}'
                lines.append(line)
            text_mod = '\n'.join(lines) + '\n'
        (tmp / modfile).write_text(text_mod, encoding='utf8')

    out = tmp / 'internal'
    for part in ('proto', 'rpc'):
        shutil.copytree(SRC / part, out / part)
    # Run the shared, platform-neutral registration and stream tests on Windows too.
    for name in ('connector/auth.go', 'connector/registrar.go', 'connector/session.go',
                 'connector/registrar_status_test.go', 'connector/session_lifecycle_test.go',
                 'connector/session_detached_test.go'):
        target = out / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(SRC / name, target)
    text = (SRC / 'ipc/pipe.go').read_text(encoding='utf8')
    # Share the actual message schema and handlers without including Linux UDS creation/cleanup.
    body = '''package ipc
import ("bufio"; "context"; "encoding/json"; "fmt"; "log"; "strings")
''' + between(text, 'const (', '// ResolveSessionPipePath') + between(text, '// NotifyFoldersChanged', 'func (s *Server) handleConn') + text[text.index('func readLineLimited'):]
    (out / 'ipc/handlers.go').write_text(body, encoding='utf8')


def build_connector(dest, test=False):
    env = dict(
        os.environ,
        GOTOOLCHAIN='local',
        GOWORK='off',
        CGO_ENABLED='0',
        GOFLAGS='-mod=mod',
    )
    parent = ROOT / '.tmp' / 'windows'
    parent.mkdir(parents=True, exist_ok=True)
    local_go = _local_go_minor(env)
    with tempfile.TemporaryDirectory(dir=parent, prefix='connector-') as folder:
        tmp = Path(folder)
        assemble(tmp, local_go=local_go)
        if test:
            subprocess.run(['go', 'test', '-count=1', './...'], cwd=tmp, env=env, check=True)
        subprocess.run(['go', 'build', '-trimpath', '-ldflags=-s -w', '-o', str(dest), '.'], cwd=tmp, env=env, check=True)


if __name__ == '__main__':
    build_connector(ROOT / '.tmp/windows/EnhancedTasks.exe', test=True)
