"""Blender 主线程上的无边框窗口跟随。保持独立顶层窗口，宿主退出不能销毁工程。"""
import ctypes as c
from ctypes import wintypes as w
import os
import time

user = c.WinDLL('user32', use_last_error=True)
user.GetForegroundWindow.restype = user.GetWindow.restype = w.HWND
user.SetWindowPos.argtypes = [w.HWND, w.HWND, c.c_int, c.c_int, c.c_int, c.c_int, w.UINT]
GWL_STYLE = -16
GWL_EXSTYLE = -20
WS_EX_TOPMOST, WS_EX_NOACTIVATE = 8, 0x08000000
SWP_NOOWNERZORDER = 0x200
WS_OVERLAPPEDWINDOW = 0x00CF0000
SWP_NOSIZE, SWP_NOMOVE, SWP_NOZORDER = 1, 2, 4
SWP_NOACTIVATE, SWP_FRAMECHANGED, SWP_SHOWWINDOW = 16, 32, 64
SW_HIDE, SW_SHOWNOACTIVATE, SW_RESTORE = 0, 4, 9
GW_OWNER = 4
HWND_TOPMOST, HWND_NOTOPMOST = -1, -2
SWP_LAYER = SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE


class Placement(c.Structure):
    _fields_ = [('length', w.UINT), ('flags', w.UINT), ('showCmd', w.UINT),
                ('min', w.POINT), ('max', w.POINT), ('normal', w.RECT)]


# 只认当前进程创建的 Blender 主窗口，重新吸附时不改用偏好设置或文件对话框。
window = None
saved = None
parked = False
bar = None


# 与 Mac 浮条共用动作码：1 引用、3 解除吸附。窗口消息不直接调用 bpy。
comctl = c.WinDLL('comctl32', use_last_error=True)
gdi = c.WinDLL('gdi32')
subclass = c.WINFUNCTYPE(w.LPARAM, w.HWND, w.UINT, w.WPARAM, w.LPARAM, w.WPARAM, w.WPARAM)
comctl.DefSubclassProc.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]
comctl.DefSubclassProc.restype = w.LPARAM
user.CreateWindowExW.restype = w.HWND
user.BeginPaint.restype = w.HDC
gdi.CreateFontW.restype = gdi.SelectObject.restype = gdi.CreateRoundRectRgn.restype = w.HANDLE


class Paint(c.Structure):
    _fields_ = [('dc', w.HDC), ('erase', w.BOOL), ('rect', w.RECT), ('restore', w.BOOL),
                ('update', w.BOOL), ('reserved', w.BYTE * 32)]


class Strip:
    def __init__(self, owner):
        self.offset = (16, 62)
        self.folded = False
        self.rect = self.drag = None
        self.scale = 1
        self.action = 0
        self.message = ''
        # 浮条归属 Blender，点击不抢走输入焦点。
        self.hwnd = user.CreateWindowExW(WS_EX_NOACTIVATE | 0x80, 'Static', 'Blender 桥接', 0x80000100,
                                         0, 0, 0, 0, owner, None, None, None)
        if not self.hwnd:
            raise c.WinError(c.get_last_error())
        self.proc = subclass(self.handle)
        if not comctl.SetWindowSubclass(self.hwnd, self.proc, 1, 0):
            user.DestroyWindow(self.hwnd)
            raise OSError('无法创建 Blender 浮动工具条')

    def place(self, bounds, scale):
        self.bounds, self.scale = bounds, scale
        x, y, right, bottom = bounds
        width, height = self.px(50 if self.folded else 174), self.px(36)
        left = min(max(2, self.px(self.offset[0])), max(2, right - x - width - 2))
        top = min(max(2, self.px(self.offset[1])), max(2, bottom - y - height - 2))
        rect = (x + left, y + top, width, height)
        if rect != self.rect:
            resized = not self.rect or rect[2:] != self.rect[2:]
            self.rect = rect
            user.SetWindowPos(self.hwnd, 0, *rect, SWP_NOACTIVATE | SWP_NOZORDER)
            if resized:
                radius = self.px(18)
                region = gdi.CreateRoundRectRgn(0, 0, width + 1, height + 1, radius, radius)
                if not user.SetWindowRgn(self.hwnd, w.HANDLE(region), True):
                    gdi.DeleteObject(w.HANDLE(region))
                user.InvalidateRect(self.hwnd, None, False)
        if not user.IsWindowVisible(self.hwnd):
            user.ShowWindow(self.hwnd, SW_SHOWNOACTIVATE)
        if self.message and time.monotonic() >= self.until:
            self.message = ''
            user.InvalidateRect(self.hwnd, None, False)

    def px(self, value):
        return round(value * self.scale)

    def draw(self):
        paint = Paint()
        dc = w.HDC(user.BeginPaint(self.hwnd, c.byref(paint)))
        try:
            gdi.SetBkMode(dc, 1)
            gdi.SetDCBrushColor(dc, 0x242220)
            user.FillRect(dc, c.byref(paint.rect), gdi.GetStockObject(18))
            for x in (7, 11):
                for y in (11, 17, 23):
                    dot = w.RECT(self.px(x), self.px(y), self.px(x+2), self.px(y+2))
                    gdi.SetDCBrushColor(dc, 0x9D9996)
                    user.FillRect(dc, c.byref(dot), gdi.GetStockObject(18))
            self.text(dc, '›' if self.folded else '‹', 17, 45, 20)
            if not self.folded:
                self.text(dc, self.message or '引用选中项', 45, 134, 13, 0x519FFF)
                self.text(dc, '↗', 134, 172, 18)
        finally:
            user.EndPaint(self.hwnd, c.byref(paint))

    def text(self, dc, label, left, right, size, color=0xFFFFFF):
        font = w.HANDLE(gdi.CreateFontW(-self.px(size), 0, 0, 0, 500, 0, 0, 0, 1, 0, 0, 5, 0, 'Microsoft YaHei UI'))
        old = gdi.SelectObject(dc, font)
        rect = w.RECT(self.px(left), 0, self.px(right), self.px(36))
        gdi.SetTextColor(dc, color)
        user.DrawTextW(dc, label, -1, c.byref(rect), 0x25)
        gdi.SelectObject(dc, w.HANDLE(old))
        gdi.DeleteObject(font)

    def handle(self, hwnd, msg, wp, lp, _id, _data):
        if msg == 0x21:  # WM_MOUSEACTIVATE
            return 3  # MA_NOACTIVATE
        if msg == 0x0F:  # WM_PAINT
            self.draw()
            return 0
        if msg == 0x201:  # WM_LBUTTONDOWN
            x = (lp & 0xffff) / self.scale
            if x < 17:
                self.drag = (lp & 0xffff, lp >> 16)
                user.SetCapture(hwnd)
            elif x < 45 or self.folded:
                self.folded = not self.folded
                self.place(self.bounds, self.scale)
            else:
                self.action = 1 if x < 134 else 3
            return 0
        if msg == 0x200 and self.drag:  # WM_MOUSEMOVE，捕获时坐标可能为负。
            dx = c.c_short(lp).value - self.drag[0]
            dy = c.c_short(lp >> 16).value - self.drag[1]
            self.offset = ((self.rect[0] - self.bounds[0] + dx) / self.scale,
                           (self.rect[1] - self.bounds[1] + dy) / self.scale)
            self.place(self.bounds, self.scale)
            return 0
        if msg in (0x202, 0x215):  # WM_LBUTTONUP / WM_CAPTURECHANGED
            if self.drag and msg == 0x202:
                user.ReleaseCapture()
            self.drag = None
            return 0
        return comctl.DefSubclassProc(hwnd, msg, wp, lp)


def ck_feedback(message):
    if bar:
        bar.message = message.decode()
        bar.until = time.monotonic() + 1.5
        user.InvalidateRect(bar.hwnd, None, False)


def pid(hwnd):
    value = w.DWORD()
    user.GetWindowThreadProcessId(hwnd, c.byref(value))
    return value.value


def is_shown():
    return bool(saved and not parked and user.IsWindowVisible(window) and not user.IsIconic(window))


def blender_windows():
    choices = []

    @c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
    def collect(hwnd, _):
        if pid(hwnd) == os.getpid() and user.IsWindowVisible(hwnd):
            name = c.create_unicode_buffer(128)
            user.GetClassNameW(hwnd, name, len(name))
            if name.value == 'GHOST_WindowClass':
                rect = w.RECT()
                user.GetWindowRect(hwnd, c.byref(rect))
                choices.append(((rect.right - rect.left) * (rect.bottom - rect.top), hwnd))
        return True

    user.EnumWindows(collect, 0)
    return [hwnd for _, hwnd in sorted(choices, reverse=True)]


suspended = []


def restore_dialogs():
    for hwnd in suspended:
        if pid(hwnd) == os.getpid():
            user.ShowWindow(hwnd, SW_SHOWNOACTIVATE)
    suspended.clear()


def park():
    global parked
    if saved and not parked:
        set_raised(False)
        user.ShowWindow(bar.hwnd, SW_HIDE)
        for hwnd in blender_windows():
            if hwnd != window and not user.IsIconic(hwnd):
                suspended.append(hwnd)
                user.ShowWindow(hwnd, SW_HIDE)
        user.ShowWindow(window, SW_HIDE)
        parked = True


def topmost(hwnd):
    return bool(user.GetWindowLongW(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST)


def set_raised(raised, front=None):
    if topmost(window) == raised and (not bar or topmost(bar.hwnd) == raised):
        return
    # 其他进程持有前台时，普通窗口即便传 SWP_NOACTIVATE 也可能被压在宿主后。
    # 仅在调整层级的瞬间标记为非激活窗，随后恢复正常鼠标和键盘交互。
    style = user.GetWindowLongW(window, GWL_EXSTYLE)
    if raised:
        user.SetWindowLongW(window, GWL_EXSTYLE, style | WS_EX_NOACTIVATE)
    layer = HWND_TOPMOST if raised else HWND_NOTOPMOST
    user.SetWindowPos(window, layer, 0, 0, 0, 0, SWP_LAYER | SWP_NOOWNERZORDER)
    if raised and not (style & WS_EX_NOACTIVATE):
        current = user.GetWindowLongW(window, GWL_EXSTYLE)
        user.SetWindowLongW(window, GWL_EXSTYLE, current & ~WS_EX_NOACTIVATE)
    if bar:
        user.SetWindowPos(bar.hwnd, layer, 0, 0, 0, 0, SWP_LAYER | SWP_NOOWNERZORDER)
    # 降层时回到新前台窗之后，而不是盖在所有普通窗口上。
    if not raised and front and front != window and not topmost(front):
        user.SetWindowPos(window, front, 0, 0, 0, 0, SWP_LAYER)
        user.SetWindowPos(bar.hwnd, front, 0, 0, 0, 0, SWP_LAYER | SWP_NOOWNERZORDER)


def ck_release():
    global saved, parked, bar
    if not saved:
        return
    if bar:
        user.DestroyWindow(bar.hwnd)
        bar = None
    style, placement, was_topmost = saved
    saved = None
    parked = False
    if window and pid(window) == os.getpid():
        set_raised(was_topmost)
        user.SetWindowLongW(window, GWL_STYLE, style)
        user.SetWindowPos(window, 0, 0, 0, 0, 0, SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER)
        user.SetWindowPlacement(window, c.byref(placement))
        if not user.IsWindowVisible(window):
            user.ShowWindow(window, SW_SHOWNOACTIVATE)
    restore_dialogs()


def ck_tick(host_pid, visible, page):
    global window, saved, parked, bar
    host, x, y, width, height = page
    if pid(host) != host_pid:
        return 3 if saved else -1
    if window and pid(window) != os.getpid():
        window = None
        if saved:
            return -2
    if saved and not parked and user.IsIconic(window):
        # 保留任务栏的还原入口，不能把最小化当作切换标签而隐藏主窗口。
        set_raised(False)
        if user.IsWindowVisible(bar.hwnd):
            user.ShowWindow(bar.hwnd, SW_HIDE)
        return 0
    if not visible or user.IsIconic(host) or not user.IsWindowVisible(host):
        park()
        return 0
    # 面板边界相对 Electron 客户区，以 DIP 表示。跨屏时按宿主的当前 DPI 重新换算。
    scale = user.GetDpiForWindow(host) / 96
    origin = w.POINT()
    client = w.RECT()
    if not user.ClientToScreen(host, c.byref(origin)) or not user.GetClientRect(host, c.byref(client)):
        return -1
    left, top = round(x * scale), round(y * scale)
    right = min(client.right, round((x + width) * scale))
    bottom = min(client.bottom, round((y + height) * scale))
    if left < 0 or top < 0 or right <= left or bottom <= top:
        park()
        return 0
    target = (origin.x + left, origin.y + top, origin.x + right, origin.y + bottom)
    flags = SWP_NOACTIVATE | SWP_NOZORDER
    if not saved:
        window = window or next((h for h in blender_windows() if not user.GetWindow(h, GW_OWNER)), None)
        if not window or user.IsIconic(window) or not user.IsWindowVisible(window):
            return -2
        placement = Placement(c.sizeof(Placement))
        if not user.GetWindowPlacement(window, c.byref(placement)):
            return -2
        if user.IsZoomed(window):
            user.ShowWindow(window, SW_RESTORE)
        style = user.GetWindowLongW(window, GWL_STYLE)
        saved = style, placement, topmost(window)
        user.SetWindowLongW(window, GWL_STYLE, style & ~WS_OVERLAPPEDWINDOW)
        flags |= SWP_FRAMECHANGED
        bar = Strip(window)
    if parked:
        flags |= SWP_SHOWWINDOW
        parked = False
    rect = w.RECT()
    user.GetWindowRect(window, c.byref(rect))
    if flags != (SWP_NOACTIVATE | SWP_NOZORDER) or target != (rect.left, rect.top, rect.right, rect.bottom):
        if not user.SetWindowPos(window, 0, target[0], target[1], right - left, bottom - top, flags):
            return -2
    front = user.GetForegroundWindow()
    # 宿主和 Blender 之间切焦时保持层级，避免宿主遮住视口直到下一轮轮询。
    # Windows 切换前台窗口时可能短暂返回空句柄。
    if front:
        set_raised(front in (host, window) and bool(user.IsWindowEnabled(window)), front)
    bar.place(target, scale)
    if suspended:
        restore_dialogs()
    action, bar.action = bar.action, 0
    return action
