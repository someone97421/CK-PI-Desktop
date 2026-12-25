param([switch]$Check)
$ErrorActionPreference = 'Stop'
$env:PYTHONIOENCODING = 'utf-8'
$tools = if ($env:UV_TOOL_DIR) { $env:UV_TOOL_DIR } else { Join-Path $env:APPDATA 'uv\tools' }
$python = Join-Path $tools 'blender-mcp\Scripts\python.exe'
if ($Check) {
    if (!(Test-Path -LiteralPath $python -PathType Leaf)) { exit 0 }
    & $python -B (Join-Path $PSScriptRoot 'server.py') --check
} else {
    & $python -B (Join-Path $PSScriptRoot 'server.py')
}
exit $LASTEXITCODE
