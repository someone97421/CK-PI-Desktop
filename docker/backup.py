"""整套 Cloud 离线迁移：平台元数据和它引用的所有实例卷，恢复时不覆盖已有卷。"""
import argparse
import hashlib
import json
import os
import re
import subprocess
import tarfile
from pathlib import Path

IMAGE = os.environ.get('CLOUD_MANAGER_IMAGE') or 'this-is-a-agent-cloud-manager:local'
LABEL = 'xyz.someone97421.cloud.instance'
MANAGER = 'ck-cloud_manager-data'
SHARED = 'ck-cloud_shared-deps'


def docker(*args, **kw):
    return subprocess.run(['docker', *args], check=True, **kw)


def output(*args):
    return docker(*args, stdout=subprocess.PIPE).stdout.decode().strip()


def volumes(platform, shared):
    result = {MANAGER: {'com.docker.compose.project': 'ck-cloud', 'com.docker.compose.volume': 'manager-data'}}
    if shared:
        result[SHARED] = {'com.docker.compose.project': 'ck-cloud', 'com.docker.compose.volume': 'shared-deps'}
    for item in platform['instances']:
        key = item['id']
        if not re.fullmatch('[a-f0-9]{24}', key):
            raise ValueError('平台数据中的实例 ID 无效')
        result['ck-data-' + key] = {LABEL: key}
    return result


def helper(volume, readonly):
    mount = f'type=volume,src={volume},dst=/volume,volume-nocopy'
    return ['run', '--rm', '-i', '--network=none', '--mount', mount + (',readonly' if readonly else ''), IMAGE]


def digest(archive):
    h = hashlib.sha256()
    with archive.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def backup(dest):
    existing = set(output('volume', 'ls', '-q').splitlines())
    if MANAGER not in existing:
        raise ValueError('未找到默认 Compose 管理卷')
    platform = json.loads(output(*helper(MANAGER, True), 'cat', '/volume/platform.json'))
    sources = volumes(platform, SHARED in existing)
    for name, labels in sources.items():
        if name not in existing:
            raise ValueError(f'缺少数据卷：{name}')
        actual = json.loads(output('volume', 'inspect', name))[0]['Labels'] or {}
        if any(actual.get(k) != v for k, v in labels.items()):
            raise ValueError(f'数据卷归属不匹配：{name}')
        if output('ps', '-q', '--filter', 'volume=' + name):
            raise ValueError(f'请先停止使用 {name} 的容器')
    dest.mkdir(mode=0o700)
    checksums = {}
    for name in sources:
        archive = dest / (name + '.tar.gz')
        print('备份', name, flush=True)
        with archive.open('xb') as stream:
            docker(*helper(name, True), 'tar', '-C', '/volume', '-czf', '-', '.', stdout=stream)
        checksums[name] = digest(archive)
    (dest / 'sha256.json').write_text(json.dumps(checksums, indent=2), encoding='utf-8')


def restore(src):
    checksums = json.loads((src / 'sha256.json').read_text(encoding='utf-8'))
    with tarfile.open(src / (MANAGER + '.tar.gz')) as tar:
        metadata = tar.getmember('./platform.json')
        if not metadata.isfile():
            raise ValueError('备份缺少平台数据')
        targets = volumes(json.load(tar.extractfile(metadata)), SHARED in checksums)
    if set(checksums) != set(targets):
        raise ValueError('备份清单和平台记录不一致')
    for name in targets:
        if digest(src / (name + '.tar.gz')) != checksums[name]:
            raise ValueError(f'备份校验失败：{name}')
    existing = set(output('volume', 'ls', '-q').splitlines())
    if existing.intersection(targets):
        raise ValueError('目标已有同名卷，未恢复。请使用空白部署环境。')
    # 最后恢复平台卷；中断时保留新卷，绝不自动删除任何数据。
    for name, labels in reversed(list(targets.items())):
        print('恢复', name, flush=True)
        args = [arg for key, value in labels.items() for arg in ('--label', f'{key}={value}')]
        output('volume', 'create', *args, name)
        with (src / (name + '.tar.gz')).open('rb') as stream:
            docker(*helper(name, False), 'tar', '--numeric-owner', '-C', '/volume', '-xzf', '-', stdin=stream)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['backup', 'restore'])
    parser.add_argument('directory', type=Path)
    options = parser.parse_args()
    os.umask(0o077)
    try:
        output('image', 'inspect', '--format', '{{.Id}}', IMAGE)
        (backup if options.action == 'backup' else restore)(options.directory)
    except (OSError, ValueError, KeyError, tarfile.TarError, subprocess.CalledProcessError) as error:
        raise SystemExit(f'未完成：{error}')
    print('完成。备份内含凭据，请妥善保管。')
