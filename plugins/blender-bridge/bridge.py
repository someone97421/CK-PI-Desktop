"""由插件启动的 Blender 实例专用；不注册为用户偏好中的插件。"""
import ctypes as c
import runpy
from types import SimpleNamespace
import json
import os
from pathlib import Path
import traceback
import uuid

import bpy
from bpy.app.handlers import persistent

root = Path(__file__).resolve().parent
windows = os.name == 'nt'
host = int(os.environ.pop('CK_DOCK_HOST'))
buffer = bytearray()
pending = bytearray()
page = None
visible = False
attached = False
instance = uuid.uuid4().hex
document = uuid.uuid4().hex
mcp = SimpleNamespace(**runpy.run_path(str(root / 'mcp/blender_bridge.py'), init_globals={
    'dock_session': os.environ.pop('CK_DOCK_SESSION', None),
    'resolve_reference': lambda ref: resolve(ref),
    'is_visible': lambda: visible and attached and (not windows or native.is_shown()),
}))
if windows:
    native = SimpleNamespace(**runpy.run_path(str(root / 'dock_win.py')))
    control = mcp.pipes.open_control(os.environ.pop('CK_DOCK_PIPE'))
    read, write, close = control.recv, control.send, control.close
else:
    native = c.CDLL(str(root / 'dock.dylib'))
    native.ck_tick.argtypes = [c.c_int, c.c_int, c.POINTER(c.c_double)]
    native.ck_feedback.argtypes = [c.c_char_p]
    native.ck_feedback.restype = native.ck_release.restype = None
    fd = 3
    os.set_inheritable(fd, False)
    os.set_blocking(fd, False)
    read = lambda size: os.read(fd, size)
    write = lambda data: os.write(fd, data)
    close = lambda: os.close(fd)


@persistent
def loaded(_):
    global document
    document = uuid.uuid4().hex


def emit(**data):
    pending.extend((json.dumps(data, ensure_ascii=False)+'\n').encode())
    flush()


def flush():
    if pending:
        try:
            del pending[:write(pending)]
        except BlockingIOError:
            # 大选区可能超过管道缓冲；下一次主线程回调继续，不阻塞 Blender。
            return


def reference():
    window = bpy.context.window_manager.windows[0]
    with bpy.context.temp_override(window=window):
        items = [dict(name=o.name, uid=o.session_uid, type=o.type, instance=instance,
                      document=document) for o in bpy.context.selected_objects]
    if items:
        emit(selection=items)
    else:
        native.ck_feedback('请先选中'.encode())


def resolve(ref):
    if not visible or not attached or ref['instance'] != instance or ref['document'] != document:
        raise ValueError('引用的 Blender 工程已切换，请重新引用')
    for obj in bpy.data.objects:
        if obj.session_uid == ref['uid'] and obj.type == ref['type']:
            return obj
    raise ValueError('引用的对象已删除或类型已改变，请重新引用')


def release():
    global attached, page, visible
    native.ck_release()
    attached = visible = False
    page = None
    mcp.stop()


def handle(msg):
    global page, visible
    if 'dock' in msg:
        page = msg['dock'] if windows else (c.c_double * 11)(*msg['dock'])
        visible = True
    if 'size' in msg and page is not None:
        if windows:
            page = msg['size']
        else:
            page[8:] = msg['size']
        visible = msg['visible']
    if 'feedback' in msg:
        native.ck_feedback(msg['feedback'].encode())
    if msg.get('release'):
        release()
        emit(state='free')


def tick():
    global attached
    try:
        flush()
        while True:
            try:
                part = read(65536)
            except BlockingIOError:
                break
            if not part:
                raise EOFError
            buffer.extend(part)
        while b'\n' in buffer:
            end = buffer.index(10)
            msg = json.loads(buffer[:end])
            del buffer[:end+1]
            handle(msg)
        if page is None:
            return 0.2
        result = native.ck_tick(host, int(visible), page)
        if result < 0 or result == 3:
            release()
            emit(state='free', error={-1: '没有定位到面板，请保持窗口不动并重新吸附',
                                      -2: '请先恢复 Blender 主窗口再吸附'}.get(result))
            return 0.2
        if not visible or (windows and not native.is_shown()):
            return 0.1
        if not attached:
            attached = True
            try:
                mcp.start()
                emit(state='docked')
            except OSError as exc:
                emit(state='docked', error=f'MCP 连接失败：{exc}')
        if result == 1:
            reference()
        return 0.035
    except (EOFError, BrokenPipeError, ConnectionResetError):
        pass
    except Exception:
        traceback.print_exc()
    release()
    bpy.app.handlers.load_post.remove(loaded)
    close()
    return None


bpy.app.handlers.load_post.append(loaded)
bpy.app.timers.register(tick, first_interval=0.65, persistent=True)
emit(state='ready')
