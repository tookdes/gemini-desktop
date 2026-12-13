"""Exercise the packaged app's own local UI, without logging in or picking a folder."""
from build import OUT, ROOT, WIN
import shutil
import subprocess
import sys

if __name__ == '__main__':
    test = ROOT / '.tmp' / 'windows' / 'smoke'
    if not (test/'Gemini Enhanced.exe').exists():
        shutil.copytree(OUT,test,dirs_exist_ok=True)
    else:
        shutil.copytree(OUT/'resources'/'app',test/'resources'/'app',dirs_exist_ok=True)
    shutil.copyfile(OUT/'EnhancedTasks.exe',test/'EnhancedTasks.exe')
    shutil.copyfile(OUT/'GEMINI_BUILD_INFO.txt',test/'GEMINI_BUILD_INFO.txt')
    shutil.copyfile(WIN / 'smoke.cjs',test/'smoke.cjs')
    src = test / 'resources' / 'app' / 'src'
    main = src / 'main.js'
    build_info = (test / 'GEMINI_BUILD_INFO.txt').read_text(encoding='utf8', errors='replace')
    teamfood = 'teamfood' in build_info
    # No native account access or remote navigation during this isolated UI test.
    pid_fn, conn_fn, spawn_fn = ('xx()', 'Jx()', '$c()') if teamfood else ('Px()', 'Qx()', 'Dx()')
    probe = ('''
    module.exports.probe = async function() {
      if (VC()) return 'not-tested';
      try {
        Sf(); %s;
        for(let i=0;i<60;i++){
          await new Promise(r=>setTimeout(r,120));
          if(LC().connected && LC().running) {
            const first = %s;
            const reply = await XC({cmd:'HELLO'});
            %s;
            await new Promise(r=>setTimeout(r,350));
            const second = await XC({cmd:'HELLO'});
            return reply?.ok && second?.ok && first===%s ? 'connected' : 'no-reply';
          }
        }
        return 'timeout';
      } finally {Xg()}
    };
    ''' % (spawn_fn, pid_fn, conn_fn, pid_fn)).encode()
    source = main.read_bytes()
    gate = b'function g9(){if(me)return;' if teamfood else b'function y9(){if(me)return;'
    assert source.count(gate) == 1, gate
    source = source.replace(gate, gate.replace(b'if(me)return;', b'return;', 1))
    main.write_bytes(b"require('../../../smoke.cjs');\n" + source + probe)
    import os, json, time
    env = os.environ.copy()
    env.pop('ELECTRON_RUN_AS_NODE',None)
    start = time.time() - 0.1
    child = subprocess.run([str(test / 'Gemini Enhanced.exe'),'--web-login'],cwd=test,env=env,timeout=42)
    report = test / 'smoke.json'
    if not report.is_file() or report.stat().st_mtime < start:
        raise SystemExit('Smoke harness did not execute')
    sys.exit(child.returncode or json.loads(report.read_text(encoding='utf8')).get('exit',1))
