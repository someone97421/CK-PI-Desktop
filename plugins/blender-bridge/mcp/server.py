import json
import os
import socket
import sys
from importlib.metadata import PackageNotFoundError, version

from blender_bridge import endpoint

checking = sys.argv[1:] == ['--check']
if checking:
    sys.argv.pop()
    try:
        print(version('blender-mcp'), flush=True)
    except PackageNotFoundError:
        print('已安装', flush=True)

import blmcp
from blmcp.tools_helpers import connection
if os.name == 'nt':
    from mcp.server.lowlevel.server import request_ctx

if not callable(getattr(connection, 'send_code', None)):
    raise RuntimeError('Blender Lab MCP 缺少连接接口 send_code')


def send_code(code, strict_json, references=()):
    data = json.dumps([code, strict_json, references]).encode()
    if os.name == 'nt':
        from blender_bridge import pipes
        # 使用宿主派发的会话定位工程，不从模型的工具参数中取会话 ID。
        session = getattr(request_ctx.get().meta, 'sessionId', None)
        if not session:
            raise ConnectionError('请从 Blender 面板所属对话调用')
        return pipes.request(endpoint(session), data)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(300)
        try:
            client.connect(str(endpoint()))
        except OSError as exc:
            raise ConnectionError('请先在插件中启动专属 Blender') from exc
        client.sendall(data)
        client.shutdown(socket.SHUT_WR)
        with client.makefile('rb') as response:
            try:
                return json.load(response)
            except (json.JSONDecodeError, ConnectionResetError) as exc:
                raise ConnectionError('Blender 桥接已断开或回执不完整') from exc


def execute_blender_code(code: str, references: list[dict] | None = None) -> dict[str, object]:
    """在吸附的 Blender 中运行 Python，返回 result。操作引用时把各 Chip 的 data 原样放入 references；targets 按顺序提供经校验的 bpy 对象。"""
    return send_code(code, False, references or [])


class InteractiveMCP(blmcp.FastMCP):
    has_executor = False

    def add_tool(self, fn, *args, **kwargs):
        # CLI 工具会另起 Blender，绕过本插件的专属进程。
        if fn.__name__ == 'execute_blender_code':
            fn = execute_blender_code
            self.has_executor = True
        if not fn.__name__.endswith('_for_cli'):
            super().add_tool(fn, *args, **kwargs)

    def run(self, *args, **kwargs):
        # 检测也走真实工具注册流程，但不启动传输、不连接工程。
        if not self.has_executor:
            raise RuntimeError('Blender Lab MCP 未注册 execute_blender_code')
        if not checking:
            return super().run(*args, **kwargs)


if __name__ == '__main__':
    # 社区工具在 main() 自动发现时按名称导入 send_code。
    connection.send_code = send_code
    blmcp.FastMCP = InteractiveMCP
    raise SystemExit(blmcp.main())
