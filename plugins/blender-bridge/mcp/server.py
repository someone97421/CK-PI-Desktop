import json
import socket
from importlib.metadata import version

from blender_bridge import endpoint

if version('blender-mcp') != '1.0.3':
    raise RuntimeError('此适配器需要 uv tool 中的 blender-mcp 1.0.3')

import blmcp
from blmcp.tools_helpers import connection


def send_code(code, strict_json, references=()):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(300)
        try:
            client.connect(str(endpoint()))
        except OSError as exc:
            raise ConnectionError('请先在插件中启动专属 Blender') from exc
        client.sendall(json.dumps([code, strict_json, references]).encode())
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
    def add_tool(self, fn, *args, **kwargs):
        # CLI 工具会另起 Blender，绕过本插件的专属进程。
        if fn.__name__ == 'execute_blender_code':
            fn = execute_blender_code
        if not fn.__name__.endswith('_for_cli'):
            super().add_tool(fn, *args, **kwargs)


if __name__ == '__main__':
    # 社区工具在 main() 自动发现时按名称导入 send_code。
    connection.send_code = send_code
    blmcp.FastMCP = InteractiveMCP
    raise SystemExit(blmcp.main())
