import atexit
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import socket
import time
import traceback

if os.name == 'nt':
    import runpy
    from types import SimpleNamespace
    pipes = SimpleNamespace(**runpy.run_path(str(Path(__file__).with_name('win_pipe.py'))))
else:
    import fcntl

_loop = None


def endpoint(session_id=None):
    folder = os.path.normcase(Path(__file__).resolve().parent)
    plugin = hashlib.sha256(os.fsencode(folder)).hexdigest()[:16]
    if os.name == 'nt':
        session = hashlib.sha256(session_id.encode()).hexdigest()[:16]
        return rf'\\.\pipe\ck-blender-{pipes.USER}-{plugin}-{session}'
    folder = Path(f'/tmp/ck-blender-{os.getuid()}-{plugin}')
    folder.mkdir(mode=0o700, exist_ok=True)
    info = folder.lstat()
    if folder.is_symlink() or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PermissionError(folder)
    return folder / 'bridge.sock'


def _execute(data, deadline):
    import bpy
    out, err = io.StringIO(), io.StringIO()
    try:
        if not is_visible():
            raise RuntimeError('请先回到对应的 Blender 面板')
        code, strict, refs = json.loads(data)
        scope = {'__name__': '__main__', 'bpy': bpy, 'result': {},
                 'targets': [resolve_reference(ref) for ref in refs]}
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            exec(code, scope)
        check = scope.get('check_is_finished')
        value = scope['result']
        if check is not None:
            while (value := check()) is None:
                if not is_visible():
                    raise RuntimeError('Blender 面板已切换')
                if time.monotonic() >= deadline:
                    raise TimeoutError
                yield 0.05
        return json.dumps(dict(status='ok', result=value, stdout=out.getvalue(), stderr=err.getvalue()),
                          default=None if strict else repr).encode()
    except Exception:
        return json.dumps(dict(status='error', message=traceback.format_exc(),
                               stdout=out.getvalue(), stderr=err.getvalue())).encode()


def _serve():
    path = endpoint(dock_session if os.name == 'nt' else None)
    if os.name == 'nt':
        yield from pipes.serve(path, _execute)
        return
    with path.with_suffix('.lock').open('a') as lock, socket.socket(socket.AF_UNIX) as listener:
        # 独占后才清理上次异常退出的套接字，不能抢走仍运行实例的连接。
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        path.unlink(missing_ok=True)
        listener.bind(str(path))
        try:
            listener.listen()
            listener.setblocking(False)
            while True:
                try:
                    client, _ = listener.accept()
                except BlockingIOError:
                    yield 0.08
                    continue
                with client:
                    client.setblocking(False)
                    deadline = time.monotonic() + 300
                    data = bytearray()
                    try:
                        while True:
                            try:
                                part = client.recv(65536)
                            except BlockingIOError:
                                if time.monotonic() >= deadline:
                                    raise TimeoutError
                                yield 0.01
                                continue
                            if not part:
                                break
                            data.extend(part)
                        pending = memoryview((yield from _execute(data, deadline)))
                        while pending:
                            try:
                                pending = pending[client.send(pending):]
                            except BlockingIOError:
                                if time.monotonic() >= deadline:
                                    raise TimeoutError
                                yield 0.01
                    except OSError:
                        traceback.print_exc()
        finally:
            path.unlink(missing_ok=True)


def _tick():
    return next(_loop)


def start():
    import bpy
    global _loop
    if _loop is None:
        loop = _serve()
        delay = next(loop)
        _loop = loop
        bpy.app.timers.register(_tick, first_interval=delay, persistent=True)
        atexit.register(loop.close)


def stop():
    import bpy
    global _loop
    if _loop is not None:
        if bpy.app.timers.is_registered(_tick):
            bpy.app.timers.unregister(_tick)
        atexit.unregister(_loop.close)
        _loop.close()
        _loop = None
