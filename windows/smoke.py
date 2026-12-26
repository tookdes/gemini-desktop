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
    for name in ('smoke.cjs', 'task-mode.smoke.cjs', 'batch-delete.smoke.cjs'):
        shutil.copyfile(WIN / name, test / name)
    src = test / 'resources' / 'app' / 'src'
    main = src / 'main.js'
    build_info = (test / 'GEMINI_BUILD_INFO.txt').read_text(encoding='utf8', errors='replace')
    teamfood = 'teamfood' in build_info
    # No native account access or remote navigation during this isolated UI test.
    pid_fn, conn_fn, spawn_fn = ('OM()', 'XM()', 'Hl()') if teamfood else ('Px()', 'Qx()', 'Dx()')
    auth, start, status, request, stop = ('Jb', 'zu', 'Hb', 'iE', 'ju') if teamfood else ('VC', 'Sf', 'LC', 'XC', 'Xg')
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
            return reply?.ok && second?.ok && first===%s ? 'connected' : 'no-reply';
          }
        }
        return 'timeout';
      } finally {%s()}
    };
    ''' % (auth, start, spawn_fn, status, status, pid_fn, request, conn_fn, request, pid_fn, stop)).encode()
    source = main.read_bytes()
    gate = b'function VZ(){if(_e)return;' if teamfood else b'function y9(){if(me)return;'
    assert source.count(gate) == 1, gate
    source = source.replace(gate, gate.split(b'{')[0] + b'{return;')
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
