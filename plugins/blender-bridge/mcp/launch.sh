#!/bin/sh
set -eu
exec "${UV_TOOL_DIR:-$HOME/.local/share/uv/tools}/blender-mcp/bin/python" -B "$(dirname "$0")/server.py"
