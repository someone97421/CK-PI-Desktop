#!/usr/bin/python3
"""在空发布目录中构建；管理中心只发布成功退出且有 manifest.json 的版本。"""

import json
import os
import re
import subprocess
import sys
import tempfile
import tomllib
from importlib import metadata
from pathlib import Path
from urllib.parse import urlsplit


ROOT = Path.cwd()
PY = ROOT / 'python'
NODE = ROOT / 'node'
SYSTEM = '/usr/bin/python3'
UV = '/usr/local/bin/uv'
MINOR = f'{sys.version_info.major}.{sys.version_info.minor}'


class BuildError(Exception):
    pass


def log(message):
    print(message, flush=True)


def run(stage, *args, cwd=ROOT, env=None):
    # 包管理器、安装钩子和模块都可能打印凭据，不转发原始输出或命令行。
    result = subprocess.run(args, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if result.returncode:
        code = re.search(rb'\b(?:ERESOLVE|EUSAGE|E404|E403|E401|ETARGET|ENOTFOUND|ETIMEDOUT|EBADENGINE|ResolutionImpossible|NoMatchingDistribution)\b', result.stdout)
        reason = code[0].decode() if code else f'退出码 {result.returncode}'
        raise BuildError(f'{stage}失败（{reason}）')
    return result.stdout.decode(errors='replace').strip()


def write_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n')


def read_json(text, source):
    def unique(items):
        obj = dict(items)
        if len(obj) != len(items):
            raise BuildError(f'{source} 存在重复字段')
        return obj

    try:
        return json.loads(text, object_pairs_hook=unique)
    except ValueError:
        raise BuildError(f'{source} 不是有效 JSON') from None


def canonical(name):
    return re.sub(r'[-_.]+', '-', name).lower()


def export_uv(files, project, tmp):
    lock = tomllib.loads(files['uv.lock'])
    roots = [p for p in lock['package'] if p.get('source') in ({'editable': '.'}, {'virtual': '.'})]
    if len(roots) != 1:
        raise BuildError('uv.lock 需要一个本地根项目')
    root = roots[0]
    if canonical(project.get('name', root['name'])) != canonical(root['name']):
        raise BuildError('pyproject.toml 与 uv.lock 项目名称不一致')
    # 只给 uv 识别根项目所需的字段，不处理上传项目的构建后端、源或工作区配置。
    (tmp / 'pyproject.toml').write_text(
        f"[project]\nname = {json.dumps(root['name'])}\nversion = \"0.0.0\"\n")
    (tmp / 'uv.lock').write_text(files['uv.lock'])
    run('uv.lock 导出', UV, 'export', '--frozen', '--no-default-groups', '--no-emit-project',
        '--no-annotate', '--output-file', 'export.txt', cwd=tmp)
    return (tmp / 'export.txt').read_text(), {canonical(d['name']) for d in root.get('dependencies', [])}


def python_inputs(request, files, tmp, Requirement, InvalidRequirement):
    project = tomllib.loads(files.get('pyproject.toml', '')).get('project', {})
    deps = project.get('dependencies', [])
    if not isinstance(deps, list):
        raise BuildError('project.dependencies 应为字符串数组')
    if 'requires-python' in project:
        constraint = Requirement('python' + project['requires-python']).specifier
        if not constraint.contains('.'.join(map(str, sys.version_info[:3]))):
            raise BuildError(f'项目不支持当前 Python {MINOR}')
    roots, pins = {}, {}
    direct = set()

    def parse(text, source, target):
        for i, line in enumerate(re.sub(r'\\\r?\n', ' ', text).splitlines(), 1):
            marked = line.rstrip().endswith('# direct')
            line = re.sub(r'(^|\s)#.*', '', line).strip()
            if not line:
                continue
            location = f'{source} 第 {i} 条'
            hashes = re.findall(r'\s+--hash=sha(?:256|384|512):[a-fA-F0-9]+', line)
            for digest in hashes:
                line = line.replace(digest, '')
            try:
                req = Requirement(line.strip())
            except InvalidRequirement:
                raise BuildError(f'{location} 不是有效的命名 pip requirement') from None
            if req.url:
                raise BuildError(f'{location} 不支持 URL 依赖，请使用包名和版本')
            if req.marker and not req.marker.evaluate():
                continue
            req.marker = None
            name = canonical(req.name)
            req.name = name
            if target is pins:
                specs = list(req.specifier)
                if len(specs) != 1 or specs[0].operator != '==' or '*' in specs[0].version:
                    raise BuildError(f'{location} 需要 {name} 的精确 == 版本')
                if marked:
                    direct.add(name)
            old = target.get(name)
            value = (str(req), ''.join(hashes))
            if old and old != value:
                raise BuildError(f'{location} 与已有的 Python 依赖 {name} 冲突')
            target[name] = value

    parse(request['python'], 'Python 粘贴内容', roots)
    parse(files.get('requirements.txt', ''), 'requirements.txt', roots)
    parse('\n'.join(deps), 'project.dependencies', roots)
    if 'uv.lock' in files and 'requirements.lock' in files:
        raise BuildError('uv.lock 和 requirements.lock 只能选一个')
    if 'uv.lock' in files:
        with tempfile.TemporaryDirectory(dir=tmp) as workspace:
            text, direct = export_uv(files, project, Path(workspace))
        parse(text, 'uv.lock', pins)
        direct.intersection_update(pins)
        if project and roots.keys() != direct:
            raise BuildError('Python 直接依赖与 uv.lock 不一致，请重新生成锁')
    elif 'requirements.lock' in files:
        parse(files['requirements.lock'], 'requirements.lock', pins)
    else:
        return [req + hashes for req, hashes in roots.values()], set(roots), None

    for name, (spec, hashes) in roots.items():
        req = Requirement(spec)
        if name not in pins:
            raise BuildError(f'Python 锁缺少直接依赖 {name}')
        pin, locked_hashes = pins[name]
        exact = Requirement(pin)
        if not req.specifier.contains(next(iter(exact.specifier)).version, prereleases=True):
            raise BuildError(f'Python 依赖 {name} 与锁定版本冲突')
        if hashes and hashes != locked_hashes:
            raise BuildError(f'Python 依赖 {name} 的哈希与锁不一致')
        exact.extras.update(req.extras)
        pins[name] = (str(exact), locked_hashes)
    return [req + hashes for req, hashes in pins.values()], set(roots) or direct or set(pins), set(pins)


PY_CHECK = '''
import importlib, importlib.metadata, sys
sys.path.append(sys.argv[1])
for name in sys.argv[3:]:
    importlib.import_module(name)
for entry in importlib.metadata.distribution(sys.argv[2]).entry_points:
    if entry.group in ('console_scripts', 'gui_scripts'):
        if not callable(entry.load()):
            sys.exit(1)
'''


def python_packages(request, files, tmp):
    if not request['python'].strip() and not files.keys() & {'requirements.txt', 'requirements.lock', 'pyproject.toml', 'uv.lock'}:
        return []
    log('Python：解析清单和版本约束')
    # 使用临时 venv 自带的 pip 解析 PEP 508，不依赖实例私有包。
    venv = tmp / 'venv'
    run('创建构建 venv', SYSTEM, '-I', '-m', 'venv', venv)
    python = venv / 'bin/python'
    sys.path.insert(0, str(venv / f'lib/python{MINOR}/site-packages'))
    from pip._vendor.packaging.requirements import Requirement, InvalidRequirement

    lines, direct, locked = python_inputs(request, files, tmp, Requirement, InvalidRequirement)
    if not lines:
        return []
    (tmp / 'inputs.txt').write_text('\n'.join(lines) + '\n')
    log(f'Python：安装 {len(lines)} 条依赖')
    run('pip 安装（请检查版本冲突、包源及平台兼容性）', python, '-I', '-m', 'pip', 'install',
        '--no-input', '--disable-pip-version-check', '--no-compile', '--target', PY,
        '-r', tmp / 'inputs.txt', cwd=tmp)
    run('pip 依赖一致性检查', python, '-m', 'pip', 'check', cwd=tmp,
        env={**os.environ, 'PYTHONPATH': str(PY)})
    packages = []
    commands = set()
    for script in PY.glob('bin/*'):
        if script.is_file() and os.access(script, os.X_OK):
            with script.open('rb') as stream:
                if stream.readline(512).strip().startswith(b'#!' + bytes(venv / 'bin/python')):
                    # 实例 PATH 的首位是默认 venv 或其版本化替代目录。
                    script.write_bytes(b'#!/usr/bin/env python3\n' + stream.read())
    for dist in metadata.distributions(path=[str(PY)]):
        name = canonical(dist.name)
        tools = {e.name for e in dist.entry_points if e.group in ('console_scripts', 'gui_scripts')}
        modules = set()
        for file in dist.files or []:
            if file.parent.name == 'bin' and all(part == '..' for part in file.parts[:-2]) and (PY / 'bin' / file.name).is_file():
                tools.add(file.name)
                continue
            if name in direct and file.suffix in ('.so', '.py'):
                top = file.parts[0].split('.')[0] if len(file.parts) == 1 else file.parts[0]
                if top.isidentifier() and top not in ('tests', 'test', 'setup', '__main__'):
                    modules.add(top)
        for tool in tools:
            script = PY / 'bin' / tool
            if tool in commands or not script.is_file() or not os.access(script, os.X_OK):
                raise BuildError(f'Python 包 {name} 命令冲突或不可执行')
            commands.add(tool)
        if tools or modules:
            run(f'Python 包 {name} 模块或命令入口加载', SYSTEM, '-I', '-S', '-c', PY_CHECK, PY, name, *sorted(modules), cwd=tmp)
        packages.append(dict(kind='python', name=name, version=dist.version, direct=name in direct, commands=sorted(tools)))
    installed = {p['name'] for p in packages}
    if not direct <= installed or (locked is not None and installed != locked):
        raise BuildError('Python 安装结果与清单或锁不一致，锁可能缺少间接依赖')
    (ROOT / 'requirements.lock').write_text(''.join(
        f"{p['name']}=={p['version']}" + ('  # direct' if p['direct'] else '') + '\n'
        for p in sorted(packages, key=lambda p: p['name'])))
    return packages


NPM_NAME = r'(?:@[\w~-][\w.~-]*/)?[\w~-][\w.~-]*'


def npm_spec(name, spec, source):
    if spec.startswith('npm:'):
        alias = re.fullmatch(rf'npm:({NPM_NAME})(?:@(.+))?', spec, re.ASCII)
        if not alias:
            raise BuildError(f'{source} 中的 npm 别名无效')
        spec = alias[2] or '*'
    if not re.fullmatch(NPM_NAME, name, re.ASCII) or not re.fullmatch(r'[\w.*~^<>=| +\-]*', spec, re.ASCII):
        raise BuildError(f'{source} 仅支持 npm 注册表包名、版本、范围或标签')


def npm_inputs(request, files, lock):
    deps, dev = {}, {}

    def add(name, spec, source, group):
        npm_spec(name, spec, source)
        previous = deps.get(name, dev.get(name))
        if previous is not None and previous != spec:
            raise BuildError(f'{source} 与已有的 npm 依赖 {name} 冲突')
        if previous is None:
            group[name] = spec

    if 'package.json' in files:
        package = read_json(files['package.json'], 'package.json')
    elif lock:
        package = lock['packages']['']
    else:
        package = {}
    for key, group in [('dependencies', deps), ('devDependencies', dev)]:
        for name, spec in package.get(key, {}).items():
            add(name, spec, key, group)
    for i, line in enumerate(request['node'].splitlines(), 1):
        if not line.strip():
            continue
        source = f'Node 粘贴内容第 {i} 行'
        match = re.fullmatch(rf'({NPM_NAME})(?:@(.+))?', line.strip(), re.ASCII)
        if not match:
            raise BuildError(f'{source} 需要 npm 包名或 包名@版本')
        add(match[1], match[2] or '*', source, deps)
    return dict(private=True, dependencies=deps, devDependencies=dev)


def npm_lock(lock, package):
    # v2 的旧 dependencies 树是冗余副本。只保留 v3 重放所需字段，特别是不复制根项目元数据。
    entries = {'': package}
    for path, data in lock['packages'].items():
        if not path:
            continue
        if not re.fullmatch(rf'node_modules/{NPM_NAME}(?:/node_modules/{NPM_NAME})*', path, re.ASCII) or data.get('link'):
            raise BuildError('package-lock.json 不支持本地包或工作区链接')
        if 'resolved' in data:
            url = urlsplit(data['resolved'])
            if url.scheme not in ('https', 'http') or url.username is not None or url.query or url.fragment:
                raise BuildError('package-lock.json 包含非 HTTP(S) 地址、凭据或请求参数')
        for key in ('dependencies', 'optionalDependencies', 'peerDependencies'):
            for name, spec in data.get(key, {}).items():
                npm_spec(name, spec, 'package-lock.json')
        entries[path] = {k: data[k] for k in (
            'name', 'version', 'resolved', 'integrity', 'dev', 'optional', 'devOptional', 'peer',
            'hasInstallScript', 'bin', 'os', 'cpu', 'libc', 'engines', 'inBundle', 'bundleDependencies',
            'dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta'
        ) if k in data}
    return dict(lockfileVersion=3, requires=True, packages=entries)


NODE_CHECK = '''
import {createRequire} from 'node:module';
const name = process.argv[1];
try {
  import.meta.resolve(name);
} catch (error) {
  if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;
  createRequire(import.meta.url)(name);
  process.exit(0);
}
await import(name);
process.exit(0);
'''


def node_packages(request, files):
    lock = None
    if 'package-lock.json' in files:
        lock = read_json(files['package-lock.json'], 'package-lock.json')
        if lock.get('lockfileVersion') not in (2, 3) or '' not in lock.get('packages', {}):
            raise BuildError('需要 npm v2/v3 格式且含根项目的 package-lock.json')
    package = npm_inputs(request, files, lock)
    direct = package['dependencies'] | package['devDependencies']
    if not direct and not lock:
        return []
    log(f'Node：安装 {len(direct)} 个直接依赖')
    write_json(NODE / 'package.json', package)
    path = NODE / 'package-lock.json'
    flags = ['--include=dev', '--strict-peer-deps', '--no-fund', '--no-audit']
    if not lock:
        run('npm 解析版本和生成锁', 'npm', 'install', '--package-lock-only', '--ignore-scripts', *flags, cwd=NODE)
        lock = json.loads(path.read_text())
    lock = npm_lock(lock, package)
    write_json(path, lock)
    run('npm ci（请检查清单与锁及 peer 依赖）', 'npm', 'ci', *flags, cwd=NODE)
    run('npm 依赖一致性检查', 'npm', 'ls', '--all', '--include=dev', cwd=NODE)
    packages = []
    for key in lock['packages']:
        folder = NODE / key
        if not key or not folder.is_dir():  # 不统计当前平台未安装的可选包。
            continue
        pkg = json.loads((folder / 'package.json').read_text())
        name = key.rsplit('node_modules/', 1)[1]
        root = key == 'node_modules/' + name
        tools = []
        if root:
            bins = pkg.get('bin', {})
            if isinstance(bins, str):
                bins = {name.split('/')[-1]: bins}
            for command, target in bins.items():
                link = NODE / 'node_modules/.bin' / command
                if not link.is_file() or not os.access(link, os.X_OK) or link.resolve() != (folder / target).resolve():
                    raise BuildError(f'Node 包 {name} 的命令冲突或不可执行')
                with link.open('rb') as stream:
                    if re.match(rb'#!.*\bnode\b', stream.readline(512)):
                        run(f'Node 包 {name} 命令语法检查', 'node', '--check', link.resolve(), cwd=NODE)
                tools.append(command)
        public = root and name in direct
        exports = pkg.get('exports')
        if isinstance(exports, dict) and any(k.startswith('.') for k in exports):
            exports = exports.get('.')
        has_entry = exports if 'exports' in pkg else pkg.get('main') or (folder / 'index.js').is_file()
        if public and has_entry:
            run(f'Node 包 {name} 模块加载', 'node', '--input-type=module', '-e', NODE_CHECK, '--', name, cwd=NODE)
        packages.append(dict(kind='node', name=name, version=pkg['version'], direct=public,
                             nested=not root, commands=sorted(tools)))
    if {p['name'] for p in packages if p['direct']} != direct.keys():
        raise BuildError('Node 安装结果缺少直接依赖')
    return packages


def main():
    source = ROOT / 'request.json'
    try:
        request = read_json(source.read_text(), 'request.json')
    finally:
        source.unlink()
    files = request['files']
    if files.keys() - {'requirements.txt', 'requirements.lock', 'pyproject.toml', 'uv.lock', 'package.json', 'package-lock.json'}:
        raise BuildError('不支持的清单文件')
    arch, abi, version = run('读取 Node 版本', 'node', '-p',
                             "[process.arch, process.versions.modules, process.version].join(' ')").split()
    PY.mkdir()
    NODE.mkdir()
    with tempfile.TemporaryDirectory() as directory:
        tmp = Path(directory)
        # 不依赖实例的 /data 用户卷，也不把缓存或上传的项目文件留在发布目录。
        os.environ.pop('NPM_CONFIG_PREFIX', None)
        os.environ.update(HOME=directory, XDG_CONFIG_HOME=directory, PIP_CACHE_DIR=str(tmp / 'pip-cache'),
                          UV_CACHE_DIR=str(tmp / 'uv-cache'), NPM_CONFIG_CACHE=str(tmp / 'npm-cache'),
                          PYTHONDONTWRITEBYTECODE='1')
        packages = python_packages(request, files, tmp) + node_packages(request, files)
    (PY / 'bin').mkdir(exist_ok=True)
    (NODE / 'node_modules/.bin').mkdir(parents=True, exist_ok=True)
    packages.sort(key=lambda p: (p['kind'], p['name'], p['version']))
    size = sum(p.lstat().st_size for p in ROOT.rglob('*') if p.is_symlink() or p.is_file())
    write_json(ROOT / 'manifest.json', dict(arch=arch, python=MINOR, nodeAbi=abi, nodeVersion=version,
                                           packages=packages, bytes=size))
    log(f'构建完成：{len(packages)} 个包，{size} 字节')


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        log('构建失败：' + (str(exc) if isinstance(exc, BuildError) else f'检查清单格式或构建环境（{type(exc).__name__}）'))
        sys.exit(1)
