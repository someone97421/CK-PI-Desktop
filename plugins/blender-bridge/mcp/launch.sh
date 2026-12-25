#!/bin/sh
set -eu
python="${UV_TOOL_DIR:-$HOME/.local/share/uv/tools}/blender-mcp/bin/python"
if [ "${1:-}" = --check ] && [ ! -x "$python" ]; then exit 0; fi
exec "$python" -B "$(dirname "$0")/server.py" "$@"
