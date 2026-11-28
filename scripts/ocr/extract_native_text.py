#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""PDF 原生文本层兜底（供 packages/core/src/ingest/parse.ts 调用）。

为什么需要它：pdfjs / unpdf 解不了中文 CID 字体时（缺 CMap），`extractText` 会返回
**每页 0 字符**，而 PyMuPDF 能完整读出同一个文件。实测 2027 王道《操作系统》
371 页 / 44.6 万字：pdfjs 读成 0，PyMuPDF 全读得出来。项目据此把整本判成
「371 页全是扫描图」，会误导用户去跑 371 页视觉 OCR —— 那既慢又没必要。

⚠️ 这个侧车只负责「取回文本层」，**不负责洗干净**。取回来的文本仍带页眉页码、
表格列碎片、乱码目录，不能直接用于导入。按 R59 的约定，导入前必须先跑
`scripts/vision-clean.ts` 洗成 .clean.md。这条限制由 TS 侧写进 warnings。

合约（只被 TS 侧读）：stdout 只输出一个 JSON；日志走 stderr。
{
  "engine": "pymupdf/1.28.2",
  "pdf": "D:/x.pdf",
  "total_pages": 371,
  "total_chars": 446000,
  "pages": [{"page": 1, "text": "..."}, ...],
  "ms": 1234
}

用法：
  python extract_native_text.py --pdf "D:/x.pdf" [--pages 1-10]
"""

from __future__ import annotations

import argparse
import json
import sys
import time


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def parse_pages(spec: str | None, total: int) -> list[int]:
    if not spec:
        return list(range(1, total + 1))
    out: list[int] = []
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            a, _, b = part.partition("-")
            out.extend(range(int(a), int(b) + 1))
        else:
            out.append(int(part))
    seen: set[int] = set()
    return [p for p in out if 1 <= p <= total and not (p in seen or seen.add(p))]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pdf", required=True)
    ap.add_argument("--pages", default=None)
    args = ap.parse_args()

    t0 = time.time()
    try:
        import pymupdf
    except Exception:
        try:
            import fitz as pymupdf  # type: ignore
        except Exception as exc:
            print(json.dumps({"error": f"没有 PyMuPDF：{exc}"}, ensure_ascii=False))
            return 1

    try:
        doc = pymupdf.open(args.pdf)
    except Exception as exc:
        print(json.dumps({"error": f"打不开 PDF：{exc}"}, ensure_ascii=False))
        return 1

    total = doc.page_count
    targets = parse_pages(args.pages, total)
    pages: list[dict] = []
    for pno in targets:
        try:
            text = doc[pno - 1].get_text()
        except Exception as exc:
            log(f"page {pno}: get_text 失败：{exc}")
            text = ""
        pages.append({"page": pno, "text": text})

    out = {
        "engine": f"pymupdf/{getattr(pymupdf, '__version__', '?')}",
        "pdf": args.pdf,
        "total_pages": total,
        "total_chars": sum(len(p["text"]) for p in pages),
        "pages": pages,
        "ms": int((time.time() - t0) * 1000),
    }
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
