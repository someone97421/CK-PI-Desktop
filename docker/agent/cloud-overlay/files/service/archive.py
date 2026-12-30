"""使用系统 Python 的 ZIP64 流，不读取用户虚拟环境；不跟随归档内的链接。"""
import shutil
import sys
import zipfile
from pathlib import Path


def pack(archive, path, name):
    if path.is_symlink():
        return
    if path.is_file() or path.is_dir():
        archive.write(path, name)
    if path.is_dir():
        for child in path.iterdir():
            pack(archive, child, name / child.name)


def unpack(archive, dest):
    for item in archive.infolist():
        relative = Path(item.filename)
        if item.is_dir() and not relative.parts:
            continue
        if relative.is_absolute() or '..' in relative.parts or not relative.parts:
            raise ValueError('压缩包路径无效')
        path = dest / relative
        if item.is_dir():
            path.mkdir(parents=True, exist_ok=True)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(item) as src, path.open('xb') as out:
                shutil.copyfileobj(src, out)


source = Path(sys.argv[1]).resolve(strict=True)
if len(sys.argv) == 3:
    with zipfile.ZipFile(source) as archive:
        unpack(archive, Path(sys.argv[2]))
else:
    if not source.name:
        raise ValueError('请先选择要压缩的目录')
    with zipfile.ZipFile(sys.stdout.buffer, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        pack(archive, source, Path(source.name))
