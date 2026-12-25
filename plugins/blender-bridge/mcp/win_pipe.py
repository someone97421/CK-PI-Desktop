import _winapi as win
import ctypes as c
from ctypes.wintypes import DWORD, HANDLE, LPWSTR
import json
import time

kernel = c.WinDLL('kernel32', use_last_error=True)
security = c.WinDLL('advapi32', use_last_error=True)
PIPE_NOWAIT = 1
PIPE_REJECT_REMOTE_CLIENTS = 8
CHUNK = 65536


class SecurityAttributes(c.Structure):
    _fields_ = [('length', DWORD), ('descriptor', c.c_void_p), ('inherit', DWORD)]


def _check(ok):
    if not ok:
        raise c.WinError(c.get_last_error())


def _user_sid(process):
    token = HANDLE()
    _check(security.OpenProcessToken(HANDLE(process), 8, c.byref(token)))  # TOKEN_QUERY
    try:
        size = DWORD()
        security.GetTokenInformation(token, 1, None, 0, c.byref(size))  # TokenUser
        info = c.create_string_buffer(size.value)
        _check(security.GetTokenInformation(token, 1, info, size, c.byref(size)))
        sid = LPWSTR()
        _check(security.ConvertSidToStringSidW(c.c_void_p.from_buffer(info), c.byref(sid)))
        try:
            return sid.value
        finally:
            kernel.LocalFree(sid)
    finally:
        win.CloseHandle(token.value)


USER = _user_sid(win.GetCurrentProcess())


class Pipe:
    def __init__(self, handle):
        self.handle = handle

    def close(self):
        if self.handle is not None:
            win.CloseHandle(self.handle)
            self.handle = None

    def recv(self, size):
        # Blender 内置 Python 的 _winapi.ReadFile 会丢失非阻塞读的错误码。
        data = c.create_string_buffer(size)
        count = DWORD()
        if kernel.ReadFile(HANDLE(self.handle), data, size, c.byref(count), None):
            return data.raw[:count.value]
        error = c.get_last_error()
        if error == win.ERROR_NO_DATA:
            raise BlockingIOError
        if error in (win.ERROR_BROKEN_PIPE, 233):  # ERROR_PIPE_NOT_CONNECTED
            return b''
        raise c.WinError(error)

    def send(self, data):
        chunk = bytes(data[:CHUNK])
        written = DWORD()
        if not kernel.WriteFile(HANDLE(self.handle), chunk, len(chunk), c.byref(written), None):
            error = c.get_last_error()
            if error in (win.ERROR_NO_DATA, win.ERROR_BROKEN_PIPE, 233):
                raise BrokenPipeError
            raise c.WinError(error)
        count = written.value
        if not count and data:
            raise BlockingIOError
        return count


def open_control(name):
    if not name.startswith('\\\\.\\pipe\\'):
        raise ValueError('需要本机管道路径')
    # 禁止服务端模拟客户端身份；发送数据前核对服务端用户。
    try:
        handle = win.CreateFile(name, win.GENERIC_READ | win.GENERIC_WRITE, 0, 0,
                                win.OPEN_EXISTING, 0x100000, 0)  # SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS
    except OSError as exc:
        if exc.winerror in (2, win.ERROR_PIPE_BUSY):
            raise BlockingIOError(0, exc.strerror, name, exc.winerror) from exc
        raise
    try:
        pid = DWORD()
        _check(kernel.GetNamedPipeServerProcessId(HANDLE(handle), c.byref(pid)))
        process = win.OpenProcess(0x1000, False, pid.value)  # PROCESS_QUERY_LIMITED_INFORMATION
        try:
            if _user_sid(process) != USER:
                raise PermissionError(name)
        finally:
            win.CloseHandle(process)
        win.SetNamedPipeHandleState(handle, PIPE_NOWAIT, None, None)
        return Pipe(handle)
    except BaseException:
        win.CloseHandle(handle)
        raise


def _listen(name):
    descriptor = c.c_void_p()
    _check(security.ConvertStringSecurityDescriptorToSecurityDescriptorW(
        f'D:P(A;;GA;;;{USER})', 1, c.byref(descriptor), None))
    try:
        attrs = SecurityAttributes(c.sizeof(SecurityAttributes), descriptor, False)
        return Pipe(win.CreateNamedPipe(name, win.PIPE_ACCESS_DUPLEX | win.FILE_FLAG_FIRST_PIPE_INSTANCE,
                                        PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS, 1, CHUNK, CHUNK,
                                        0, c.addressof(attrs)))
    finally:
        kernel.LocalFree(descriptor)


def _transfer(pipe, deadline, data=None):
    # JSON 字符串内的换行已转义。收到完整回执后客户端关闭，避免服务端阻塞刷新。
    pending = memoryview(data + b'\n') if data is not None else None
    received = bytearray()
    while time.monotonic() < deadline:
        try:
            if pending is not None:
                pending = pending[pipe.send(pending):]
                if not pending:
                    return
            else:
                chunk = pipe.recv(CHUNK)
                if not chunk:
                    raise BrokenPipeError
                received.extend(chunk)
                if chunk.endswith(b'\n'):
                    return received
        except BlockingIOError:
            yield 0.01
        else:
            yield 0.0
    raise TimeoutError


def serve(name, execute):
    pipe = _listen(name)
    handle = HANDLE(pipe.handle)
    try:
        while True:
            if not kernel.ConnectNamedPipe(handle, None):
                error = c.get_last_error()
                if error == 536:  # ERROR_PIPE_LISTENING
                    yield 0.08
                    continue
                if error == win.ERROR_NO_DATA:
                    _check(kernel.DisconnectNamedPipe(handle))
                    continue
                if error != win.ERROR_PIPE_CONNECTED:
                    raise c.WinError(error)
            try:
                deadline = time.monotonic() + 300
                request = yield from _transfer(pipe, deadline)
                response = yield from execute(request, deadline)
                yield from _transfer(pipe, deadline, response)
                while time.monotonic() < deadline:
                    try:
                        pipe.recv(1)
                        break
                    except BlockingIOError:
                        yield 0.01
            except (BrokenPipeError, TimeoutError):
                pass
            finally:
                _check(kernel.DisconnectNamedPipe(handle))
    finally:
        pipe.close()


def request(name, data):
    deadline = time.monotonic() + 300
    while True:
        try:
            pipe = open_control(name)
            break
        except OSError as exc:
            if exc.winerror != win.ERROR_PIPE_BUSY or time.monotonic() >= deadline:
                raise ConnectionError('请先在插件中启动专属 Blender') from exc
            time.sleep(0.025)
    try:
        for delay in _transfer(pipe, deadline, data):
            time.sleep(delay)
        response = _transfer(pipe, deadline)
        while True:
            try:
                time.sleep(next(response))
            except StopIteration as done:
                return json.loads(done.value)
    finally:
        pipe.close()
