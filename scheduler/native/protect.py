"""收紧底座目录和本地管道的 DACL。网络登录一律拒绝，其余仅当前 SID。"""
import ctypes as c
import subprocess
import sys

k = c.WinDLL("kernel32", use_last_error=True)
a = c.WinDLL("advapi32", use_last_error=True)
k.CreateFileW.restype = c.c_void_p
sid = subprocess.check_output(["whoami.exe", "/user", "/fo", "csv", "/nh"],
                              creationflags=subprocess.CREATE_NO_WINDOW).strip().split(b'"')[-2].decode("ascii")
directory, pipe = sys.argv[1:]
for name in [directory, pipe]:
    flags = 'OICI' if name == directory else ''
    sddl = f'D:P(D;{flags};GA;;;NU)(A;{flags};GA;;;{sid})'
    sd = c.c_void_p()
    if not a.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, c.byref(sd), None):
        raise c.WinError(c.get_last_error())
    if name == directory:
        ok = a.SetFileSecurityW(name, 0x80000004, sd)
    else:
        h = c.c_void_p(k.CreateFileW(name, 0x40000, 0, None, 3, 0, None))
        if h.value == c.c_void_p(-1).value:
            raise c.WinError(c.get_last_error())
        ok = a.SetKernelObjectSecurity(h, 4, sd)
    if not ok:
        raise c.WinError(c.get_last_error())
