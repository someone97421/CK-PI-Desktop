#!/bin/sh
set -eu
python="${UV_TOOL_DIR:-$HOME/.local/share/uv/tools}/blender-mcp/bin/python"
if [ "${1:-}" = --check ]; then
  [ -x "$python" ] || exit 0
  exec "$python" -B -c 'from importlib.metadata import version; print(version("blender-mcp")); from blmcp.tools_helpers import connection'
fi
exec "$python" -B "$(dirname "$0")/server.py"
