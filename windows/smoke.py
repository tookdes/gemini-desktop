"""Exercise the packaged app's own local UI, without logging in or picking a folder."""
from build import OUT, ROOT, WIN
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


def run(test, reports):
    # Test exactly the current runtime and resources, never an older smoke copy.
    shutil.copytree(OUT, test)
    for name in ('smoke.cjs', 'task-mode.smoke.cjs', 'batch-delete.smoke.cjs', 'task-thinking.smoke.cjs',
                 'continue-task.smoke.cjs', 'computer-use.smoke.cjs'):
        shutil.copyfile(WIN / name, test / name)
    src = test / 'resources' / 'app' / 'src'
    main = src / 'main.js'
    build_info = (test / 'GEMINI_BUILD_INFO.txt').read_text(encoding='utf8', errors='replace')
    teamfood = 'teamfood' in build_info
    # No native account access or remote navigation during this isolated UI test.
    pid_fn, conn_fn, spawn_fn = ('XL()', '_M()', 'Yl()') if teamfood else ('Px()', 'Qx()', 'Dx()')
    auth, start, status, request, stop = ('gE', 'ed', 'tE', 'wE', 'nd') if teamfood else ('VC', 'Sf', 'LC', 'XC', 'Xg')
    probe = ('''
    module.exports.probe = async function() {
      if (%s()) return 'not-tested';
      try {
        %s(); %s;
        for(let i=0;i<60;i++){
          await new Promise(r=>setTimeout(r,120));
          if(%s().connected && %s().running) {
            const first = %s;
            const reply = await %s({cmd:'HELLO'});
            %s;
            await new Promise(r=>setTimeout(r,350));
            const second = await %s({cmd:'HELLO'});
            const rpc = %s;
            const status = await rpc({cmd:'CUA_STATUS'});
            const denied = await rpc({cmd:'CUA_START',accountKey:'smoke-no-account'});
            const deniedMcp = await rpc({cmd:'CUA_START_MCP',accountKey:'smoke-no-account'});
            const stale = await rpc({cmd:'CUA_DECIDE',accountKey:'smoke-no-account',cua_request_id:'stale',cua_allow:false});
            const off = await rpc({cmd:'CUA_STOP'});
            if (!status?.ok || status.cua_enabled!==false || status.cua_active!==false || status.expires_at!==0 ||
                denied?.ok!==false || deniedMcp?.ok!==false || deniedMcp.cua_enabled!==false || stale?.ok!==false || !off?.ok || off.cua_enabled!==false) return 'unexpected-computer-use-state';
            return reply?.ok && second?.ok && first===%s ? 'connected' : 'no-reply';
          }
        }
        return 'timeout';
      } finally {%s()}
    };
    ''' % (auth, start, spawn_fn, status, status, pid_fn, request, conn_fn, request, request, pid_fn, stop)).encode()
    source = main.read_bytes()
    gate = b'function kQ(){if(he)return;' if teamfood else b'function y9(){if(me)return;'
    assert source.count(gate) == 1, gate
    source = source.replace(gate, gate.split(b'{')[0] + b'{return;')
    main.write_bytes(b"require('../../../smoke.cjs');\n" + source + probe)
    import os, json, time
    env = os.environ.copy()
    env.pop('ELECTRON_RUN_AS_NODE',None)
    start = time.time() - 0.1
    try:
        child = subprocess.run([str(test / 'Gemini Enhanced.exe'),'--web-login'],cwd=test,env=env,timeout=42)
    finally:
        for name in ('smoke.json', 'tasks.png', 'scripts.png', 'title.png'):
            if (test / name).is_file():
                shutil.copyfile(test / name, reports / name)
    report = test / 'smoke.json'
    if not report.is_file() or report.stat().st_mtime < start:
        raise SystemExit('Smoke harness did not execute')
    return child.returncode or json.loads(report.read_text(encoding='utf8')).get('exit',1)


if __name__ == '__main__':
    reports = ROOT / '.tmp' / 'windows' / 'smoke'
    reports.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=reports.parent, prefix='smoke-run-') as tmp:
        sys.exit(run(Path(tmp) / 'app', reports))
