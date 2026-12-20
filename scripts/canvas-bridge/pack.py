"""生成可独立交给 Antigravity 或 Codex 的分发包。"""
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

here = Path(__file__).resolve().parent
repo = here.parents[1]
plugin = repo / 'plugins/canvas-bridge'
version = json.loads((plugin / 'plugin.json').read_text(encoding='utf-8'))['version']
name = f'Canvas-Bridge-{version}'
output = plugin / 'dist' / f'{name}.zip'
output.parent.mkdir(exist_ok=True)

# 只分发独立运行入口和它的依赖，不递归带入本地配置、PI 入口或历史产物。
files = [
    'plugin.json', 'mcp.json', 'mcp_config.json', 'skills/canvas/SKILL.md',
    'connection.cjs', 'store.cjs', 'operations.cjs', 'review.cjs',
    'card-events.cjs', 'approvals.cjs', 'generation.cjs', 'panel/embed.js',
    'portable/index.html', 'portable/panel.js', 'portable/server.cjs',
    'portable/tools.cjs', 'portable/workspace.cjs',
]
with ZipFile(output, 'w', compression=ZIP_DEFLATED) as archive:
    archive.write(here / 'README.md', f'{name}/README.md')
    archive.write(here / 'install.cjs', f'{name}/install.cjs')
    archive.write(repo / '.agents/plugins/marketplace.json', f'{name}/marketplace.json')
    for file in files:
        archive.write(plugin / file, f'{name}/plugins/canvas-bridge/{file}')
print(output)
