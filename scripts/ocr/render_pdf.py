#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""PDF 页面 → PNG（视觉解析侧车，供 packages/core/src/ingest/vision-ocr.ts 调用）。

为什么要单独的渲染侧车：
  · 视觉模型要的是「页面图片」，而 pdfjs(unpdf) 在 Node 里没有 canvas，画不出来；
  · PyMuPDF(MuPDF) 渲染同样的页面，200dpi 下 0.2s/页，且对损坏的文本层免疫
    （它画的是字形，不依赖 PDF 里那张坏掉的 ToUnicode 表）。

合约（只被 TS 侧读）：
  stdout 只输出**一个** JSON 对象；日志一律走 stderr。
  {
    "engine": "pymupdf/1.28.2",
    "dpi": 200,
    "pages": [{"page": 1, "path": "D:/…/p0001.png", "width": 1654, "height": 2339, "bytes": 201728}],
    "ms": 620
  }

用法：
  python render_pdf.py --pdf "D:/x.pdf" --out-dir .cache/vision/abc [--pages 1-10,15] [--dpi 200] [--force]
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import traceback


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def parse_pages(spec: str | None, total: int) -> list[int]:
    """'1-10,15' → [1..10, 15]（1-based，越界丢弃）。None → 全部。"""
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
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--pages", default=None)
    ap.add_argument("--dpi", type=int, default=200)
    ap.add_argument("--force", action="store_true", help="已存在的 PNG 也重画")
    args = ap.parse_args()

    t0 = time.time()
    try:
        import pymupdf  # PyMuPDF ≥1.24 的新模块名；老版本叫 fitz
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
    if not targets:
        print(json.dumps({"error": f"页选择器 {args.pages!r} 在 {total} 页里没有命中"}, ensure_ascii=False))
        return 1

    os.makedirs(args.out_dir, exist_ok=True)
    pages: list[dict] = []
    for pno in targets:
        path = os.path.join(args.out_dir, f"p{pno:04d}.png")
        if os.path.exists(path) and not args.force:
            pages.append({"page": pno, "path": path, "cached": True, "bytes": os.path.getsize(path)})
            continue
        try:
            pix = doc[pno - 1].get_pixmap(dpi=args.dpi)
            pix.save(path)
            pages.append({"page": pno, "path": path, "width": pix.width, "height": pix.height, "bytes": os.path.getsize(path)})
        except Exception as exc:
            # 单页画不出来不拖垮整篇：记 failed，由 TS 侧留 warning
            log(f"page {pno} render failed: {exc}")
            pages.append({"page": pno, "path": "", "error": str(exc)})

    out = {
        "engine": f"pymupdf/{getattr(pymupdf, '__version__', '?')}",
        "dpi": args.dpi,
        "total_pages": total,
        "pages": pages,
        "ms": int((time.time() - t0) * 1000),
    }
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        traceback.print_exc()
        print(json.dumps({"error": "render_pdf 未捕获异常，见 stderr"}, ensure_ascii=False))
        sys.exit(1)
