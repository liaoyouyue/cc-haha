"""真实之眼 (Real Eye) — an MCP tool server for reading Windows applications.

Speaks JSON-RPC over stdio. The worker beside this file does the reading, so
any MCP client (Claude Code, Cursor, Cline, ...) gets the same eyes.

Read-only by design: nothing here clicks, types, or activates a window.
"""

import json
import sys

sys.path.insert(0, __file__.rsplit("\\", 1)[0])

try:
    import visual_guard_worker as worker
except ImportError as error:  # 依赖没装到这个解释器上
    worker = None
    IMPORT_ERROR = (
        f"{error}. 真实之眼 需要这个解释器装有依赖："
        "pip install -r requirements-visual-guard.txt"
    )
else:
    IMPORT_ERROR = None

PROTOCOL_VERSION = "2024-11-05"
MAX_LINES = 300

TOOLS = [
    {
        "name": "eye_windows",
        "description": "列出当前可见的桌面窗口（句柄、标题、进程、位置）。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "eye_desktop",
        "description": (
            "全桌面一眼：光标位置、活动窗口、窗口清单、显示器布局（每块屏的矩形、"
            "是否主屏、DPI 缩放），一次调用给全。多屏坐标对不上时先看这里。"
        ),
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "eye_see",
        "description": (
            "读取一个窗口，返回带屏幕坐标的文字与控件。窗口被遮挡或在后台也能读；"
            "截图仅在本机做 OCR，不会外传。不指定目标时读当前前台窗口。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "target": {"type": "string", "description": "窗口标题的一部分；省略则用前台窗口"},
                "region": {
                    "type": "array", "items": {"type": "integer"}, "minItems": 4, "maxItems": 4,
                    "description": "可选，只读窗口内的这一块 [x, y, 宽, 高]",
                },
                "mark": {
                    "type": "boolean",
                    "description": (
                        "返回一张把每个元素编号画好的窗口图，适合能看图的模型按编号选目标；"
                        "同时给出 changed，表示相比上一次读取界面有没有变化"
                    ),
                },
                "accurate": {
                    "type": "boolean",
                    "description": (
                        "默认用 Windows 自带 OCR（约 0.4 秒，中文偶尔认错字）；"
                        "要更准的文字时置 true，改用 RapidOCR（约 4 秒）"
                    ),
                },
                "dom": {
                    "type": "boolean",
                    "description": (
                        "浏览器窗口专用：只读网页内容，过滤地址栏/工具栏等浏览器外壳；"
                        "不是浏览器或页面没暴露内容时自动退回整窗读取（返回 dom_fallback）"
                    ),
                },
                "format": {
                    "type": "string", "enum": ["json", "tree"], "default": "json",
                    "description": (
                        "tree 输出紧凑文本（每行一个元素：编号、坐标、角色、动作、状态），"
                        "比 json 省大量 token，编号与 mark 图上的一致；默认 json"
                    ),
                },
                "max_width": {
                    "type": "integer", "minimum": 200, "maximum": 4096,
                    "description": "mark 返回图的最大宽度，超过则等比缩小（坐标仍是原图坐标）",
                },
                "text": {
                    "type": "boolean",
                    "description": (
                        "读取文档/编辑框全文（TextPattern）：屏外、虚拟化内容一次拿全，"
                        "不用滚动 + OCR；返回 document 字段（role/name/text/chars/truncated，上限 2 万字）"
                    ),
                },
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "eye_find",
        "description": "在窗口里定位一段文字，返回它的屏幕坐标，可直接用于点击。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "要找的文字"},
                "target": {"type": "string", "description": "窗口标题的一部分；省略则用前台窗口"},
                "dom": {"type": "boolean", "description": "只搜网页内容（同 eye_see 的 dom）"},
                "format": {"type": "string", "enum": ["json", "tree"], "default": "json",
                           "description": "tree 输出紧凑文本；默认 json"},
            },
            "required": ["query"],
            "additionalProperties": False,
        },
    },
    {
        "name": "eye_wait",
        "description": (
            "轮询界面直到任一条件出现或超时（子串匹配，不区分大小写）。三种条件可组合："
            "until_text 等文字出现；until_element 等控件出现（element_state 可要求 "
            "visible/enabled/focused）；until_window 等桌面出现某窗口。"
            "timeout_seconds 默认 10，上限 60；poll_seconds 默认 0.5，上限 5。"
            "返回 matched / condition / waited_ms。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "target": {"type": "string", "description": "窗口标题的一部分；省略则用前台窗口"},
                "until_text": {"type": "string", "description": "要等的文字"},
                "until_element": {"type": "string", "description": "要等的控件名（子串匹配）"},
                "element_state": {
                    "type": "string", "enum": ["visible", "enabled", "focused"], "default": "visible",
                    "description": "until_element 要求的控件状态",
                },
                "until_window": {"type": "string", "description": "要等的窗口标题（子串匹配）"},
                "timeout_seconds": {"type": "number", "default": 10, "description": "超时秒数"},
                "poll_seconds": {"type": "number", "default": 0.5, "description": "轮询间隔秒数"},
            },
            "additionalProperties": False,
        },
    },
]


def resolve_target(target):
    """A title fragment, an hwnd, or nothing meaning the foreground window."""
    if target is None or str(target).strip() == "":
        import win32gui

        hwnd = win32gui.GetForegroundWindow()
        if not hwnd:
            raise RuntimeError("没有前台窗口")
        return hwnd
    text = str(target).strip()
    if text.isdigit():
        return int(text)
    needle = text.casefold()
    for window in worker.list_windows():
        if needle in window["title"].casefold():
            return window["hwnd"]
    raise RuntimeError(f"找不到标题含「{text}」的窗口")


def wrap(label, payload):
    return {"content": [{"type": "text", "text": f"{label}\n{json.dumps(payload, ensure_ascii=False)}"}]}


def pack(label, payload, style):
    """json 或 tree 两种输出；tree 省 token，编号与 mark 图一致。"""
    if style == "tree":
        return [{"type": "text", "text": f"{label}\n{worker.render_tree(payload)}"}]
    return wrap(label, payload)["content"]


def call_tool(name, args):
    if worker is None:
        raise RuntimeError(IMPORT_ERROR)
    style = args.get("format") if args.get("format") in ("json", "tree") else "json"
    if name == "eye_windows":
        return wrap("可见窗口：", worker.list_windows())
    if name == "eye_desktop":
        return wrap("桌面状态：", worker.desktop_state())
    if name == "eye_see":
        sight = worker.see(
            resolve_target(args.get("target")), args.get("region"), 0,
            bool(args.get("mark")), bool(args.get("accurate")), bool(args.get("dom")),
            args.get("max_width"), bool(args.get("text")),
        )
        sight["lines"] = sight["lines"][:MAX_LINES]
        png = sight.pop("image_png_base64", None)
        content = pack("窗口内容与坐标：", sight, style)
        if png:
            content.append({"type": "image", "data": png, "mimeType": "image/png"})
        return {"content": content}
    if name == "eye_find":
        found = worker.find(
            resolve_target(args.get("target")), args.get("query"), None, 0,
            bool(args.get("accurate")), bool(args.get("dom")),
        )
        return {"content": pack("定位结果：", found, style)}
    if name == "eye_wait":
        result = worker.wait_for(
            resolve_target(args.get("target")),
            args.get("region"),
            args.get("until_text") or None,
            min(60.0, max(0.0, float(args.get("timeout_seconds") or 10))),
            min(5.0, max(0.1, float(args.get("poll_seconds") or 0.5))),
            args.get("until_element") or None,
            args.get("element_state") or "visible",
            args.get("until_window") or None,
        )
        return wrap("等待结果：", result)
    raise RuntimeError(f"未知工具：{name}")


def handle(request):
    method = request.get("method")
    if method == "initialize":
        return {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "real-eye", "version": "1.4.0"},
        }
    if method == "tools/list":
        return {"tools": TOOLS}
    if method == "tools/call":
        params = request.get("params") or {}
        try:
            return call_tool(params.get("name"), params.get("arguments") or {})
        except Exception as error:
            return {"content": [{"type": "text", "text": f"读取失败：{error}"}], "isError": True}
    if method == "ping":
        return {}
    raise RuntimeError(f"未知方法：{method}")


def main():
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        request = None
        try:
            request = json.loads(raw)
            # Notifications carry no id and must not be answered.
            if "id" not in request:
                continue
            result = handle(request)
            reply = {"jsonrpc": "2.0", "id": request["id"], "result": result}
        except Exception as error:
            reply = {"jsonrpc": "2.0", "id": request.get("id") if request else None,
                     "error": {"code": -32603, "message": str(error)}}
        sys.stdout.write(json.dumps(reply, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
