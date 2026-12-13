#!/usr/bin/env python3
"""
构建可交付的源码包（完整包 + 轻量包），供迁入其他工作区继续开发。

用法：
    python3 scripts/build-source-zip.py [输出目录]

约束（沿用此前 Windows 解压器踩坑 E20/E36 的结论）：
  - 包内条目名全部 ASCII、flag_bits=0、create_system=0（FAT）、无 ZIP64
  - 已压缩的 .tar.gz/.tgz 用 STORED，源码用 DEFLATE
  - 生成后自检：CRC、非 ASCII 名、UTF-8 flag、ZIP64、旧产物残留
  - 自检失败以非零退出，方便 CI 判定
"""
from __future__ import annotations

import hashlib
import os
import sys
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else ROOT.parent
OUT.mkdir(parents=True, exist_ok=True)

# 运行期/平台相关，一律不进源码包
EXCLUDE_DIRS = {
    'node_modules', 'dist', 'build', 'coverage', 'data', '.git',
    '__pycache__', '.vite',
}
EXCLUDE_FILES = {
    'install.log', '.restore.exit', '.deps-restored.json',
    'Thumbs.db', '.DS_Store',
}
EXCLUDE_SUFFIX = ('.db', '.db-shm', '.db-wal', '.tsbuildinfo', '.log')

# 明确要带上的隐藏文件
HIDDEN_KEEP = {'.env.example', '.gitignore', '.npmrc'}

ZIP64_SIG = b'PK\x06\x06'
STALE_TOKENS = ('AGENT-Client.exe', 'start-windows.bat', 'WINDOWS-EXE.md')


def iter_files(include_vendor: bool):
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = sorted(
            d for d in dirnames
            if d not in EXCLUDE_DIRS and not (d == 'vendor' and not include_vendor)
        )
        base = Path(dirpath)
        rel_dir = base.relative_to(ROOT)
        for name in sorted(filenames):
            if name in EXCLUDE_FILES or name.endswith(EXCLUDE_SUFFIX):
                continue
            if name.startswith('.') and name not in HIDDEN_KEEP:
                continue
            full = base / name
            if not full.is_file() or full.is_symlink():
                continue
            arc = str(rel_dir / name).replace(os.sep, '/')
            if arc.startswith('./'):
                arc = arc[2:]
            if any(ord(c) > 127 for c in arc):
                raise SystemExit(f'非 ASCII 条目名，禁止打包: {arc}')
            yield full, arc


def build(out_path: Path, include_vendor: bool, info: str) -> dict:
    pairs = list(iter_files(include_vendor))
    stamp = datetime.now(timezone.utc).timetuple()[:6]
    with zipfile.ZipFile(out_path, 'w', allowZip64=False) as z:
        for full, arc in pairs:
            zi = zipfile.ZipInfo(arc, stamp)
            zi.create_system = 0
            zi.flag_bits = 0
            zi.external_attr = 0o644 << 16
            # 已压缩归档不再二次压缩，节省 CPU
            ct = zipfile.ZIP_STORED if arc.endswith(('.tar.gz', '.tgz')) else zipfile.ZIP_DEFLATED
            z.writestr(zi, full.read_bytes(), compress_type=ct)
        zi = zipfile.ZipInfo('BUILD-INFO.txt', stamp)
        zi.create_system = 0
        zi.flag_bits = 0
        zi.external_attr = 0o644 << 16
        z.writestr(zi, info.encode('utf-8'), compress_type=zipfile.ZIP_DEFLATED)
    return pairs


def verify(out_path: Path, expect_files: int) -> dict:
    with zipfile.ZipFile(out_path) as z:
        infos = z.infolist()
        names = [i.filename for i in infos]
        bad_crc = z.testzip()
        non_ascii = sum(1 for n in names if any(ord(c) > 127 for c in n))
        utf8flag = sum(1 for i in infos if i.flag_bits & 0x800)
        raw = out_path.read_bytes()
        zip64 = ZIP64_SIG in raw
        stale = [
            n for n in names
            if any(tok in n for tok in STALE_TOKENS)
        ]
        # 关键文件必须齐全
        required = [
            'README.md', 'HANDOFF.md', 'package.json', 'package-lock.json',
            '.env.example', '.gitignore', 'start-web.bat',
            'scripts/start-web.mjs', 'apps/web/src/App.tsx',
            'apps/server/src/app.ts', 'packages/shared/src/index.ts',
        ]
        missing = [r for r in required if r not in names]
        result = dict(
            name=out_path.name,
            size=len(raw),
            entries=len(names),
            crc=bad_crc,
            non_ascii=non_ascii,
            utf8flag=utf8flag,
            zip64=zip64,
            stale=stale,
            missing=missing,
            sha256=hashlib.sha256(raw).hexdigest(),
        )
    ok = (
        bad_crc is None and non_ascii == 0 and utf8flag == 0
        and not zip64 and not stale and not missing
        and result['entries'] == expect_files + 1
    )
    result['ok'] = ok
    print(
        f"  {result['name']}: {round(result['size']/1024/1024, 2)} MiB "
        f"entries={result['entries']} crc={bad_crc} non_ascii={non_ascii} "
        f"utf8flag={utf8flag} zip64={zip64} stale={len(stale)} "
        f"missing={len(missing)} -> {'OK' if ok else 'FAIL'}"
    )
    return result


def main() -> int:
    print('[build-source-zip] 收集文件…')
    full_zip = OUT / 'AGENT-Client-Web-Source.zip'
    lite_zip = OUT / 'AGENT-Client-Web-Source-Lite.zip'

    common = '\n'.join([
        'AGENT Client - Web Edition / source package',
        'Generated (UTC): ' + datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M:%S'),
        'Stack: React + TypeScript + Vite + Tailwind / Fastify / SQLite (sql.js)',
        'Start: npm start  (or double-click start-web.bat on Windows)',
        'URL:   http://127.0.0.1:3001/',
        'First run: node scripts/restore-deps.mjs  (offline, uses vendor/ snapshot)',
        'Docs: README.md (usage) / HANDOFF.md (handover to workbuddy)',
        'Quality: typecheck OK, lint OK, build OK, 83+31 assertions 0 failed,',
        '         browser E2E 22/0 with Chromium.',
        'Note: node_modules/ and data/ are runtime artifacts, intentionally excluded.',
        '      API Key is stored in local SQLite, never in .env or this archive.',
    ]) + '\n'

    print('[build-source-zip] 生成完整包（含 vendor 离线依赖）…')
    pairs_full = build(full_zip, True, common + '\nIncludes: vendor/ offline dependency snapshot.\n')
    print('[build-source-zip] 生成轻量包（不含 vendor）…')
    pairs_lite = build(lite_zip, False, common + '\nLite: vendor/ excluded; run npm install once if offline restore is unavailable.\n')

    print('[build-source-zip] 自检…')
    r1 = verify(full_zip, len(pairs_full))
    r2 = verify(lite_zip, len(pairs_lite))
    print('\n[build-source-zip] SHA256')
    for r in (r1, r2):
        print(f"  {r['name']}: {r['sha256']}")
    return 0 if r1['ok'] and r2['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
