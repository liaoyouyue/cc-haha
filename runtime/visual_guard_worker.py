import ctypes
import hashlib
import json
import os
import queue
import sys
import threading
import time
import traceback

import numpy as np
import win32con
import win32gui
import win32process
from mss import mss
from PIL import Image
from rapidocr_onnxruntime import RapidOCR

try:
    import uiautomation
except Exception:  # the Python fallback may not have it; OCR still works
    uiautomation = None

try:  # Windows' own OCR engine, reached through WinRT
    import winsdk.windows.graphics.imaging as _win_imaging
    import winsdk.windows.storage.streams as _win_streams

    class _WinSdk:
        InMemoryRandomAccessStream = _win_streams.InMemoryRandomAccessStream
        DataWriter = _win_streams.DataWriter
        BitmapDecoder = _win_imaging.BitmapDecoder

    winsdk = _WinSdk()
except Exception:
    winsdk = None

_win_engine = None

# A frozen (PyInstaller) build inherits the OEM code page for stdio even when
# PYTHONUTF8/PYTHONIOENCODING are set, which mangles Chinese window titles on
# the wire. Pin both streams to UTF-8 instead of trusting the environment.
# A --windowed build reports None for a stream it has no console for, which is
# why this is guarded rather than unconditional.
# Reconfiguring a stream that was already read raises, and this module is also
# imported by hosts that speak their own protocol on the same streams, so only
# touch streams that have not been touched yet.
for _stream in (sys.stdin, sys.stdout):
    if _stream is None or not hasattr(_stream, "reconfigure"):
        continue
    try:
        if getattr(_stream, "closed", False):
            continue
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (ValueError, OSError):
        # Already read from (or otherwise locked) — leave it alone.
        pass

DWMWA_CLOAKED = 14
# Renders the window's own content into the DC, so it works whether or not the
# window is in front. Plain PrintWindow (flag 0) comes back all black for
# modern/DirectComposition windows that this flag handles.
PW_RENDERFULLCONTENT = 0x00000002
SRCCOPY = 0x00CC0020
DIB_RGB_COLORS = 0
_dwmapi = ctypes.windll.dwmapi
_user32 = ctypes.windll.user32
_gdi32 = ctypes.windll.gdi32


def _pin_dpi_awareness():
    """UIA reports rectangles in physical pixels; a DPI-unaware process sees a
    scaled, virtualized screen instead, so OCR boxes and control boxes drift
    apart on any display above 100%. Per-monitor-v2 makes both agree."""
    try:
        if _user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4)):  # PER_MONITOR_AWARE_V2
            return
    except Exception:
        pass
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        pass


_pin_dpi_awareness()


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [
        ("biSize", ctypes.c_uint32), ("biWidth", ctypes.c_int32), ("biHeight", ctypes.c_int32),
        ("biPlanes", ctypes.c_uint16), ("biBitCount", ctypes.c_uint16), ("biCompression", ctypes.c_uint32),
        ("biSizeImage", ctypes.c_uint32), ("biXPelsPerMeter", ctypes.c_int32), ("biYPelsPerMeter", ctypes.c_int32),
        ("biClrUsed", ctypes.c_uint32), ("biClrImportant", ctypes.c_uint32),
    ]


class BITMAPINFO(ctypes.Structure):
    _fields_ = [("bmiHeader", BITMAPINFOHEADER), ("bmiColors", ctypes.c_uint32 * 3)]


def declare_win32_types():
    """ctypes defaults every argument to a 32-bit int and every return to int.

    Window and GDI handles are pointer-sized, so a handle above 2**31 raises
    "OverflowError: int too long to convert" — which only shows up once a run
    happens to hand out a large handle. Declaring the types makes the calls
    correct in every build instead of correct by luck.
    """
    from ctypes import wintypes as wt
    handles = dict(
        GetTopWindow=(wt.HWND, [wt.HWND]),
        GetWindow=(wt.HWND, [wt.HWND, wt.UINT]),
        GetWindowDC=(wt.HDC, [wt.HWND]),
        ReleaseDC=(ctypes.c_int, [wt.HWND, wt.HDC]),
        PrintWindow=(wt.BOOL, [wt.HWND, wt.HDC, wt.UINT]),
        CreateCompatibleDC=(wt.HDC, [wt.HDC]),
        CreateCompatibleBitmap=(wt.HBITMAP, [wt.HDC, ctypes.c_int, ctypes.c_int]),
        SelectObject=(wt.HGDIOBJ, [wt.HDC, wt.HGDIOBJ]),
        DeleteObject=(wt.BOOL, [wt.HGDIOBJ]),
        DeleteDC=(wt.BOOL, [wt.HDC]),
        GetDIBits=(ctypes.c_int, [wt.HDC, wt.HBITMAP, wt.UINT, wt.UINT,
                                 ctypes.c_void_p, ctypes.POINTER(BITMAPINFO), wt.UINT]),
        DwmGetWindowAttribute=(ctypes.c_long, [wt.HWND, wt.DWORD, ctypes.c_void_p, wt.DWORD]),
    )
    for name, (restype, argtypes) in handles.items():
        for lib in (_user32, _gdi32, _dwmapi):
            if hasattr(lib, name):
                function = getattr(lib, name)
                function.restype = restype
                function.argtypes = argtypes


declare_win32_types()


class CaptureBlocked(RuntimeError):
    """Transient refusal: the target is not safely capturable right now."""


write_lock = threading.Lock()
watch_stop = threading.Event()
ocr_engine = None
# Last marked read per (window, region), so a caller can ask whether the
# interface reacted instead of diffing two full dumps itself.
snapshots = {}
# Last OCR result per (window, region), keyed by a hash of the captured frame.
ocr_cache = {}


def encode_png(image):
    import base64
    import io

    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return base64.b64encode(buffer.getvalue()).decode("ascii")


def send(message):
    with write_lock:
        print(json.dumps(message, ensure_ascii=False), flush=True)


def window_info(hwnd):
    title = win32gui.GetWindowText(hwnd).strip()
    left, top, right, bottom = win32gui.GetWindowRect(hwnd)
    _, pid = win32process.GetWindowThreadProcessId(hwnd)
    return {
        "hwnd": hwnd,
        "title": title,
        "pid": pid,
        "rect": [left, top, right - left, bottom - top],
    }


def list_windows():
    windows = []

    def collect(hwnd, _):
        if not win32gui.IsWindowVisible(hwnd):
            return True
        try:
            item = window_info(hwnd)
            if item["title"] and item["rect"][2] >= 120 and item["rect"][3] >= 80:
                windows.append(item)
        except Exception:
            pass
        return True

    win32gui.EnumWindows(collect, None)
    return sorted(windows, key=lambda item: item["title"].lower())


def list_displays():
    """显示器清单：每块的虚拟桌面矩形、是不是主屏、DPI 缩放。
    多屏坐标对不上时，先看这里。"""
    from ctypes import wintypes

    monitors = []
    proc_type = ctypes.WINFUNCTYPE(
        ctypes.c_int, wintypes.HMONITOR, wintypes.HDC,
        ctypes.POINTER(wintypes.RECT), wintypes.LPARAM)

    def collect(hmonitor, _hdc, rect_ptr, _data):
        rect = rect_ptr.contents
        dpi = 96
        try:
            dx, dy = wintypes.UINT(), wintypes.UINT()
            # HMONITOR 是指针大小的值；不声明类型直接传 int 会在 64 位上被截断
            if ctypes.windll.shcore.GetDpiForMonitor(
                    ctypes.c_void_p(hmonitor), 0, ctypes.byref(dx), ctypes.byref(dy)) == 0:
                dpi = dx.value or 96
        except Exception:
            pass
        monitors.append({
            "index": len(monitors),
            # 主屏的虚拟桌面原点恒为 (0,0)
            "primary": rect.left == 0 and rect.top == 0,
            "rect": [rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top],
            "dpi": dpi,
            "scale": round(dpi / 96, 2),
        })
        return 1

    _user32.EnumDisplayMonitors(None, None, proc_type(collect), 0)
    return monitors


def desktop_state():
    """全桌面一眼：光标位置、活动窗口、窗口清单、显示器布局，一次调用给全。"""
    foreground = win32gui.GetForegroundWindow()
    return {
        "cursor": list(win32gui.GetCursorPos()),
        "active": window_info(foreground) if foreground else None,
        "windows": list_windows(),
        "displays": list_displays(),
    }


def root_window(hwnd):
    return win32gui.GetAncestor(hwnd, win32con.GA_ROOT) or hwnd


def is_cloaked(hwnd):
    """A DWM-cloaked window belongs to another virtual desktop; it still
    reports a rect, so counting it as an occluder would refuse valid captures."""
    try:
        cloaked = ctypes.c_int(0)
        _dwmapi.DwmGetWindowAttribute(
            ctypes.c_void_p(hwnd), DWMWA_CLOAKED, ctypes.byref(cloaked), ctypes.sizeof(cloaked)
        )
        return bool(cloaked.value)
    except Exception:
        return False


def overlapping_blockers(hwnd, rect):
    """Visible top-level windows that sit above the target in Z-order and
    overlap the capture rect — i.e. something is drawn on top of it."""
    left, top, width, height = rect
    target = root_window(hwnd)
    blockers = []
    current = _user32.GetTopWindow(None)
    while current:
        if current == target:
            break
        try:
            if win32gui.IsWindowVisible(current) and not is_cloaked(current):
                other = win32gui.GetWindowRect(current)
                if (other[0] < left + width and other[2] > left
                        and other[1] < top + height and other[3] > top):
                    title = win32gui.GetWindowText(current).strip()
                    blockers.append(title or "未命名窗口")
        except Exception:
            pass
        current = _user32.GetWindow(current, win32con.GW_HWNDNEXT)
    return blockers


def gather_capture_state(hwnd, rect):
    state = {
        "exists": False, "cloaked": False, "visible": False, "minimized": False,
        "foreground": False, "blockers": [], "rect": rect,
    }
    if not win32gui.IsWindow(hwnd):
        return state
    state["exists"] = True
    state["cloaked"] = is_cloaked(hwnd)
    state["visible"] = bool(win32gui.IsWindowVisible(hwnd))
    state["minimized"] = bool(win32gui.IsIconic(hwnd))
    state["foreground"] = root_window(win32gui.GetForegroundWindow()) == root_window(hwnd)
    state["blockers"] = overlapping_blockers(hwnd, rect)
    return state


def evaluate_capture_state(state, require_front=True):
    """Pure decision: returns a Chinese refusal reason, or None when the target
    is safe to capture. Fails closed on every unknown.

    require_front is False only for the self-render path, where the window
    supplies its own pixels and Z-order cannot change what is read."""
    if not state["exists"]:
        return "目标窗口已关闭"
    if state["cloaked"]:
        return "目标窗口不在当前桌面，已暂停识别。"
    if not state["visible"]:
        return "目标窗口已隐藏，已暂停识别。"
    if state["minimized"]:
        return "目标窗口已最小化，已暂停识别。"
    if not require_front:
        return None
    if not state["foreground"]:
        return "目标窗口不在前台或存在遮挡，已暂停识别。"
    if state["blockers"]:
        return f"目标窗口被「{state['blockers'][0]}」遮挡，已暂停识别。"
    return None


def capture_rect(hwnd, region):
    left, top, right, bottom = win32gui.GetWindowRect(hwnd)
    width, height = right - left, bottom - top
    if region:
        x, y, width, height = map(int, region)
        left += x
        top += y
    if width <= 0 or height <= 0:
        raise RuntimeError("截图区域无效")
    return [left, top, width, height]


def render_window(hwnd):
    """Ask the window to draw itself into a bitmap. Independent of Z-order, so
    a covered or background window still yields its own pixels. Returns None
    when the window refuses to render (some layered/hardware surfaces come back
    uniformly blank)."""
    left, top, right, bottom = win32gui.GetWindowRect(hwnd)
    width, height = right - left, bottom - top
    if width <= 0 or height <= 0:
        return None
    window_dc = _user32.GetWindowDC(hwnd)
    memory_dc = _gdi32.CreateCompatibleDC(window_dc)
    bitmap = _gdi32.CreateCompatibleBitmap(window_dc, width, height)
    try:
        _gdi32.SelectObject(memory_dc, bitmap)
        if not _user32.PrintWindow(hwnd, memory_dc, PW_RENDERFULLCONTENT):
            return None
        header = BITMAPINFO()
        header.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        header.bmiHeader.biWidth = width
        header.bmiHeader.biHeight = -height
        header.bmiHeader.biPlanes = 1
        header.bmiHeader.biBitCount = 32
        buffer = ctypes.create_string_buffer(width * height * 4)
        if not _gdi32.GetDIBits(memory_dc, bitmap, 0, height, buffer, ctypes.byref(header), DIB_RGB_COLORS):
            return None
    finally:
        _gdi32.DeleteObject(bitmap)
        _gdi32.DeleteDC(memory_dc)
        _user32.ReleaseDC(hwnd, window_dc)
    array = np.frombuffer(buffer, dtype=np.uint8).reshape(height, width, 4)[:, :, :3]
    if float(array.std()) < 1.0 and float(array.mean()) < 8:
        return None  # a uniformly blank render is a refusal, not a picture
    return Image.fromarray(array[:, :, ::-1])


def crop(image, region):
    if not region:
        return image
    x, y, width, height = map(int, region)
    return image.crop((x, y, x + width, y + height))


def capture(hwnd, region=None):
    """Read the window's own content when it will render itself; otherwise fall
    back to a screen grab, which is only trustworthy while the window is in
    front and unobstructed."""
    state = gather_capture_state(hwnd, capture_rect(hwnd, region))
    reason = evaluate_capture_state(state, require_front=False)
    if reason:
        raise CaptureBlocked(reason)

    rendered = render_window(hwnd)
    if rendered is not None:
        return crop(rendered, region)

    # No self-render: only a foreground, unobstructed screen grab shows this
    # window's pixels rather than whatever is drawn over it.
    reason = evaluate_capture_state(state)
    if reason:
        raise CaptureBlocked(f"{reason}（该窗口不支持后台读取，需置于前台）")
    rect = capture_rect(hwnd, region)
    with mss() as grabber:
        shot = grabber.grab({"left": rect[0], "top": rect[1], "width": rect[2], "height": rect[3]})
    image = Image.frombytes("RGB", shot.size, shot.rgb)
    after = gather_capture_state(hwnd, capture_rect(hwnd, region))
    reason = evaluate_capture_state(after)
    if reason or after["rect"] != rect:
        raise CaptureBlocked("截图期间窗口状态发生变化，本次结果已丢弃。")
    return image


CLICKABLE_ROLES = {
    "ButtonControl", "EditControl", "HyperlinkControl", "MenuItemControl",
    "ListItemControl", "TabItemControl", "CheckBoxControl", "RadioButtonControl",
    "ComboBoxControl", "SplitButtonControl", "TreeItemControl", "TextControl",
}

# The subset that behaves like a target a pointer can act on. TextControl is
# clickable in the tree sense (it carries the label) but a label is not
# something you click, so ranking prefers the rest.
ACTION_ROLES = CLICKABLE_ROLES - {"TextControl"}

# What gesture an element accepts, so a caller knows "fill this" from "toggle
# that" without guessing from the control type. Everything else actionable
# defaults to a plain click.
ROLE_ACTIONS = {
    "EditControl": "fill", "CheckBoxControl": "toggle", "RadioButtonControl": "select",
    "ComboBoxControl": "select", "SliderControl": "slide", "ScrollBarControl": "scroll",
    "DocumentControl": "scroll",
}
_TOGGLE_NAME = {0: "off", 1: "on", 2: "mixed"}
_EXPAND_NAME = {0: "collapsed", 1: "expanded", 2: "partial", 3: "leaf"}
_SELECT_ROLES = {"RadioButtonControl", "ListItemControl", "TabItemControl", "TreeItemControl"}
_EXPAND_ROLES = {"TreeItemControl", "MenuItemControl", "ComboBoxControl"}
_SCROLL_ROLES = {"DocumentControl", "ListControl", "PaneControl", "TreeControl", "DataGridControl"}


def action_for(role):
    """The gesture this role accepts, or None for a plain label."""
    if role in ROLE_ACTIONS:
        return ROLE_ACTIONS[role]
    if role in ACTION_ROLES:
        return "click"
    return None


def read_pattern(control, name):
    """Read one UIA pattern: the control's own GetXxxPattern when it has one,
    otherwise the generic GetPattern by PatternId. None when unsupported."""
    try:
        getter = getattr(control, "Get" + name, None)
        if getter is not None:
            return getter()
        if uiautomation is not None:
            return control.GetPattern(getattr(uiautomation.PatternId, name))
    except Exception:
        return None
    return None


def control_state(control, role=None):
    """读 UIA 的 enabled / offscreen / value，外加调用方真正需要知道的状态：
    focused、password、快捷键、勾选/选中、展开折叠、滑块值域、滚动位置。
    每一项独立失败回退，不打断整棵树遍历。"""
    state = {}
    try:
        state["enabled"] = bool(control.IsEnabled)
    except Exception:
        state["enabled"] = True
    try:
        state["offscreen"] = bool(control.IsOffscreen)
    except Exception:
        state["offscreen"] = False
    try:
        if control.HasKeyboardFocus:
            state["focused"] = True
    except Exception:
        pass
    try:
        if control.IsPassword:
            state["password"] = True
    except Exception:
        pass
    try:
        shortcut = (control.AcceleratorKey or "").strip()
        if shortcut:
            state["shortcut"] = shortcut
    except Exception:
        pass
    try:
        pattern = control.GetValuePattern()
    except Exception:
        pattern = None
    if pattern is not None:
        try:
            value = (pattern.Value or "").strip()
        except Exception:
            value = ""
        if value:
            state["value"] = value[:200]
    if role == "CheckBoxControl":
        pattern = read_pattern(control, "TogglePattern")
        if pattern is not None:
            try:
                state["toggle"] = _TOGGLE_NAME.get(int(pattern.ToggleState), "mixed")
            except Exception:
                pass
    if role in _SELECT_ROLES:
        pattern = read_pattern(control, "SelectionItemPattern")
        if pattern is not None:
            try:
                if pattern.IsSelected:
                    state["selected"] = True
            except Exception:
                pass
    if role in _EXPAND_ROLES:
        pattern = read_pattern(control, "ExpandCollapsePattern")
        if pattern is not None:
            try:
                state["expanded"] = _EXPAND_NAME.get(int(pattern.ExpandCollapseState), "?")
            except Exception:
                pass
    if role in _SCROLL_ROLES:
        pattern = read_pattern(control, "ScrollPattern")
        if pattern is not None:
            scroll = {}
            try:
                scroll["v"] = bool(pattern.VerticallyScrollable)
                scroll["h"] = bool(pattern.HorizontallyScrollable)
            except Exception:
                scroll = {}
            if scroll.get("v") or scroll.get("h"):
                try:
                    percent = float(pattern.VerticalScrollPercent)
                    if scroll.get("v") and percent >= 0:
                        scroll["v_pct"] = round(percent)
                except Exception:
                    pass
                try:
                    percent = float(pattern.HorizontalScrollPercent)
                    if scroll.get("h") and percent >= 0:
                        scroll["h_pct"] = round(percent)
                except Exception:
                    pass
                state["scroll"] = scroll
    if role == "SliderControl":
        pattern = read_pattern(control, "RangeValuePattern")
        if pattern is not None:
            try:
                state["range"] = [pattern.Minimum, pattern.Maximum]
                state["value"] = f"{pattern.Value:g}"
            except Exception:
                pass
    return state


class ReadTimeout(RuntimeError):
    """The window's UI thread did not answer within the deadline."""


def _walk_nodes(root, budget):
    """收集 UIA 根节点下的控件行。调用方负责把 UIA 调用放在已初始化的线程里。"""
    rows = []
    seen = set()

    def walk(control, depth):
        if len(rows) >= budget or depth > 40:
            return
        for child in control.GetChildren():
            if len(rows) >= budget:
                return
            try:
                rect = child.BoundingRectangle
                role = child.ControlTypeName
                name = (child.Name or "").strip()
            except Exception:
                continue
            key = (role, name, rect.left, rect.top, rect.right, rect.bottom)
            if key not in seen:
                seen.add(key)
                width, height = rect.right - rect.left, rect.bottom - rect.top
                if name or role in CLICKABLE_ROLES:
                    action = action_for(role)
                    row = {
                        "role": role,
                        "name": name,
                        "clickable": role in CLICKABLE_ROLES,
                        "box": [int(rect.left), int(rect.top), int(width), int(height)],
                        "center": [int((rect.left + rect.right) / 2), int((rect.top + rect.bottom) / 2)],
                        "source": "uia",
                        "depth": depth,
                        **control_state(child, role),
                    }
                    if action:
                        row["action"] = action
                    rows.append(row)
            walk(child, depth + 1)

    walk(root, 1)
    rows.sort(key=lambda item: (item["box"][1], item["box"][0]))
    return rows


def _answer_in_thread(job, timeout):
    """UIA 调用放独立线程：界面线程卡死时主流程能按截止时间返回，而不是一起
    挂住。卡住的线程没法从外部取消，只能弃掉（daemon，不挡进程退出）。

    UIAutomationInitializerInThread 给新线程做 COM/UIA 初始化；win32 调用在
    任何线程都安全。ponytail: 每次读取起一个线程，量级是毫秒级，够用。
    """
    box = {}

    def run():
        try:
            with uiautomation.UIAutomationInitializerInThread():
                box["value"] = job()
        except Exception as error:
            box["error"] = error

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    thread.join(timeout)
    if thread.is_alive():
        raise ReadTimeout("窗口界面线程无响应，控件树读取超时")
    if "error" in box:
        return None
    return box.get("value")


def read_controls(hwnd, budget=400, timeout=5.0):
    """The window's control tree: role, accessible name, screen rectangle, plus
    enabled / offscreen / value / focused / action so a caller can tell a
    disabled button from an active one, and a fill target from a click target,
    without guessing from pixels.

    This is the authoritative read when an app exposes one — it names controls
    that carry no visible text and says which of them can be acted on. Some
    apps expose nothing, which is why the OCR pass still runs. A hung window
    raises ReadTimeout instead of blocking the whole read.
    """
    if uiautomation is None:
        return []
    rows = _answer_in_thread(
        lambda: _walk_nodes(uiautomation.ControlFromHandle(hwnd), budget), timeout)
    return rows or []


def read_dom(hwnd, budget=400, timeout=6.0):
    """浏览器 DOM 模式：只读网页内容（最大的 Document 子树），返回控件行和
    网页在窗口内的区域。页面没暴露 Document 时返回 None，调用方退回整窗读取。
    和 read_controls 一样，卡死的界面线程按超时放弃。"""
    if uiautomation is None:
        return None

    def job():
        root = uiautomation.ControlFromHandle(hwnd)
        best, best_area = None, 0
        stack = [(root, 0)]
        while stack:
            node, depth = stack.pop()
            if depth > 25:
                continue
            try:
                if node.ControlTypeName == "DocumentControl":
                    rect = node.BoundingRectangle
                    area = (rect.right - rect.left) * (rect.bottom - rect.top)
                    if area > best_area:
                        best, best_area = node, area
            except Exception:
                pass
            try:
                stack.extend((child, depth + 1) for child in node.GetChildren())
            except Exception:
                pass
        if best is None:
            return None
        left, top, _, _ = win32gui.GetWindowRect(hwnd)
        rect = best.BoundingRectangle
        return {
            "rows": _walk_nodes(best, budget),
            "region": [int(rect.left - left), int(rect.top - top),
                       int(rect.right - rect.left), int(rect.bottom - rect.top)],
        }

    return _answer_in_thread(job, timeout)


def join_words(words):
    """Windows OCR returns one word per CJK character and joins them with
    spaces, so '报价' arrives as '报 价' and a substring search would miss it."""
    text = ""
    for word in words:
        if text and not (text[-1].isascii() and word[:1].isascii()):
            text += word          # CJK run: no separator
        elif text:
            text += " " + word    # latin run: keep word boundaries
        else:
            text = word
    return text.strip()


def win_ocr_engine():
    """The engine built into Windows, created once per process."""
    global _win_engine
    if _win_engine is False:
        return None
    if _win_engine is None:
        try:
            from winsdk.windows.globalization import Language
            from winsdk.windows.media.ocr import OcrEngine

            _win_engine = (
                OcrEngine.try_create_from_language(Language("zh-Hans-CN"))
                or OcrEngine.try_create_from_user_profile_languages()
                or False
            )
        except Exception:
            _win_engine = False
    return _win_engine or None


def ocr_fast(image):
    """Windows OCR: ~0.15 s and no model to load, but it reads Chinese slightly
    worse than RapidOCR (询问 → 词问). That trade is why the caller gets a
    choice; None here means "fall back"."""
    engine = win_ocr_engine()
    if engine is None or winsdk is None:
        return None

    async def run():
        import io

        stream = winsdk.InMemoryRandomAccessStream()
        writer = winsdk.DataWriter(stream)
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        writer.write_bytes(buffer.getvalue())
        await writer.store_async()
        await writer.flush_async()
        stream.seek(0)
        decoder = await winsdk.BitmapDecoder.create_async(stream)
        bitmap = await decoder.get_software_bitmap_async()
        return await engine.recognize_async(bitmap)

    def in_thread():
        import asyncio

        try:
            box["result"] = asyncio.new_event_loop().run_until_complete(run())
        except Exception as error:
            box["error"] = error

    # The reading thread has usually initialised COM as STA (the accessibility
    # tree does), and a WinRT async call there waits for a message pump that
    # never runs. A fresh thread is free of that apartment and returns.
    box = {}
    thread = threading.Thread(target=in_thread, daemon=True)
    thread.start()
    thread.join(20)
    result = box.get("result")
    if result is None:
        return None
    if result is None:
        return None
    rows = []
    for line in result.lines:
        words = list(line.words)
        if not words:
            continue
        left = int(min(w.bounding_rect.x for w in words))
        top = int(min(w.bounding_rect.y for w in words))
        right = int(max(w.bounding_rect.x + w.bounding_rect.width for w in words))
        bottom = int(max(w.bounding_rect.y + w.bounding_rect.height for w in words))
        rows.append(([left, top, right - left, bottom - top], join_words([w.text for w in words]), 0.9))
    return rows or None


def looks_underread(rows, image):
    """快速 OCR 在大图上只蹦出不到两行，多半是读瞎了——值得用慢引擎重读。"""
    return rows is not None and len(rows) < 2 and image.height > 300


def read_text(hwnd, region, wait_seconds, accurate=False, image=None):
    """OCR pass: positioned text for apps that expose no control tree, and for
    text drawn inside a single control the tree cannot break apart.

    Default is the fast system engine; accurate=True pays ~3 s for RapidOCR,
    which reads Chinese more reliably. Pass a pre-captured image to skip the
    screenshot step (used by see()/find() so they screenshot once)."""
    global ocr_engine
    if image is None:
        image = capture_when_ready(hwnd, region, wait_seconds)
    origin_left, origin_top, _, _ = capture_rect(hwnd, region)
    # OCR is the expensive half; a window that has not repainted cannot have
    # new text. Comparing the frame first makes repeat reads nearly free.
    digest = frame_digest(image)
    cache_key = (hwnd, tuple(region) if region else None, accurate)
    cached = ocr_cache.get(cache_key)
    if cached and same_frame(cached[0], digest):
        return image, [dict(line) for line in cached[1]], digest

    rows = None
    if not accurate:
        rows = ocr_fast(image)
        if looks_underread(rows, image):
            rows = None  # 快速引擎没读出内容，落回慢引擎，别让调用方手选 accurate
    if rows is None:
        if ocr_engine is None:
            ocr_engine = RapidOCR()
        result, _ = ocr_engine(np.asarray(image))
        rows = []
        for box, text, score in result or []:
            text = text.strip()
            if score >= 0.45 and text:
                xs = [point[0] for point in box]
                ys = [point[1] for point in box]
                rows.append(([min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys)], text, float(score)))

    lines = []
    for box, text, score in rows:
        bx, by, bw, bh = (int(v) for v in box)
        lines.append({
            "text": text,
            "score": round(float(score), 3),
            "box": [origin_left + bx, origin_top + by, bw, bh],
            "center": [origin_left + bx + bw // 2, origin_top + by + bh // 2],
            "source": "ocr",
            "_top": by,
        })
    lines.sort(key=lambda item: (item["_top"], item["box"][0]))
    for item in lines:
        item.pop("_top")
    ocr_cache[cache_key] = (digest, [dict(line) for line in lines])
    return image, lines, digest


def frame_digest(image):
    """画面的"变化容忍度摘要"。

    严格 sha1 会被光标闪烁和角标动画（实测 <0.01% 像素）永久击穿，缓存全失效。
    按 32px 分块算平均灰度：抖动挪不动块的均值，真实内容变化挪一大片。
    返回 (块均值矩阵, 精细校验值)；same_frame 负责带容差比较。
    """
    gray = np.asarray(image.convert("L"), dtype=np.float32)
    height, width = gray.shape
    block = 32
    rows, cols = height // block, width // block
    if rows < 4 or cols < 4:
        return None, hashlib.sha1(image.tobytes()).hexdigest()
    cells = gray[:rows * block, :cols * block].reshape(rows, block, cols, block).mean(axis=(1, 3))
    return cells, hashlib.sha1(image.tobytes()).hexdigest()


def same_frame(digest_a, digest_b, tolerance=4):
    """块均值逐块比对，平均差 ≤tolerance 灰度级视为同一画面。

    光标闪烁/角标动画只动 <0.01% 像素，对块均值的影响远低于 4；真实内容
    变化（聊天新消息、面板切换）整片块挪动，平均差远超 4。
    """
    if digest_a is None or digest_b is None or digest_a[0] is None or digest_b[0] is None:
        return False
    cells_a, cells_b = digest_a[0], digest_b[0]
    if cells_a.shape != cells_b.shape:
        return False
    return float(np.abs(cells_a - cells_b).mean()) <= tolerance


def item_key(item):
    """Identity of a read item across reads: what it is, where, what it says."""
    label = item.get("name") if item.get("source") == "uia" else item.get("text")
    return (item["source"], item.get("role", ""), label or "", tuple(item["box"]))


def annotate(image, items, redact_boxes=()):
    """Draw numbered boxes so a vision model can pick a target by number
    instead of estimating pixels. Only the drawing is local; no model runs.
    redact_boxes are painted solid black first — a password field's pixels
    never leave the machine."""
    from PIL import ImageDraw

    marked = image.copy()
    draw = ImageDraw.Draw(marked)
    for left, top, width, height in redact_boxes:
        draw.rectangle([left, top, left + width, top + height], fill=(0, 0, 0))
    for item in items:
        left, top, width, height = item["box"]
        draw.rectangle([left, top, left + width, top + height], outline=(220, 38, 38), width=2)
        draw.text((left + 3, max(0, top + 2)), str(item.get("id", "?")), fill=(220, 38, 38))
    return marked


def downscale(image, max_width):
    """等比缩小到 max_width 以内；坐标是原图的，缩放只影响看图，不影响点击。"""
    try:
        limit = int(max_width or 0)
    except (TypeError, ValueError):
        return image
    if limit <= 0 or image.width <= limit:
        return image
    ratio = limit / image.width
    return image.resize((limit, max(1, round(image.height * ratio))), Image.LANCZOS)


def redact_lines(elements, lines):
    """密码框里的文字用圆点替换：OCR 偶尔会从密码框边缘读出字符，
    返回前按密码框的包围盒遮掉。"""
    boxes = [item["box"] for item in elements if item.get("password")]
    if not boxes:
        return
    for line in lines:
        center = line.get("center") or [0, 0]
        x, y = int(center[0]), int(center[1])
        for left, top, width, height in boxes:
            if left <= x <= left + width and top <= y <= top + height:
                line["redacted"] = True
                line["text"] = "•" * min(12, max(4, len(line["text"])))
                break


# 控件树缓存：画面没变时复用上一次的树。摘要只覆盖截图区域，所以只在读
# 整窗（region=None）时缓存——区域外的变化不会让区域摘要失效，缓存会过期。
tree_cache = {}
# DOM 模式同理，另带网页区域。
dom_cache = {}


def read_tree_cached(hwnd, region, digest, loader):
    if digest is None or region is not None:
        return loader()
    cached = tree_cache.get(hwnd)
    if cached and same_frame(cached[0], digest):
        return [dict(item) for item in cached[1]]
    rows = loader()
    tree_cache[hwnd] = (digest, [dict(item) for item in rows])
    return rows


def read_dom_cached(hwnd, digest, loader):
    if digest is None:
        return loader()
    cached = dom_cache.get(hwnd)
    if cached and same_frame(cached[0], digest):
        page = cached[1]
        return {
            "rows": [dict(item) for item in page["rows"]],
            "region": list(page["region"]) if page.get("region") else None,
        }
    page = loader()
    if page is not None:
        dom_cache[hwnd] = (digest, {
            "rows": [dict(item) for item in page["rows"]],
            "region": page.get("region"),
        })
    return page


def _pattern_text(control, budget):
    """控件全文（TextPattern）：屏外内容也能一次拿全，不用滚动 + OCR。"""
    try:
        pattern = control.GetTextPattern()
    except Exception:
        pattern = None
    if pattern is None:
        return None
    try:
        return (pattern.DocumentRange.GetText(budget + 1) or "")
    except Exception:
        return None


def _read_document_job(hwnd, budget):
    """最大的文档控件全文。Document 优先，Edit 兜底。"""
    root = uiautomation.ControlFromHandle(hwnd)
    documents, edits = [], []
    stack = [(root, 0)]
    while stack:
        node, depth = stack.pop()
        if depth > 25:
            continue
        try:
            role = node.ControlTypeName
            if role in ("DocumentControl", "EditControl"):
                rect = node.BoundingRectangle
                area = (rect.right - rect.left) * (rect.bottom - rect.top)
                (documents if role == "DocumentControl" else edits).append((area, node))
        except Exception:
            pass
        try:
            stack.extend((child, depth + 1) for child in node.GetChildren())
        except Exception:
            pass
    for pool in (documents, edits):
        for _, control in sorted(pool, key=lambda pair: -pair[0]):
            text = _pattern_text(control, budget)
            if text:
                return {
                    "role": control.ControlTypeName,
                    "name": (control.Name or "").strip()[:100],
                    "text": text[:budget],
                    "chars": len(text),
                    "truncated": len(text) > budget,
                }
    return None


def read_document(hwnd, budget=20000, timeout=6.0):
    if uiautomation is None:
        return None
    return _answer_in_thread(lambda: _read_document_job(hwnd, budget), timeout)


document_cache = {}


def read_document_cached(hwnd, region, digest, loader):
    if digest is None or region is not None:
        return loader()
    cached = document_cache.get(hwnd)
    if cached and same_frame(cached[0], digest):
        return dict(cached[1])
    document = loader()
    if document is not None:
        document_cache[hwnd] = (digest, dict(document))
    return document


def see(hwnd, region=None, wait_seconds=0, mark=False, accurate=False, dom=False,
        max_width=None, text=False):
    """Read the window as positioned text, in screen coordinates.

    Two independent reads, returned side by side rather than merged: the
    control tree names things and says what is actionable, OCR catches text
    the tree cannot expose. Neither is a superset of the other, and a fuzzy
    merge would only invent disagreements.

    Every element and line carries an `id`; mark=True draws those same ids on
    the picture, so "click #12" means one thing in both views. max_width caps
    the returned picture's width (coordinates stay original).

    dom=True keeps only the page content of a browser (its Document subtree,
    browser chrome excluded); it falls back to the whole window when no page
    is exposed. text=True adds the document/edit control's full text through
    TextPattern — offscreen and virtualized content included, no scrolling.
    A hung window is reported through tree_timeout instead of stalling the
    read; OCR still returns. When the frame has not changed since the last
    read, the control tree is reused instead of re-walked.
    """
    image, lines, digest = read_text(hwnd, region, wait_seconds, accurate)
    elements = []
    tree_timeout = False
    dom_fallback = False
    if dom:
        try:
            page = read_dom_cached(hwnd, digest, lambda: read_dom(hwnd))
        except ReadTimeout:
            page, tree_timeout = None, True
        if page:
            elements = page["rows"]
            if not region:
                region = page["region"]
        else:
            dom_fallback = True
    if not dom or dom_fallback:
        try:
            elements = read_tree_cached(hwnd, region, digest, lambda: read_controls(hwnd))
        except ReadTimeout:
            tree_timeout = True
            elements = []
    redact_lines(elements, lines)
    readable = [item["name"] for item in elements if item["name"]]
    items = elements + lines
    for index, item in enumerate(items):
        item["id"] = index
    result = {
        "window": window_info(hwnd),
        "region": region,
        "width": image.width,
        "height": image.height,
        "elements": elements,
        "lines": lines,
        "text": "\n".join(readable + [item["text"] for item in lines]),
    }
    scrollables = [item for item in elements if item.get("scroll")]
    if scrollables:
        result["scrollables"] = scrollables[:5]
    if text:
        try:
            document = read_document_cached(hwnd, region, digest, lambda: read_document(hwnd))
        except ReadTimeout:
            document = None
            result["document_timeout"] = True
        if document:
            result["document"] = document
    if dom:
        result["dom"] = True
        if dom_fallback:
            result["dom_fallback"] = True
    if tree_timeout:
        result["tree_timeout"] = True
    if mark:
        key = (hwnd, tuple(region) if region else None)
        previous = snapshots.get(key)
        current = {item_key(item) for item in items}
        result["items"] = items
        result["changed"] = previous is None or current != previous
        redact_boxes = [item["box"] for item in elements if item.get("password")]
        result["image_png_base64"] = encode_png(
            downscale(annotate(image, items, redact_boxes), max_width))
        snapshots[key] = current
    return result


def action_rank(item, query):
    """Order candidates so the first one is the one a caller would act on.

    The control tree lists controls in traversal order, so the first name match
    is often a container ("关闭 设置" for the query 设置), a label rather than a
    button, or a control that is scrolled out of view. Rank by what makes a
    target actionable instead: on screen, enabled, an exact name, a real
    control rather than a text label, then the shortest name.

    Name length breaks the remaining ties on purpose. A long name is a
    container or a log line ("编辑 1 个文件、思考 3 次 21s"), not the button the
    caller asked for, so a short exact name wins over a long partial one.
    """
    name = (item.get("name") or item.get("text") or "").casefold()
    needle = query.casefold()
    if name == needle:
        exact = 0
    elif name.startswith(needle):
        exact = 1
    elif needle in name:
        exact = 2
    else:
        exact = 3
    return (
        bool(item.get("offscreen")),
        not bool(item.get("enabled", True)),
        exact,
        item.get("role") not in ACTION_ROLES,
        len(name),
    )


def find(hwnd, query, region=None, wait_seconds=0, accurate=False, dom=False):
    """Locate something on screen and return where to act on it.

    Control names are searched first, and when one matches the OCR pass is
    skipped entirely: the control tree already gave an exact rectangle, and
    OCR is the expensive half. Text that no control carries still needs it.

    Matches are ranked by actionability, so `best` is the one to click rather
    than merely the first one found. dom=True searches only the page content
    of a browser, matching eye_see's dom mode.
    """
    query = (query or "").strip()
    if not query:
        raise RuntimeError("请提供要查找的文字")
    needle = query.casefold()
    controls = []
    tree_timeout = False
    dom_fallback = False
    # 先截一次图拿 digest：控件树、OCR 都按它走缓存，画面没变就都不重跑
    image, _, digest = read_text(hwnd, region, 0, accurate)
    if dom:
        try:
            page = read_dom_cached(hwnd, digest, lambda: read_dom(hwnd))
        except ReadTimeout:
            page, tree_timeout = None, True
        if page:
            controls = page["rows"]
            if not region:
                region = page["region"]
        else:
            dom_fallback = True
    if not dom or dom_fallback:
        try:
            controls = read_tree_cached(hwnd, region, digest, lambda: read_controls(hwnd))
        except ReadTimeout:
            tree_timeout = True
            controls = []
    matched = [item for item in controls if needle in item["name"].casefold()]
    if matched:
        matched.sort(key=lambda item: action_rank(item, query))
        for index, item in enumerate(matched):
            item["id"] = index
        result = {
            "query": query,
            "window": window_info(hwnd),
            "elements": matched,
            "lines": [],
            "best": matched[0],
            "skipped_ocr": True,
        }
        if dom:
            result["dom"] = True
            if dom_fallback:
                result["dom_fallback"] = True
        if tree_timeout:
            result["tree_timeout"] = True
        return result
    _, lines, _ = read_text(hwnd, region, wait_seconds, accurate, image)
    text_hits = [line for line in lines if needle in squash(line["text"])]
    # An OCR hit is pixels, not a control. The same words can be a plain label
    # and a button, so let the control tree say which one can be acted on.
    for hit in text_hits:
        cover = control_covering(controls, hit.get("center"))
        if cover:
            hit["role"] = cover.get("role")
            hit["enabled"] = cover.get("enabled", True)
            hit["clickable"] = cover.get("clickable", False)
            hit["covered_by"] = cover.get("name")
    text_hits.sort(key=lambda item: action_rank(item, query))
    for index, item in enumerate(text_hits):
        item["id"] = index
    result = {
        "query": query,
        "window": window_info(hwnd),
        "elements": [],
        "lines": text_hits,
        "best": text_hits[0] if text_hits else None,
        "skipped_ocr": False,
    }
    if dom:
        result["dom"] = True
        if dom_fallback:
            result["dom_fallback"] = True
    if tree_timeout:
        result["tree_timeout"] = True
    return result


def render_tree(result):
    """Render a see()/find() result as compact indented text instead of JSON.

    One line per item — id, coordinates, role, label, then only the state
    flags that are set. Same content as the JSON, a fraction of the tokens,
    and the ids match the numbers drawn on the marked image."""
    window = result.get("window") or {}
    head = f'window "{window.get("title", "")}" hwnd={window.get("hwnd")}'
    if window.get("rect"):
        head += f' rect={tuple(window["rect"])}'
    if result.get("region"):
        head += f' region={tuple(result["region"])}'
    rows = [head]
    items = result.get("items")
    if items is None:
        items = list(result.get("elements") or []) + list(result.get("lines") or [])
    for item in items:
        center = item.get("center") or [0, 0]
        # 一行一个元素：换行转义、超长截断，别让一段长文本撑破整棵树
        label = (item.get("name") or item.get("text") or "")
        label = label.replace("\r", "").replace("\n", "\\n")
        if len(label) > 120:
            label = label[:117] + "..."
        role = item.get("role") or ("ocr" if item.get("source") == "ocr" else "?")
        row = f'  #{item.get("id", "?")} ({center[0]},{center[1]}) {role} "{label}"'
        meta = []
        if item.get("action"):
            meta.append(f'action: {item["action"]}')
        if item.get("focused"):
            meta.append("focused")
        if item.get("password"):
            meta.append("password")
        if item.get("redacted"):
            meta.append("redacted")
        if item.get("value"):
            meta.append(f'value: "{item["value"]}"')
        if item.get("range"):
            meta.append(f'range: {item["range"][0]}-{item["range"][1]}')
        if item.get("toggle"):
            meta.append(f'toggle: {item["toggle"]}')
        if item.get("selected"):
            meta.append("selected")
        if item.get("expanded"):
            meta.append(f'expand: {item["expanded"]}')
        if item.get("shortcut"):
            meta.append(f'shortcut: {item["shortcut"]}')
        scroll = item.get("scroll")
        if scroll:
            bits = []
            if scroll.get("v"):
                bits.append(f'v {scroll.get("v_pct", "?")}%')
            if scroll.get("h"):
                bits.append(f'h {scroll.get("h_pct", "?")}%')
            meta.append("scroll: " + " ".join(bits))
        if item.get("enabled") is False:
            meta.append("disabled")
        if item.get("offscreen"):
            meta.append("offscreen")
        if meta:
            row += "  [" + " | ".join(meta) + "]"
        rows.append(row)
    if result.get("best") is not None:
        best = result["best"]
        rows.append(f'best: #{best.get("id", "?")} at {tuple(best.get("center") or [])}')
    document = result.get("document")
    if document:
        suffix = " (truncated)" if document.get("truncated") else ""
        rows.append(f'--- document: {document.get("role")} "{document.get("name", "")}" '
                    f'chars={document.get("chars")}{suffix} ---')
        rows.append((document.get("text") or "").rstrip())
    if result.get("document_timeout"):
        rows.append("note: 文档全文读取超时")
    if result.get("skipped_ocr"):
        rows.append("note: 控件树直接命中，未跑 OCR")
    if result.get("dom_fallback"):
        rows.append("note: 未找到网页内容，已退回整窗读取")
    if result.get("tree_timeout"):
        rows.append("note: 控件树读取超时，仅返回 OCR 文字")
    return "\n".join(rows)


def control_covering(controls, point):
    """The smallest clickable control that contains this point."""
    if not point:
        return None
    x, y = int(point[0]), int(point[1])
    best = None
    best_area = None
    for control in controls:
        if not control.get("clickable"):
            continue
        left, top, width, height = control["box"]
        if not (left <= x <= left + width and top <= y <= top + height):
            continue
        area = width * height
        if best_area is None or area < best_area:
            best, best_area = control, area
    return best


def is_action_target(item):
    """True when this item is something a pointer can act on."""
    role = item.get("role")
    return bool(role) and role in ACTION_ROLES


def squash(text):
    """Compare text ignoring spaces: the fast engine separates every CJK
    character, so '报价' arrives as '报 价' and would never match otherwise."""
    return text.replace(" ", "").casefold()


def wait_for(hwnd, region=None, until_text=None, timeout_seconds=10, poll_seconds=0.5,
            until_element=None, element_state="visible", until_window=None):
    """轮询界面，直到任一条件出现或到达硬上限。三种条件可单用也可组合：

    - until_text：窗口文字里出现该子串（不区分大小写）
    - until_element：控件树里出现名字含该子串的元素；element_state 可要求
      visible（默认，在屏上）/ enabled（可操作）/ focused（拿到焦点）
    - until_window：桌面出现标题含该子串的窗口

    返回 matched / condition / waited_ms；text 条件会附带读到的文字。
    不会让调用方无限等待。
    """
    text_needle = squash(until_text or "")
    element_needle = squash(until_element or "")
    window_needle = squash(until_window or "")
    if not (text_needle or element_needle or window_needle):
        raise RuntimeError("请至少提供一个等待条件（until_text / until_element / until_window）")
    deadline = time.monotonic() + max(0.0, float(timeout_seconds))
    start = time.monotonic()
    text = ""
    while True:
        waited = int((time.monotonic() - start) * 1000)
        if window_needle:
            try:
                titles = [window["title"] for window in list_windows()]
            except Exception:
                titles = []
            if any(window_needle in squash(title) for title in titles):
                return {"matched": True, "condition": "window", "waited_ms": waited}
        if element_needle:
            try:
                controls = read_controls(hwnd, timeout=3.0)
            except ReadTimeout:
                controls = []
            found = None
            for item in controls:
                if element_needle not in squash(item.get("name", "")):
                    continue
                if element_state == "enabled" and not item.get("enabled", True):
                    continue
                if element_state == "focused" and not item.get("focused", False):
                    continue
                if element_state == "visible" and item.get("offscreen", False):
                    continue
                found = item
                break
            if found is not None:
                return {"matched": True, "condition": "element", "waited_ms": waited,
                        "element": found}
        if text_needle:
            result = see(hwnd, region, 0, False)
            text = result.get("text", "")
            if text_needle in squash(text):
                return {"matched": True, "condition": "text", "waited_ms": waited, "text": text}
        if time.monotonic() >= deadline:
            return {"matched": False, "condition": None, "waited_ms": waited, "text": text}
        if watch_stop.wait(float(poll_seconds)):
            raise CaptureBlocked("已取消等待。")


def wait_for_text(hwnd, region, until_text, timeout_seconds, poll_seconds):
    """旧接口兼容：只等文字。"""
    return wait_for(hwnd, region, until_text, timeout_seconds, poll_seconds)


def select_region(hwnd):
    import tkinter as tk

    if not win32gui.IsWindow(hwnd):
        raise RuntimeError("目标窗口已关闭")
    left, top, right, bottom = win32gui.GetWindowRect(hwnd)
    selected = queue.Queue(maxsize=1)
    root = tk.Tk()
    root.overrideredirect(True)
    root.attributes("-topmost", True)
    root.attributes("-alpha", 0.32)
    root.geometry(f"{right-left}x{bottom-top}+{left}+{top}")
    canvas = tk.Canvas(root, bg="#111827", cursor="cross")
    canvas.pack(fill="both", expand=True)
    canvas.create_text(12, 12, anchor="nw", fill="white", text="拖动框选消息区；Esc 取消")
    start = [0, 0]

    def begin(event):
        start[:] = [event.x, event.y]

    def drag(event):
        canvas.delete("selection")
        canvas.create_rectangle(*start, event.x, event.y, outline="#ef4444", width=3, tags="selection")

    def finish(event):
        x, y = min(start[0], event.x), min(start[1], event.y)
        width, height = abs(event.x - start[0]), abs(event.y - start[1])
        if width >= 20 and height >= 20:
            selected.put([x, y, width, height])
        root.destroy()

    canvas.bind("<Button-1>", begin)
    canvas.bind("<B1-Motion>", drag)
    canvas.bind("<ButtonRelease-1>", finish)
    root.bind("<Escape>", lambda _event: root.destroy())
    root.mainloop()
    if selected.empty():
        raise RuntimeError("已取消框选")
    return selected.get()


def capture_when_ready(hwnd, region, wait_seconds):
    """A manual capture is started by a click, and that click necessarily put
    the app itself in front. Waiting for the target to come back keeps the
    guard intact instead of weakening it for the interactive case."""
    deadline = time.monotonic() + max(0.0, float(wait_seconds))
    while True:
        try:
            return capture(hwnd, region)
        except CaptureBlocked:
            if time.monotonic() >= deadline:
                raise
            if watch_stop.wait(0.4):
                raise CaptureBlocked("已取消识别。")


def handle(command):
    action = command.get("action")
    args = command.get("args") or {}
    wait = min(30.0, max(0.0, float(args.get("wait_seconds") or 0)))
    if action == "ping":
        return {"ready": True}
    if action == "windows":
        return list_windows()
    if action == "desktop":
        return desktop_state()
    if action == "see":
        return see(
            int(args["hwnd"]), args.get("region"), wait,
            bool(args.get("mark")), bool(args.get("accurate")), bool(args.get("dom")),
            args.get("max_width"), bool(args.get("text")),
        )
    if action == "find":
        return find(
            int(args["hwnd"]), args.get("query"), args.get("region"), wait,
            bool(args.get("accurate")), bool(args.get("dom")),
        )
    if action == "select_region":
        return {"region": select_region(int(args["hwnd"]))}
    if action == "wait":
        timeout = min(60.0, max(0.0, float(args.get("timeout_seconds") or 10)))
        poll = min(5.0, max(0.1, float(args.get("poll_seconds") or 0.5)))
        return wait_for(
            int(args["hwnd"]), args.get("region"),
            args.get("until_text") or None, timeout, poll,
            args.get("until_element") or None,
            args.get("element_state") or "visible",
            args.get("until_window") or None,
        )
    if action == "shutdown":
        watch_stop.set()
        return {"state": "shutdown"}
    raise RuntimeError(f"未知操作：{action}")


def selftest():
    """Non-interactive check of the capture guard: pure state machine only, no
    window is touched."""
    ok = {"exists": True, "cloaked": False, "visible": True, "minimized": False,
          "foreground": True, "blockers": [], "rect": [0, 0, 10, 10]}
    assert evaluate_capture_state(ok) is None
    cases = [
        ({"exists": False}, "已关闭"),
        ({"cloaked": True}, "不在当前桌面"),
        ({"visible": False}, "已隐藏"),
        ({"minimized": True}, "已最小化"),
        ({"foreground": False}, "不在前台"),
        ({"blockers": ["微信"]}, "遮挡"),
    ]
    for patch, expected in cases:
        state = {**ok, **patch}
        reason = evaluate_capture_state(state)
        assert reason and expected in reason, (patch, reason)
    # Self-render ignores Z-order but still refuses a window that is gone.
    covered = {**ok, "foreground": False, "blockers": ["微信"]}
    assert evaluate_capture_state(covered, require_front=False) is None
    for patch, expected in [({"exists": False}, "已关闭"), ({"minimized": True}, "已最小化")]:
        reason = evaluate_capture_state({**covered, **patch}, require_front=False)
        assert reason and expected in reason, (patch, reason)
    print("PASS: foreground window is capturable")
    print("PASS: closed / cloaked / hidden / minimized / background / occluded are all refused")
    print("PASS: a covered window is still readable when it renders itself")

    # Element state fields: shape only, no live UIA needed.
    sample = control_state(type("C", (), {"IsEnabled": True, "IsOffscreen": False,
                                          "GetValuePattern": lambda self: None})())
    assert set(sample) == {"enabled", "offscreen"}, sample
    assert sample["enabled"] is True and sample["offscreen"] is False
    sample = control_state(type("C", (), {"IsEnabled": False, "IsOffscreen": True,
                                          "GetValuePattern": lambda self: None})())
    assert sample["enabled"] is False and sample["offscreen"] is True
    print("PASS: control_state emits enabled/offscreen, omits value when absent")

    # Ranking: the target a caller would act on must come first.
    candidates = [
        {"role": "ButtonControl", "name": "关闭 设置", "clickable": True,
         "enabled": True, "offscreen": False, "box": [534, 125, 20, 20]},
        {"role": "ButtonControl", "name": "设置", "clickable": True,
         "enabled": True, "offscreen": False, "box": [112, 950, 268, 30]},
        {"role": "TextControl", "name": "设置", "clickable": True,
         "enabled": True, "offscreen": False, "box": [478, 127, 24, 15]},
        {"role": "ButtonControl", "name": "设置历史", "clickable": True,
         "enabled": True, "offscreen": True, "box": [0, -100, 268, 30]},
        {"role": "ButtonControl", "name": "设置", "clickable": True,
         "enabled": False, "offscreen": False, "box": [112, 900, 268, 30]},
    ]
    ordered = sorted(candidates, key=lambda item: action_rank(item, "设置"))
    assert ordered[0]["name"] == "设置" and ordered[0]["enabled"], ordered
    assert ordered[0]["role"] == "ButtonControl", ordered  # a label is not a target
    assert ordered[0]["box"][1] > 0, ordered  # not scrolled off the top
    only_offscreen = [c for c in candidates if "设置历史" in c["name"]]
    assert sorted(only_offscreen, key=lambda item: action_rank(item, "设置历史"))[0]["name"] == "设置历史"
    print("PASS: action_rank puts the visible, enabled, exactly-named button first")

    # An OCR hit inherits the control it sits on, so the same words on a
    # label and on a button do not look alike.
    tree = [
        {"role": "ButtonControl", "name": "", "clickable": True, "enabled": True,
         "offscreen": False, "box": [100, 200, 80, 25]},
        {"role": "TextControl", "name": "点我测试", "clickable": True, "enabled": True,
         "offscreen": False, "box": [100, 100, 80, 20]},
    ]
    on_button = control_covering(tree, [140, 210])
    assert on_button and on_button["role"] == "ButtonControl", on_button
    on_label = control_covering(tree, [140, 110])
    assert on_label is None or on_label["role"] != "ButtonControl", on_label
    assert is_action_target({"role": "ButtonControl"}) is True
    assert is_action_target({"role": "TextControl"}) is False
    assert is_action_target({}) is False
    print("PASS: an OCR hit inherits the control under it")
    # 只读：不提供任何点击/输入动作
    assert "click_at" not in globals() and "scroll_at" not in globals()
    print("PASS: read-only — no click or scroll action exists")

    # 快速 OCR 读瞎自动升级：大图上近空结果触发慢引擎重读
    assert looks_underread(None, Image.new("RGB", (800, 600))) is False  # None 走原本回退
    assert looks_underread([], Image.new("RGB", (800, 600))) is True     # 空行大图 → 重读
    assert looks_underread([("b", "t", 0.9)], Image.new("RGB", (800, 600))) is True
    assert looks_underread([], Image.new("RGB", (200, 100))) is False    # 小图一条没有也正常
    assert looks_underread([("b", "t", 0.9)] * 3, Image.new("RGB", (800, 600))) is False
    print("PASS: looks_underread escalates empty near-empty reads on large images only")

    # 动作语义：填充/切换/选择/滑动/滚动，文本标签没有动作
    assert action_for("EditControl") == "fill"
    assert action_for("CheckBoxControl") == "toggle"
    assert action_for("ComboBoxControl") == "select"
    assert action_for("SliderControl") == "slide"
    assert action_for("ButtonControl") == "click"
    assert action_for("TextControl") is None
    print("PASS: action_for maps roles to the gesture a caller can use")

    # 富状态：勾选、值域、焦点、快捷键
    class _Pat:
        def __init__(self, **kw):
            self.__dict__.update(kw)

    class _Check:
        IsEnabled = True
        IsOffscreen = False
        HasKeyboardFocus = False
        IsPassword = False
        AcceleratorKey = "Ctrl+S"
        def GetValuePattern(self):
            return None
        def GetTogglePattern(self):
            return _Pat(ToggleState=1)

    state = control_state(_Check(), "CheckBoxControl")
    assert state["toggle"] == "on" and state["shortcut"] == "Ctrl+S", state

    class _Slider:
        IsEnabled = True
        IsOffscreen = False
        def GetValuePattern(self):
            return None
        def GetRangeValuePattern(self):
            return _Pat(Minimum=0, Maximum=100, Value=42.5)

    state = control_state(_Slider(), "SliderControl")
    assert state["range"] == [0, 100] and state["value"] == "42.5", state
    print("PASS: control_state adds toggle, range, focus, shortcut")

    # 紧凑树输出：坐标、角色、动作、状态、best 都在，且省 token
    sample = {
        "window": {"title": "记事本", "hwnd": 123, "rect": [0, 0, 800, 600]},
        "elements": [
            {"id": 0, "name": "保存", "role": "ButtonControl", "center": [100, 200],
             "action": "click", "enabled": True, "offscreen": False},
            {"id": 1, "name": "正文", "role": "EditControl", "center": [400, 300],
             "action": "fill", "value": "你好", "focused": True,
             "enabled": True, "offscreen": False},
        ],
        "lines": [{"id": 2, "text": "已保存", "center": [10, 20], "source": "ocr"}],
        "best": {"id": 0, "center": [100, 200]},
    }
    out = render_tree(sample)
    assert "#0 (100,200) ButtonControl" in out, out
    assert "action: fill" in out and 'value: "你好"' in out and "focused" in out, out
    assert 'ocr "已保存"' in out, out
    assert "best: #0" in out, out
    print("PASS: render_tree emits compact text with ids and state")

    # 等待条件：元素出现即可返回，不用等满超时
    original_controls = globals()["read_controls"]
    globals()["read_controls"] = lambda hwnd, **kw: [
        {"name": "保存成功", "enabled": True, "offscreen": False}]
    try:
        result = wait_for(0, None, None, 2, 0.05, "保存成功")
        assert result["matched"] and result["condition"] == "element", result
        result = wait_for(0, None, None, 0.3, 0.05, "不存在的按钮")
        assert not result["matched"], result
        result = wait_for(0, None, None, 2, 0.05, "保存成功", "enabled")
        assert result["matched"], result
    finally:
        globals()["read_controls"] = original_controls
    print("PASS: wait_for returns when an element appears and times out cleanly")

    # 图片缩放：只缩图，不动坐标
    big = Image.new("RGB", (2000, 1000))
    assert downscale(big, 1000).size == (1000, 500)
    assert downscale(big, None) is big
    assert downscale(Image.new("RGB", (800, 600)), 1600).size == (800, 600)
    assert downscale(Image.new("RGB", (800, 600)), 0).size == (800, 600)
    print("PASS: downscale caps width and keeps aspect ratio")

    # 密码框遮蔽：框内文字换成圆点，框外的原样
    elements = [{"password": True, "box": [100, 100, 200, 30]}]
    lines = [{"text": "hunter2", "center": [150, 110]},
             {"text": "正常文字", "center": [500, 500]}]
    redact_lines(elements, lines)
    assert lines[0]["text"] == "•" * 7 and lines[0].get("redacted"), lines
    assert lines[1]["text"] == "正常文字" and not lines[1].get("redacted"), lines
    marked = annotate(Image.new("RGB", (50, 50), (255, 255, 255)),
                      [{"box": [5, 5, 10, 10], "id": 0}], [(30, 30, 10, 10)])
    assert marked.getpixel((35, 35)) == (0, 0, 0), marked.getpixel((35, 35))
    print("PASS: redact_lines dots password text and annotate paints the box black")

    # 控件树缓存：同一画面复用、画面变化重读、区域读取不走缓存、返回副本
    tree_cache.clear()
    calls = []

    def loader():
        calls.append(1)
        return [{"name": "保存", "box": [0, 0, 10, 10]}]

    d1 = frame_digest(Image.new("RGB", (320, 320), (200, 200, 200)))
    d2 = frame_digest(Image.new("RGB", (320, 320), (40, 40, 40)))
    first = read_tree_cached(1, None, d1, loader)
    second = read_tree_cached(1, None, d1, loader)
    assert len(calls) == 1, calls
    first[0]["name"] = "改坏的"
    assert second[0]["name"] == "保存", second  # 缓存给的是副本
    assert read_tree_cached(1, None, d2, loader)[0]["name"] == "保存"
    assert len(calls) == 2, calls
    read_tree_cached(1, [0, 0, 10, 10], d2, loader)
    assert len(calls) == 3, calls  # 带区域不缓存
    # 抖动容忍：同画面差几个像素仍算未变
    jitter = Image.new("RGB", (320, 320), (200, 200, 200))
    for x in range(50, 58):
        jitter.putpixel((x, 64), (30, 30, 30))
    d_jitter = frame_digest(jitter)
    assert same_frame(d1, d_jitter), "小抖动不应击穿缓存"
    assert not same_frame(d1, d2), "内容变化必须击穿缓存"
    dom_cache.clear()
    page = read_dom_cached(9, d1, lambda: {"rows": [{"name": "页面"}], "region": [1, 2, 3, 4]})
    again = read_dom_cached(9, d1, lambda: (_ for _ in ()).throw(AssertionError("不应重读")))
    assert again["rows"][0]["name"] == "页面" and again["region"] == [1, 2, 3, 4], again
    print("PASS: tree/dom caches reuse unchanged frames and hand out copies")

    # 文档全文：有 TextPattern 取出文本，无模式时安全返回 None
    class _Range:
        def __init__(self, text):
            self.text = text
        def GetText(self, limit):
            return self.text[:limit]

    class _FakeDocument:
        def GetTextPattern(self):
            return type("P", (), {"DocumentRange": _Range("第一段\n第二段")})()

    assert _pattern_text(_FakeDocument(), 100) == "第一段\n第二段"
    assert _pattern_text(_FakeDocument(), 4) == "第一段\n第"  # 多读 1 字，由调用方判 truncated
    assert _pattern_text(object(), 10) is None
    document_cache.clear()
    doc_digest = frame_digest(Image.new("RGB", (320, 320), (120, 120, 120)))
    first = read_document_cached(5, None, doc_digest, lambda: {"text": "正文", "chars": 2})
    first["text"] = "改坏的"
    second = read_document_cached(5, None, doc_digest, lambda: (_ for _ in ()).throw(AssertionError("不应重读")))
    assert second["text"] == "正文", second
    print("PASS: TextPattern extraction reads full text and caches by frame digest")

    # 桌面快照：真调 Win32（只读），显示器至少一块、字段齐全
    displays = list_displays()
    assert displays and all(len(item["rect"]) == 4 and item["scale"] >= 1 for item in displays), displays
    assert sum(1 for item in displays if item["primary"]) == 1, displays
    state = desktop_state()
    assert set(state) == {"cursor", "active", "windows", "displays"}, state.keys()
    assert len(state["cursor"]) == 2 and state["displays"], state
    print("PASS: desktop_state returns cursor, active window, windows and displays")
    return 0


def main():
    for raw in sys.stdin:
        request = None
        try:
            request = json.loads(raw)
            result = handle(request)
            send({"id": request.get("id"), "ok": True, "result": result})
            if request.get("action") == "shutdown":
                break
        except Exception as error:
            detail = str(error)
            if os.environ.get("CC_HAHA_VISUAL_GUARD_DEBUG"):
                detail += "\n" + traceback.format_exc()
            send({"id": request.get("id") if request else None, "ok": False, "error": detail})


# Importing this module must not start the worker loop: the MCP server imports
# it to reuse the reads and speaks a different protocol on the same streams.
if __name__ == "__main__":
    if "--selftest" in sys.argv:
        raise SystemExit(selftest())
    main()
