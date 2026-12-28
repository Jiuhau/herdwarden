"""Windows 作业对象的最小封装。进程一律按「进程号 + 启动时间」认，防止进程号被复用。"""
import ctypes
import os
import time
from ctypes import wintypes as w

k32 = ctypes.WinDLL('kernel32', use_last_error=True)
ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA = 183, 2, 234
KILL_ON_JOB_CLOSE = 0x2000
JOB_ALL_ACCESS = 0x1F001F
QUERY_LIMITED, TERMINATE, SYNCHRONIZE = 0x1000, 0x0001, 0x00100000


class BASIC(ctypes.Structure):
    _fields_ = [('PerProcessUserTimeLimit', ctypes.c_int64), ('PerJobUserTimeLimit', ctypes.c_int64),
                ('LimitFlags', w.DWORD), ('MinimumWorkingSetSize', ctypes.c_size_t), ('MaximumWorkingSetSize', ctypes.c_size_t),
                ('ActiveProcessLimit', w.DWORD), ('Affinity', ctypes.c_size_t), ('PriorityClass', w.DWORD), ('SchedulingClass', w.DWORD)]


class EXTENDED(ctypes.Structure):
    _fields_ = [('Basic', BASIC), ('Io', ctypes.c_uint64 * 6), ('ProcessMemoryLimit', ctypes.c_size_t),
                ('JobMemoryLimit', ctypes.c_size_t), ('PeakProcessMemoryUsed', ctypes.c_size_t), ('PeakJobMemoryUsed', ctypes.c_size_t)]


def _sig(name, res, *args):
    f = getattr(k32, name)
    f.restype, f.argtypes = res, args
    return f


CreateJobObject = _sig('CreateJobObjectW', w.HANDLE, ctypes.c_void_p, w.LPCWSTR)
OpenJobObject = _sig('OpenJobObjectW', w.HANDLE, w.DWORD, w.BOOL, w.LPCWSTR)
SetInformationJobObject = _sig('SetInformationJobObject', w.BOOL, w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD)
QueryInformationJobObject = _sig('QueryInformationJobObject', w.BOOL, w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD, ctypes.POINTER(w.DWORD))
AssignProcessToJobObject = _sig('AssignProcessToJobObject', w.BOOL, w.HANDLE, w.HANDLE)
TerminateJobObject = _sig('TerminateJobObject', w.BOOL, w.HANDLE, w.UINT)
OpenProcess = _sig('OpenProcess', w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
TerminateProcess = _sig('TerminateProcess', w.BOOL, w.HANDLE, w.UINT)
WaitForSingleObject = _sig('WaitForSingleObject', w.DWORD, w.HANDLE, w.DWORD)
GetProcessTimes = _sig('GetProcessTimes', w.BOOL, w.HANDLE, *[ctypes.POINTER(ctypes.c_uint64)] * 4)
QueryFullProcessImageName = _sig('QueryFullProcessImageNameW', w.BOOL, w.HANDLE, w.DWORD, w.LPWSTR, ctypes.POINTER(w.DWORD))
CloseHandle = _sig('CloseHandle', w.BOOL, w.HANDLE)
GetCurrentProcess = _sig('GetCurrentProcess', w.HANDLE)


def fail(what):
    raise OSError(f'{what} 失败：{ctypes.FormatError(ctypes.get_last_error()).strip()}')


def create_job(name=None):
    """返回 (句柄, 是否新建)。同名作业对象还在，说明里面还有活进程或别人正持有它。"""
    ctypes.set_last_error(0)
    h = CreateJobObject(None, name)
    if not h:
        fail('建作业对象')
    if ctypes.get_last_error() == ERROR_ALREADY_EXISTS:
        return h, False
    info = EXTENDED()
    info.Basic.LimitFlags = KILL_ON_JOB_CLOSE
    if not SetInformationJobObject(h, 9, ctypes.byref(info), ctypes.sizeof(info)):
        fail('设置作业对象')
    return h, True


def join_job(h):
    """把自己放进去，之后生的子进程天然在里面，没有先跑后装的空档。"""
    if not AssignProcessToJobObject(h, GetCurrentProcess()):
        fail('加入作业对象')


def open_job(name):
    h = OpenJobObject(JOB_ALL_ACCESS, False, name)
    if not h and ctypes.get_last_error() != ERROR_FILE_NOT_FOUND:
        fail('打开作业对象')
    return h or None


def job_pids(h):
    size = 256
    while True:
        class L(ctypes.Structure):
            _fields_ = [('assigned', w.DWORD), ('count', w.DWORD), ('pids', ctypes.c_size_t * size)]
        b = L()
        if QueryInformationJobObject(h, 3, ctypes.byref(b), ctypes.sizeof(b), None):
            return [int(p) for p in b.pids[:b.count]]
        if ctypes.get_last_error() != ERROR_MORE_DATA:
            fail('读作业对象')
        size *= 4


def started_at(pid):
    """启动时间（Windows FILETIME 整数）。进程不在或已退出返回 None。"""
    h = OpenProcess(QUERY_LIMITED | SYNCHRONIZE, False, pid)
    if not h:
        return None
    try:
        if WaitForSingleObject(h, 0) == 0:
            return None
        t = [ctypes.c_uint64() for _ in range(4)]
        return t[0].value if GetProcessTimes(h, *map(ctypes.byref, t)) else None
    finally:
        CloseHandle(h)


def describe(pid):
    start = started_at(pid)
    if start is None:
        return None
    name = ''
    h = OpenProcess(QUERY_LIMITED, False, pid)
    if h:
        buf, n = ctypes.create_unicode_buffer(1024), w.DWORD(1024)
        if QueryFullProcessImageName(h, 0, buf, ctypes.byref(n)):
            name = buf.value
        CloseHandle(h)
    # 启动时间超出 JS 安全整数，一律用字符串传
    return {'pid': pid, 'startedAt': str(start), 'image': name}


def job_processes(h):
    return [d for d in map(describe, job_pids(h)) if d]


def wait_empty(name, seconds):
    """等同名作业对象消失或清空。返回剩下的进程，空列表就是全死了。"""
    end = time.monotonic() + seconds
    while True:
        h = open_job(name)
        if not h:
            return []
        try:
            left = job_processes(h)
        finally:
            CloseHandle(h)
        if not left or time.monotonic() >= end:
            return left
        time.sleep(0.05)


def kill_job(name, seconds=10):
    h = open_job(name)
    if not h:
        return []
    try:
        TerminateJobObject(h, 1)
    finally:
        CloseHandle(h)
    return wait_empty(name, seconds)


def kill_exact(pid, start):
    """只杀进程号和启动时间都对得上的那个。返回 killed / gone / reused。"""
    now = started_at(pid)
    if now is None:
        return 'gone'
    if str(now) != str(start):
        return 'reused'
    h = OpenProcess(TERMINATE | QUERY_LIMITED | SYNCHRONIZE, False, pid)
    if not h:
        return 'gone'
    try:
        # 拿到句柄后再核一次，句柄在手进程号就不会再被复用
        t = [ctypes.c_uint64() for _ in range(4)]
        if not GetProcessTimes(h, *map(ctypes.byref, t)) or str(t[0].value) != str(start):
            return 'reused'
        TerminateProcess(h, 1)
        WaitForSingleObject(h, 5000)
        return 'killed'
    finally:
        CloseHandle(h)


def job_name(instance, task):
    return f'Local\\agent-scheduler-{instance}-{task}'


def self_identity():
    return {'pid': os.getpid(), 'startedAt': str(started_at(os.getpid()))}
