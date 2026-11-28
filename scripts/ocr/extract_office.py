#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""预处理小流水线：把 .docx / .pptx 转成 Markdown 文本，供语料编目读取。

为什么要这一步：题目流水线的 L0 只认 PDF / MD / TXT，而真实资料夹里常混着课件与讲义。
直接让编目去「看不见」它们，等于全局视图缺了一块——模型规划卷组时根本不知道有这些材料。
转成 .md 落在**输出目录**，绝不动用户原文件；原 PDF 仍按原路径解析。

合约：stdout 只输出一个 JSON；日志走 stderr。
{
  "converted": [{"src":"...docx","out":"...md","kind":"docx","units":12,"chars":3456,"images":3,"warnings":[]}],
  "skipped": [{"src":"...","reason":"已存在"}],
  "problems": [],
  "ms": 412
}

用法：
  python extract_office.py --src "D:/资料" --out-dir "scripts/output/chuzhong-text" [--force]
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import traceback

SUPPORTED = {".docx", ".pptx"}


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def clean(text: str) -> str:
    # 去掉控制字符，但不合并换行（版式对切题有用）
    return "".join(c for c in (text or "") if c == "\n" or c == "\t" or ord(c) >= 32).rstrip()


def table_to_md(table) -> str:
    rows: list[list[str]] = []
    for row in table.rows:
        rows.append([clean(c.text).replace("|", "\\|").replace("\n", " ") for c in row.cells])
    if not rows:
        return ""
    width = max(len(r) for r in rows)
    out = ["| " + " | ".join(r + [""] * (width - len(r))) + " |" for r in rows]
    head = out[0]
    out.insert(1, "| " + " | ".join(["---"] * width) + " |")
    return "\n".join([head, out[1]] + out[2:])


def convert_docx(path: str) -> tuple[str, int, int, list[str]]:
    from docx import Document
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    doc = Document(path)
    parts: list[str] = []
    warnings: list[str] = []
    images = 0
    try:
        images = len(doc.inline_shapes)
    except Exception:
        pass

    # 按文档顺序遍历段落与表格（doc.element.body 的顺序才是真实版式）
    from docx.oxml.ns import qn

    body = doc.element.body
    for child in body.iterchildren():
        if child.tag == qn("w:p"):
            p = Paragraph(child, doc)
            t = clean(p.text)
            if not t:
                continue
            style = (p.style.name or "").lower() if p.style else ""
            if style.startswith("heading 1") or style == "title":
                parts.append(f"# {t}")
            elif style.startswith("heading 2"):
                parts.append(f"## {t}")
            elif style.startswith("heading"):
                parts.append(f"### {t}")
            else:
                parts.append(t)
        elif child.tag == qn("w:tbl"):
            tbl = Table(child, doc)
            md = table_to_md(tbl)
            if md:
                parts.append(md)

    if images:
        warnings.append(f"含 {images} 张内嵌图片，图片里的公式/文字未提取")
    text = "\n\n".join(parts).strip()
    return text, len(doc.paragraphs), images, warnings


def convert_pptx(path: str) -> tuple[str, int, int, list[str]]:
    from pptx import Presentation

    prs = Presentation(path)
    parts: list[str] = []
    warnings: list[str] = []
    images = 0
    for i, slide in enumerate(prs.slides, start=1):
        blocks: list[str] = []
        n_pic = 0
        for shape in slide.shapes:
            if shape.shape_type == 13 or shape.__class__.__name__ == "Picture":  # PICTURE
                n_pic += 1
                continue
            if getattr(shape, "has_text_frame", False):
                t = clean("\n".join(p.text for p in shape.text_frame.paragraphs))
                if t.strip():
                    blocks.append(t.strip())
            if getattr(shape, "has_table", False):
                md = table_to_md(shape.table)
                if md:
                    blocks.append(md)
        images += n_pic
        note = ""
        try:
            if slide.has_notes_slide:
                note = clean(slide.notes_slide.notes_text_frame.text)
        except Exception:
            pass
        parts.append(f"## 第 {i} 页（幻灯片）")
        if blocks:
            parts.append("\n\n".join(blocks))
        if note:
            parts.append(f"【备注】{note}")
        if n_pic:
            parts.append(f"<!-- 本页有 {n_pic} 张图片，图片中的文字未提取 -->")
        if not blocks and n_pic:
            warnings.append(f"第 {i} 页只有图片、没有文本，需视觉/OCR 才能读")
    if images:
        warnings.append(f"共 {images} 张图片，公式与图示以图片形式存在时无法转录")
    text = "\n\n".join(parts).strip()
    return text, len(prs.slides._sldIdLst), images, warnings


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, help="源资料目录（递归找 .docx/.pptx）")
    ap.add_argument("--out-dir", required=True, help="Markdown 输出目录")
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()

    t0 = time.time()
    converted: list[dict] = []
    skipped: list[dict] = []
    problems: list[str] = []

    if not os.path.isdir(args.src):
        print(json.dumps({"error": f"目录不存在：{args.src}"}, ensure_ascii=False))
        return 1

    sources: list[str] = []
    for root, _dirs, files in os.walk(args.src):
        for name in files:
            if os.path.splitext(name)[1].lower() in SUPPORTED:
                sources.append(os.path.join(root, name))
    sources.sort()

    os.makedirs(args.out_dir, exist_ok=True)
    for src in sources:
        ext = os.path.splitext(src)[1].lower()
        # 用相对路径拼输出名，避免不同子目录里的同名文件互相覆盖
        rel = os.path.relpath(src, args.src)
        # 输出名保留原扩展名（xxx.pptx.md）：编目时才能知道这份文本来自课件还是讲义，
        # 讲解材料和试卷在下游要走完全不同的链路。
        out = os.path.join(args.out_dir, os.path.splitext(rel)[0] + ext + ".md")
        if os.path.exists(out) and not args.force:
            skipped.append({"src": src, "reason": "已存在（加 --force 覆盖）"})
            continue
        try:
            if ext == ".docx":
                text, units, images, warns = convert_docx(src)
            else:
                text, units, images, warns = convert_pptx(src)
            os.makedirs(os.path.dirname(out), exist_ok=True)
            with open(out, "w", encoding="utf-8", newline="\n") as f:
                f.write(f"<!-- 来源：{os.path.basename(src)}，由 extract_office.py 自动转写 -->\n\n")
                f.write(text + "\n")
            converted.append(
                {
                    "src": src,
                    "out": out,
                    "kind": ext.lstrip("."),
                    "units": units,
                    "chars": len(text),
                    "images": images,
                    "warnings": warns,
                }
            )
        except Exception as exc:
            problems.append(f"{os.path.basename(src)} 转写失败：{exc}")
            log(traceback.format_exc())

    print(
        json.dumps(
            {
                "converted": converted,
                "skipped": skipped,
                "problems": problems,
                "ms": int((time.time() - t0) * 1000),
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
