#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""check_refs.py · LXP 文献库与碎片笔记系统设计文档的编号/引用/切片校验。

用法（在 design/设计实践/lxpsystem 下）：
    python -I _tools/check_refs.py

查什么：
  1. 每类编号在它的定义表里只出现一次（无重复）。
  2. 全文档引用到的编号都有定义（排除 _archive）。
  3. 每个步骤/异常/治理/接口/数据产品/模块/规程行都在 3-切片.md 的切片表里。
  4. 依赖清单表的端点都是 S/M/I 且存在；类在五个合法名内；凭据非空。
  5. 先后表的 rank 是 1..N 的排列；切片号都在切片主表里。
  6. 数据产品对应表、异常/治理/规程表结构、生命周期覆盖、接口表结构。

T/K/F 三类编号的定义文件按片登记（DEF_FILES）：每加一片，把它的 6-验收测试清单、
1-任务清单、4-异常迁移 加进对应列表。定义文件里的表格，第一列恰好是该编号的行算一处定义；
同一文件里别的表格不要再以同类编号开头，否则报「重复定义」。

不查语义：一行写得对不对、机制能不能真的守住，仍要人读。退出码非 0 即失败。
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding='utf-8')
except Exception:
    pass

ROOT = Path(__file__).resolve().parent.parent
MD = sorted(p for p in ROOT.rglob('*.md') if '_archive' not in p.parts)

PREFIXES = ['GL', 'E', 'C', 'P', 'DP', 'MT', 'S', 'M', 'I', 'L', 'X', 'G', 'T', 'K', 'F', 'D']
RE_ID = {p: re.compile(rf'(?<![A-Za-z0-9_]){re.escape(p)}-(\d{{2,}})(?!\d)') for p in PREFIXES if p not in ('S', 'M')}
RE_ID['S'] = re.compile(r'(?<![A-Za-z0-9_])S(\d{2})(?!\d)')
RE_ID['M'] = re.compile(r'(?<![A-Za-z0-9_])M(\d{2})(?!\d)')

DEF_FILES = {
    'GL': ['1-起点-事实与边界.md'],
    'E': ['1-起点-事实与边界.md'],
    'C': ['1-起点-事实与边界.md'],
    'P': ['2-枚举/1-目的.md'],
    'DP': ['2-枚举/1-目的.md'],
    'MT': ['2-枚举/1-目的.md'],
    'S': ['2-枚举/2-执行.md'],
    'M': ['2-枚举/3-模块.md'],
    'I': ['2-枚举/3-模块.md'],
    'L': ['2-枚举/4-时间.md'],
    'X': ['2-枚举/5-事故空间.md'],
    'G': ['2-枚举/6-熵.md'],
    'T': ['5-契约/切片1-文献库与PDF阅读/6-验收测试清单.md',
          '5-契约/切片2-便利贴画布与关系/6-验收测试清单.md',
          '5-契约/切片5-双窗口阅读与画布联动/6-验收测试清单.md',
          '5-契约/切片6-AI协作笔记与提问/6-验收测试清单.md',
          '5-契约/切片3-文献管理增强/6-验收测试清单.md',
          '5-契约/切片4-迁移与长期运行/6-验收测试清单.md',
          '5-契约/切片7-阅读入口独立缩放与联通高亮/6-验收测试清单.md',
          '5-契约/切片8-多区域锚点与笔记规范排版/6-验收测试清单.md',
          '5-契约/切片9-阅读器窗口复用与订阅额度面板/6-验收测试清单.md',
          '5-契约/切片10-额度面板二期/6-验收测试清单.md',
          '5-契约/切片11-PDF页文本真实提取与422纠偏/6-验收测试清单.md',
          '5-契约/切片12-概念笔记标记联动与公式划词/6-验收测试清单.md'],
    'K': ['6-构建/切片1-文献库与PDF阅读/1-任务清单.md',
          '6-构建/切片2-便利贴画布与关系/1-任务清单.md',
          '6-构建/切片5-双窗口阅读与画布联动/1-任务清单.md',
          '6-构建/切片6-AI协作笔记与提问/1-任务清单.md',
          '6-构建/切片3-文献管理增强/1-任务清单.md',
          '6-构建/切片4-迁移与长期运行/1-任务清单.md',
          '6-构建/切片7-阅读入口独立缩放与联通高亮/1-任务清单.md',
          '6-构建/切片8-多区域锚点与笔记规范排版/1-任务清单.md',
          '6-构建/切片9-阅读器窗口复用与订阅额度面板/1-任务清单.md',
          '6-构建/切片10-额度面板二期/1-任务清单.md',
          '6-构建/切片11-PDF页文本真实提取与422纠偏/1-任务清单.md',
          '6-构建/切片12-概念笔记标记联动与公式划词/1-任务清单.md'],
    'F': ['5-契约/切片1-文献库与PDF阅读/4-异常迁移.md',
          '5-契约/切片2-便利贴画布与关系/4-异常迁移.md',
          '5-契约/切片5-双窗口阅读与画布联动/4-异常迁移.md',
          '5-契约/切片6-AI协作笔记与提问/4-异常迁移.md',
          '5-契约/切片3-文献管理增强/4-异常迁移.md',
          '5-契约/切片4-迁移与长期运行/4-异常迁移.md',
          '5-契约/切片7-阅读入口独立缩放与联通高亮/4-异常迁移.md',
          '5-契约/切片8-多区域锚点与笔记规范排版/4-异常迁移.md',
          '5-契约/切片9-阅读器窗口复用与订阅额度面板/4-异常迁移.md',
          '5-契约/切片10-额度面板二期/4-异常迁移.md',
          '5-契约/切片11-PDF页文本真实提取与422纠偏/4-异常迁移.md',
          '5-契约/切片12-概念笔记标记联动与公式划词/4-异常迁移.md'],
    'D': ['0A-裁决记录.md'],
}

errors: list[str] = []
notes: list[str] = []


def read(path: Path) -> str:
    return path.read_text(encoding='utf-8')


def def_id_from_line(prefix: str, line: str) -> str | None:
    s = line.strip()
    if not s.startswith('|'):
        return None
    cell = s.split('|')[1].strip()
    if prefix in ('S', 'M'):
        m = re.fullmatch(rf'{prefix}(\d{{2,}})', cell)
    else:
        m = re.fullmatch(rf'{re.escape(prefix)}-(\d{{2,}})', cell)
    return cell if m else None


def collect_defs() -> dict[str, set[str]]:
    defs: dict[str, set[str]] = {p: set() for p in PREFIXES}
    for prefix, files in DEF_FILES.items():
        for rel in files:
            path = ROOT / rel
            if not path.exists():
                errors.append(f'定义文件不存在: {rel}')
                continue
            for line in read(path).splitlines():
                did = def_id_from_line(prefix, line)
                if did:
                    if did in defs[prefix]:
                        errors.append(f'{prefix} 编号重复定义: {did} ({rel})')
                    defs[prefix].add(did)
    return defs


def collect_slice_rows() -> dict[str, dict[str, str]]:
    path = ROOT / '3-切片.md'
    text = read(path)
    rows: dict[str, dict[str, str]] = {p: {} for p in ['S', 'X', 'G', 'I', 'DP', 'M', 'L']}
    for line in text.splitlines():
        s = line.strip()
        if not s.startswith('|'):
            continue
        cells = [c.strip() for c in s.strip('|').split('|')]
        if len(cells) != 2:
            continue
        key, val = cells
        for p in rows:
            pat = rf'{p}\d{{2}}' if p in ('S', 'M') else rf'{p}-\d{{2}}'
            if re.fullmatch(pat, key):
                rows[p][key] = val
                break
    return rows


def cells_of(line: str) -> list[str]:
    return [c.strip() for c in line.strip().strip('|').split('|')]


def ids_in(text: str) -> list[str]:
    out = []
    for pref, rx in RE_ID.items():
        for m in rx.finditer(text):
            num = m.group(1)
            out.append(f'{pref}-{num}' if pref not in ('S', 'M') else f'{pref}{num}')
    return out


def main() -> int:
    defs = collect_defs()

    for p in PREFIXES:
        notes.append(f'{p}: {len(defs[p])} 个定义')

    # 引用检查
    for path in MD:
        text = read(path)
        for p, rx in RE_ID.items():
            for m in rx.finditer(text):
                num = m.group(1)
                did = f'{p}-{num}' if p not in ('S', 'M') else f'{p}{num}'
                if did not in defs[p]:
                    errors.append(f'引用未定义: {did} @ {path.relative_to(ROOT)}')

    # 切片覆盖
    slice_rows = collect_slice_rows()
    for p in ['S', 'X', 'G', 'I', 'DP', 'M', 'L']:
        missing = sorted(defs[p] - set(slice_rows[p]))
        if missing:
            errors.append(f'切片表缺行 {p}: {", ".join(missing)}')
        extra = sorted(set(slice_rows[p]) - defs[p])
        if extra:
            errors.append(f'切片表多行 {p}: {", ".join(extra)}')

    # 切片主表与先后表
    slice_text = read(ROOT / '3-切片.md')
    main_slices: set[int] = set()
    for line in slice_text.splitlines():
        m = re.match(r'^\|\s*(\d+)\s+[^|]+\|', line)
        if m:
            main_slices.add(int(m.group(1)))
    if not main_slices:
        errors.append('切片主表没有解析到片号')
    for p, rows in slice_rows.items():
        for key, val in rows.items():
            if val.strip() in ('—', '-'):
                continue
            for num in re.findall(r'\d+', val):
                if int(num) not in main_slices:
                    errors.append(f'切片号不在主表: {key} -> {num}')

    ranks: list[int] = []
    for line in slice_text.splitlines():
        m = re.match(r'^\|\s*(\d+)\s*\|\s*(\d+)\s*\|', line)
        if m:
            ranks.append(int(m.group(2)))
    if ranks:
        if sorted(ranks) != list(range(1, len(ranks) + 1)):
            errors.append(f'先后表 rank 不是 1..N 的排列: {ranks}')
    else:
        errors.append('先后表没有解析到 rank')

    # 依赖清单
    dep_path = ROOT / '依赖清单表.md'
    if dep_path.exists():
        allowed_cats = {'数据产品', '数据依赖', '控制', '负责模块', '接口'}
        count = 0
        for line in read(dep_path).splitlines():
            s = line.strip()
            if not s.startswith('|'):
                continue
            cs = [c.strip() for c in s.strip('|').split('|')]
            if len(cs) != 4 or cs[0] in ('前置行 a', '---'):
                continue
            a, b, cat, ev = cs
            if a.startswith('—'):
                continue
            count += 1
            if cat not in allowed_cats:
                errors.append(f'依赖清单类非法: {cat} @ {a}->{b}')
            for endpoint in (a, b):
                m = re.fullmatch(r'([SM])(\d{2})', endpoint)
                n = re.fullmatch(r'I-(\d{2})', endpoint)
                if m:
                    did = f'{m.group(1)}{m.group(2)}'
                    if did not in defs[m.group(1)]:
                        errors.append(f'依赖清单端点不存在: {endpoint}')
                elif n:
                    did = f'I-{n.group(1)}'
                    if did not in defs['I']:
                        errors.append(f'依赖清单端点不存在: {endpoint}')
                else:
                    errors.append(f'依赖清单端点不是 S/M/I: {endpoint}')
            if not ev:
                errors.append(f'依赖清单凭据为空: {a}->{b}')
        notes.append(f'依赖清单: {count} 条关系')
    else:
        errors.append('依赖清单表不存在')

    # DP 对应表
    exec_path = ROOT / '2-枚举/2-执行.md'
    if exec_path.exists():
        seen_dp = set()
        for line in read(exec_path).splitlines():
            if not line.strip().startswith('| DP-'):
                continue
            cs = cells_of(line)
            if len(cs) < 3:
                errors.append(f'DP 对应表列不足: {cs[:1]}')
                continue
            dp, prod, cons = cs[0], cs[1], cs[2]
            seen_dp.add(dp)
            if not prod or not cons:
                errors.append(f'DP 缺生产/消费: {dp}')
        missing = sorted(defs['DP'] - seen_dp)
        if missing:
            errors.append(f'DP 对应表缺: {", ".join(missing)}')

    # 异常表
    x_path = ROOT / '2-枚举/5-事故空间.md'
    if x_path.exists():
        seen_x = set()
        for line in read(x_path).splitlines():
            if not line.strip().startswith('| X-'):
                continue
            cs = cells_of(line)
            if len(cs) < 8:
                errors.append(f'X 行列不足: {cs[:1]}')
                continue
            seen_x.add(cs[0])
            assoc = cs[1]
            if not ids_in(assoc):
                errors.append(f'X 行没有关联行: {cs[0]}')
            for i in range(2, 8):
                if not cs[i]:
                    errors.append(f'X 行第 {i+1} 列为空: {cs[0]}')
            for did in ids_in(assoc):
                pref = 'S' if did.startswith('S') and did[1:].isdigit() else ('M' if did.startswith('M') and did[1:].isdigit() else did.split('-')[0])
                if pref in defs and did not in defs[pref]:
                    errors.append(f'X 关联行未定义: {cs[0]} -> {did}')
        missing = sorted(defs['X'] - seen_x)
        if missing:
            errors.append(f'异常表缺: {", ".join(missing)}')

    # 治理表
    g_path = ROOT / '2-枚举/6-熵.md'
    if g_path.exists():
        seen_g = set()
        for line in read(g_path).splitlines():
            if not line.strip().startswith('| G-'):
                continue
            cs = cells_of(line)
            if len(cs) < 8:
                errors.append(f'G 行列不足: {cs[:1]}')
                continue
            seen_g.add(cs[0])
            assoc = cs[1]
            if not ids_in(assoc):
                errors.append(f'G 行没有关联行: {cs[0]}')
            for i in range(2, 8):
                if not cs[i]:
                    errors.append(f'G 行第 {i+1} 列为空: {cs[0]}')
        missing = sorted(defs['G'] - seen_g)
        if missing:
            errors.append(f'治理表缺: {", ".join(missing)}')

    # 生命周期
    l_path = ROOT / '2-枚举/4-时间.md'
    if l_path.exists():
        seen_l = set()
        stages = {'开发', '安装与初始化', '日常阅读', '笔记维护', '升级与迁移', '备份与恢复', '归档/导出'}
        roles = {'读者', 'ZCODE', '维护员', '数据复用者'}
        cover = set()
        for line in read(l_path).splitlines():
            if not line.strip().startswith('| L-'):
                continue
            cs = cells_of(line)
            if len(cs) < 8:
                errors.append(f'L 行列不足: {cs[:1]}')
                continue
            seen_l.add(cs[0])
            cover.add((cs[1], cs[2]))
            for i in range(3, 8):
                if not cs[i]:
                    errors.append(f'L 行第 {i+1} 列为空: {cs[0]}')
        missing = sorted(defs['L'] - seen_l)
        if missing:
            errors.append(f'生命周期表缺: {", ".join(missing)}')
        for st in stages:
            for ro in roles:
                if (st, ro) not in cover:
                    errors.append(f'生命周期格子未覆盖: {st} × {ro}')

    # 接口表
    i_path = ROOT / '2-枚举/3-模块.md'
    if i_path.exists():
        seen_i = set()
        for line in read(i_path).splitlines():
            if not line.strip().startswith('| I-'):
                continue
            cs = cells_of(line)
            if len(cs) < 6:
                errors.append(f'I 行列不足: {cs[:1]}')
                continue
            seen_i.add(cs[0])
            for i in range(1, 6):
                if not cs[i]:
                    errors.append(f'I 行第 {i+1} 列为空: {cs[0]}')
        missing = sorted(defs['I'] - seen_i)
        if missing:
            errors.append(f'接口表缺: {", ".join(missing)}')

    # 输出
    for n in notes:
        print('  - ' + n)
    if errors:
        print(f'\n[FAIL] {len(errors)} 个问题：')
        for e in errors:
            print('  - ' + e)
        return 1
    print('\n[OK] 编号、引用、切片、依赖清单、先后表、表结构全部通过')
    return 0


if __name__ == '__main__':
    sys.exit(main())
