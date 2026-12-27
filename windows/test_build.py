"""Offline publication tests: python -B -m unittest discover -s windows."""
import hashlib
import io
import shutil
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

if __package__:
    from . import build, connector_build
else:
    import build
    import connector_build


class PublicationTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.out = root / 'dist' / 'GeminiEnhanced'
        self.app = self.out / 'resources' / 'app'
        self.exe = self.out / 'EnhancedTasks.exe'
        self.backup = self.out / '.build-backup'
        self.stage = self.out / '.build-staging'
        self.extras = ('GEMINI_BUILD_INFO.txt', 'LICENSE.google', 'Start Gemini.cmd',
                       'Start Gemini - Proxy.cmd', 'README.md', 'Safe Mode.cmd')
        self.runtime = self.out / 'Gemini Enhanced.exe'
        self.outputs = [self.app, self.exe, *(self.out / name for name in self.extras), self.runtime]
        self.icons = self.enterContext(patch.object(build, 'apply_icons'))
        self.enterContext(patch.multiple(build, OUT=self.out, APP=self.app,
                                         UPSTREAM_PROD=root / 'prod', UPSTREAM_TEAMFOOD=root / 'teamfood'))
        for upstream in (build.UPSTREAM_PROD, build.UPSTREAM_TEAMFOOD):
            src = upstream / 'app' / 'src'
            (src / 'settings').mkdir(parents=True)
            (src / 'main.js').write_text(upstream.name)
            (upstream / 'GEMINI_BUILD_INFO.txt').write_text(upstream.name)
            (upstream / 'LICENSE').write_text('vendor')

        # As in the pinned Electron archive, default_app.asar is the only
        # resources/ entry, and it is explicitly excluded from extraction.
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, 'w') as archive:
            archive.writestr('resources.pak', b'assets')
            archive.writestr('icudtl.dat', b'data')
            archive.writestr('resources/default_app.asar', b'unused')
            archive.writestr('electron.exe', b'electron')
            archive.writestr('ffmpeg.dll', b'media')
        self.download = self.enterContext(patch.object(build, 'download', return_value=buf.getvalue()))
        self.enterContext(patch.dict('sys.modules', connector_build=connector_build))
        self.enterContext(patch.object(connector_build, 'build_connector',
                                       side_effect=lambda dest, test: dest.write_bytes(b'new connector')))
        self.enterContext(patch.object(build.subprocess, 'run', side_effect=self.patch_app))
        self.stale = None

    def patch_app(self, args, check):
        # Simulate the two patchers' relative lookup without vendor bundles.
        node, script, app = args
        self.assertEqual(node, 'node')
        self.assertTrue(check)
        src = Path(app) / 'src'
        variant = (src / 'main.js').read_text()
        self.assertEqual(Path(script).name, 'prepare-teamfood.cjs' if variant == 'teamfood' else 'prepare.cjs')
        digest = hashlib.sha256((src.parent / '../../EnhancedTasks.exe').read_bytes()).hexdigest()
        for name in ('main.js', 'windows.cjs'):
            (src / name).write_text('old hash' if self.stale == name else digest)

    def seed_previous_build(self):
        self.app.mkdir(parents=True)
        (self.app / 'previous').write_text('last working app')
        build.electron()
        for dest in self.outputs[1:-1]:
            dest.write_text('previous ' + dest.name)

    def files(self):
        return {p.relative_to(self.out): p.read_bytes() for p in self.out.rglob('*') if p.is_file()}

    def test_prod_and_teamfood_clean_and_update(self):
        for teamfood in (False, True):
            for update in (False, True):
                with self.subTest(teamfood=teamfood, update=update):
                    if update:
                        self.exe.write_bytes(b'old connector')
                    build.prepare(teamfood)
                    digest = hashlib.sha256(self.exe.read_bytes()).hexdigest()
                    for name in ('main.js', 'windows.cjs'):
                        self.assertEqual((self.app / 'src' / name).read_text(), digest)
                    self.assertEqual((self.out / self.extras[0]).read_text(), 'teamfood' if teamfood else 'prod')
                    self.assertTrue(all(dest.exists() for dest in self.outputs))
                    self.assertFalse(self.backup.exists() or self.stage.exists())
            shutil.rmtree(self.out)
        self.assertEqual(self.download.call_count, 2)

    def test_icon_applied_on_clean_and_cached_runtime(self):
        def brand(root):
            self.assertEqual(root, self.stage)
            exe = root / self.runtime.name
            self.assertTrue(exe.exists())
            exe.write_bytes(b'branded')
        self.icons.side_effect = brand
        for teamfood in (True, False):
            build.prepare(teamfood)
            self.assertEqual(self.runtime.read_bytes(), b'branded')
            self.runtime.write_bytes(b'electron')
        self.assertEqual(self.icons.call_count, 2)
        self.assertEqual(self.download.call_count, 1)

    def test_icon_failure_preserves_previous_build(self):
        self.seed_previous_build()
        before = self.files()
        self.icons.side_effect = ValueError('Invalid icon')
        with self.assertRaisesRegex(ValueError, 'Invalid icon'):
            build.prepare(True)
        self.assertEqual(self.files(), before)

    def test_interrupted_electron_extraction_retries_without_partial_runtime(self):
        copy = shutil.copyfileobj
        for failed in ('electron.exe', 'ffmpeg.dll'):
            with self.subTest(entry=failed):
                def interrupt(src, dst):
                    if src.name == failed:
                        dst.write(src.read(1))
                        raise OSError('Interrupted')
                    copy(src, dst)

                with patch.object(shutil, 'copyfileobj', interrupt), self.assertRaisesRegex(OSError, 'Interrupted'):
                    build.prepare()
                self.assertEqual(list(self.out.iterdir()), [])
                build.prepare()
                self.assertEqual((self.out / 'Gemini Enhanced.exe').read_bytes(), b'electron')
                self.assertEqual((self.out / 'resources.pak').read_bytes(), b'assets')
                self.assertEqual((self.out / 'ffmpeg.dll').read_bytes(), b'media')
                self.assertFalse(list(self.out.glob('.electron-*')))
                shutil.rmtree(self.out)

    def test_failed_asset_move_does_not_publish_executable(self):
        replace = Path.replace

        def locked(src, dest):
            if dest == self.out / 'ffmpeg.dll':
                raise PermissionError('Locked DLL')
            return replace(src, dest)

        with patch.object(Path, 'replace', locked), self.assertRaisesRegex(PermissionError, 'Locked DLL'):
            build.prepare()
        self.assertFalse((self.out / 'Gemini Enhanced.exe').exists())
        self.assertFalse(list(self.out.glob('.electron-*')))
        build.prepare()
        self.assertTrue(build._runtime_ready(self.out))
        self.assertEqual(self.download.call_count, 2)

    def test_repair_partial_legacy_runtime_preserves_existing_build_on_failure(self):
        self.seed_previous_build()
        for name in ('Gemini Enhanced.exe', 'resources.pak'):
            with self.subTest(name=name):
                damaged = self.out / name
                expected = damaged.read_bytes()
                if name.endswith('.exe'):
                    damaged.write_bytes(b'')
                else:
                    damaged.unlink()
                before = self.files()
                with patch.object(shutil, 'copyfileobj', side_effect=OSError('Interrupted')), self.assertRaises(OSError):
                    build.prepare()
                self.assertEqual(self.files(), before)
                build.prepare()
                self.assertEqual(damaged.read_bytes(), expected)
                self.assertFalse(list(self.out.glob('.electron-*')))

    def test_stale_digest_aborts_before_publication(self):
        self.seed_previous_build()
        before = self.files()
        for self.stale in ('main.js', 'windows.cjs'):
            with self.assertRaisesRegex(RuntimeError, self.stale):
                build.prepare()
            self.assertEqual(self.files(), before)

    def fail_moves(self, *moves):
        rename = Path.rename

        def fail(src, dest):
            if (src, dest) in moves:
                raise PermissionError(f'Locked {src}')
            return rename(src, dest)

        return patch.object(Path, 'rename', fail)

    def test_each_backup_and_publish_failure_keeps_previous_build(self):
        self.seed_previous_build()
        before = self.files()
        for dest in self.outputs:
            staged = self.stage / dest.relative_to(self.out)
            for move in ((dest, self.backup / dest.name), (staged, dest)):
                for teamfood in (False, True):
                    with self.subTest(move=move, teamfood=teamfood), self.fail_moves(move):
                        with self.assertRaises(PermissionError):
                            build.prepare(teamfood)
                        self.assertEqual(self.files(), before)
                        self.assertFalse(self.backup.exists() or self.stage.exists())

    def test_failed_restore_keeps_backup_even_on_next_build(self):
        self.seed_previous_build()
        with self.fail_moves((self.stage / self.exe.name, self.exe), (self.backup / self.exe.name, self.exe)):
            with self.assertRaisesRegex(RuntimeError, 'rollback incomplete'):
                build.prepare()
        self.assertTrue((self.app / 'previous').exists())
        self.assertEqual((self.backup / self.exe.name).read_bytes(), b'previous EnhancedTasks.exe')
        before = self.files()
        with self.assertRaisesRegex(RuntimeError, '.build-backup'):
            build.prepare()
        self.assertEqual(self.files(), before)

    def test_locked_new_app_does_not_discard_backup_or_block_exe_restore(self):
        self.seed_previous_build()
        with self.fail_moves((self.stage / self.exe.name, self.exe),
                             (self.app, self.stage / 'resources' / 'app')):
            with self.assertRaisesRegex(RuntimeError, 'rollback incomplete'):
                build.prepare()
        self.assertTrue((self.backup / 'app' / 'previous').exists())
        self.assertEqual(self.exe.read_bytes(), b'previous EnhancedTasks.exe')


if __name__ == '__main__':
    unittest.main()
