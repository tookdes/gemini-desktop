"""Keep the pinned Electron executable, window and tray icons in sync."""
import ctypes as ct
from pathlib import Path
import struct

LOCAL_ICON = Path(__file__).with_name('gemini.ico')
PNG = b'\x89PNG\r\n\x1a\n'
# Electron 45.6.1 win-x64 uses RT_GROUP_ICON #1, language en-US.
LANG = 1033


def icon_resources(data):
    if len(data) < 6:
        raise ValueError('Missing ICO header')
    reserved, kind, count = struct.unpack_from('<HHH', data)
    end = 6 + 16 * count
    if reserved or kind != 1 or not 1 <= count <= 256 or end > len(data):
        raise ValueError('Invalid ICO directory')
    group = bytearray(data[:6])
    resources = {}
    for i in range(count):
        pos = 6 + 16 * i
        size, offset = struct.unpack_from('<II', data, pos + 8)
        if not size or offset < end or offset + size > len(data):
            raise ValueError('Invalid ICO image range')
        group.extend(data[pos:pos + 12] + struct.pack('<H', i + 1))
        resources[3, i + 1] = data[offset:offset + size]
    resources[14, 1] = bytes(group)
    return resources


def _api():
    # Declare pointer-sized handles explicitly; ctypes defaults to 32-bit int.
    dll = ct.WinDLL('kernel32', use_last_error=True)
    ptr, path, flag, word, size = ct.c_void_p, ct.c_wchar_p, ct.c_int, ct.c_ushort, ct.c_uint32
    for name, result, *args in (
        ('BeginUpdateResourceW', ptr, path, flag),
        ('UpdateResourceW', flag, ptr, ptr, ptr, word, ct.c_char_p, size),
        ('EndUpdateResourceW', flag, ptr, flag),
        ('LoadLibraryExW', ptr, path, ptr, size),
        ('FindResourceExW', ptr, ptr, ptr, ptr, word),
        ('SizeofResource', size, ptr, ptr), ('LoadResource', ptr, ptr, ptr),
        ('LockResource', ptr, ptr), ('FreeLibrary', flag, ptr),
    ):
        func = getattr(dll, name)
        func.argtypes, func.restype = args, result
        func.errcheck = _check
    return dll


def _check(result, func, args):
    if not result:
        raise ct.WinError(ct.get_last_error())
    return result


def verify_exe(exe, resources):
    api = _api()
    module = api.LoadLibraryExW(str(exe.resolve()), None, 0x22)  # data + image resource, no execution
    try:
        for (kind, number), expected in resources.items():
            entry = api.FindResourceExW(module, kind, number, LANG)
            size = api.SizeofResource(module, entry)
            address = api.LockResource(api.LoadResource(module, entry))
            if ct.string_at(address, size) != expected:
                raise ValueError(f'Wrong icon resource {kind}:{number} in {exe}')
    finally:
        api.FreeLibrary(module)


def apply_icons(root, local_icon=LOCAL_ICON):
    assets = root / 'resources' / 'app' / 'assets'
    exe = root / 'Gemini Enhanced.exe'
    override = local_icon.is_file()
    data = (local_icon if override else assets / 'icon.ico').read_bytes()
    resources = icon_resources(data)
    if override:
        png = next((img for img in resources.values() if img.startswith(PNG) and
                    img[16:24] == struct.pack('>II', 256, 256)), None)
        if not png:
            raise ValueError('Local gemini.ico must contain a 256x256 PNG')
        (assets / 'icon.ico').write_bytes(data)
        (assets / 'icon.png').write_bytes(png)
    api = _api()
    handle = api.BeginUpdateResourceW(str(exe.resolve()), False)
    try:
        for (kind, number), payload in resources.items():
            api.UpdateResourceW(handle, kind, number, LANG, payload, len(payload))
    except BaseException:
        api.EndUpdateResourceW(handle, True)
        raise
    api.EndUpdateResourceW(handle, False)
    verify_exe(exe, resources)
    print('Verified Windows icon:', 'local' if override else 'vendor', len(resources) - 1, 'sizes')
