#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""扫描版 PDF → 逐页文本（OCR 侧车，供 packages/core/src/ingest/ocr.ts 调用）。

为什么是 Python 而不是纯 JS：
  · 目标 PDF 是 JPEG2000 整页扫描图，仓内 pdfjs(unpdf) 解不开
    （JpxError: OpenJPEG failed to initialize），Pillow 带 jpg_2000 能解；
  · RapidOCR(onnxruntime) 自带中英文 det/rec 模型，离线、免费、CPU 可跑，
    JS 侧 tesseract.js 的中文识别质量在 150dpi 扫描书上不可用。

合约（只被 TS 侧读，不要随手改字段）：
  stdout 只输出**一个** JSON 对象；日志一律走 stderr。
  {
    "engine": "rapidocr-onnxruntime/1.2.3",
    "image_scale": 2.0,
    "pages": [{"page": 1, "text": "...", "lines": 42, "conf": 0.93,
               "chars": 700, "ms": 1234, "images": 1, "warnings": []}],
    "pages_done": 3, "pages_failed": 0, "ms": 4567
  }
  失败页不抛错：text 为空 + warnings 里写清原因（页面级失败不该让整篇失败）。

用法：
  python ocr_pdf.py --pdf "D:/x.pdf" [--pages 1-10,15] [--scale 2.0] [--min-conf 0.5]
"""

from __future__ import annotations

import argparse
import io
import json
import sys
import time
import traceback
from typing import Any, Iterable

# 目标页长边小于此值就放大：RapidOCR 的 det 模型在 1237px 宽的书页上
# 小五号字只有 ~14px，放大 2 倍后召回明显更稳（实测页内行数 31 → 34）。
MIN_LONG_SIDE = 2200
MAX_SCALE = 2.5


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
            lo, hi = int(a), int(b)
            out.extend(range(lo, hi + 1))
        else:
            out.append(int(part))
    seen: set[int] = set()
    uniq = [p for p in out if 1 <= p <= total and not (p in seen or seen.add(p))]
    return uniq


def page_images(page: Any) -> list[Any]:
    """取页内嵌位图（PIL Image 列表）。取不到就返回空，不抛。"""
    imgs: list[Any] = []
    try:
        for f in page.images:
            try:
                imgs.append(f.image)
            except Exception as exc:  # 单张解不开不影响同页其它张
                log(f"    image decode failed: {exc}")
    except Exception as exc:
        log(f"    page.images failed: {exc}")
    # pypdf 的 images 迭代顺序是资源字典序，与视觉位置无关；整页扫描件每页只有 1 张，
    # 多张时按「面积降序」取大的在前，避免把装饰条当成正文。
    imgs.sort(key=lambda im: im.width * im.height, reverse=True)
    return imgs


def to_rgb(im: Any) -> Any:
    """统一成 RGB。JP2 解出来可能是 CMYK / 灰度 / 1-bit。"""
    from PIL import Image

    if im.mode in ("RGB", "L"):
        return im.convert("RGB")
    if im.mode == "1":
        return im.convert("L").convert("RGB")
    try:
        return im.convert("RGB")
    except Exception:
        return im


def scale_image(im: Any, want: float) -> tuple[Any, float]:
    """长边不足 MIN_LONG_SIDE 时放大，返回 (图, 实际倍数)。"""
    from PIL import Image

    long_side = max(im.width, im.height)
    factor = 1.0
    if long_side < MIN_LONG_SIDE:
        factor = min(MAX_SCALE, max(want, MIN_LONG_SIDE / long_side))
    if factor > 1.01:
        im = im.resize(
            (int(im.width * factor), int(im.height * factor)), Image.LANCZOS
        )
    return im, round(factor, 2)


def group_lines(items: Iterable[tuple[list[list[float]], str, float]]) -> list[str]:
    """把检测框按阅读顺序排成行。

    RapidOCR 的检测框基本是「一行一个框」，但倾斜扫描会出现同一行被切成两段。
    判据：两框的垂直中心差 < 较高框高度的一半 → 同一行，按 x 合并。
    """
    boxes = []
    for box, text, conf in items:
        ys = [p[1] for p in box]
        xs = [p[0] for p in box]
        boxes.append(
            {
                "text": text,
                "conf": conf,
                "x": min(xs),
                "y": (min(ys) + max(ys)) / 2,
                "h": max(ys) - min(ys),
            }
        )
    boxes.sort(key=lambda b: (b["y"], b["x"]))
    lines: list[dict[str, Any]] = []
    for b in boxes:
        last = lines[-1] if lines else None
        if last and abs(b["y"] - last["y"]) < max(4.0, min(b["h"], last["h"]) * 0.5):
            last["parts"].append(b)
            last["y"] = (last["y"] + b["y"]) / 2
        else:
            lines.append({"y": b["y"], "h": b["h"], "parts": [b]})
    out: list[str] = []
    for ln in lines:
        parts = sorted(ln["parts"], key=lambda p: p["x"])
        out.append("".join(p["text"] for p in parts))
    return out


def ocr_one_page(engine: Any, page: Any, page_no: int, scale: float, min_conf: float) -> dict:
    t0 = time.time()
    result: dict[str, Any] = {
        "page": page_no,
        "text": "",
        "lines": 0,
        "conf": 0.0,
        "chars": 0,
        "ms": 0,
        "images": 0,
        "warnings": [],
    }
    imgs = page_images(page)
    result["images"] = len(imgs)
    if not imgs:
        result["warnings"].append("页内没有可解码的位图（可能是矢量页或解码器缺失）")
        result["ms"] = int((time.time() - t0) * 1000)
        return result

    chunks: list[str] = []
    confs: list[float] = []
    low = 0
    for idx, raw in enumerate(imgs):
        im = to_rgb(raw)
        im, factor = scale_image(im, scale)
        try:
            # RapidOCR 只吃 str/bytes/Path/ndarray，PIL.Image 会直接抛错。
            # 转 BGR 是为了对齐它内部 cv2.imread 的口径（黑白文字下 RGB/BGR 差别不大，
            # 但接了图像预处理后颜色顺序会影响二值化，别省这一步）。
            import cv2
            import numpy as np

            arr = cv2.cvtColor(np.array(im), cv2.COLOR_RGB2BGR)
            res, _elapse = engine(arr)
        except Exception as exc:
            result["warnings"].append(f"第 {idx + 1} 张图 OCR 抛错：{exc}")
            continue
        if not res:
            continue
        items = [(b, t, float(c)) for b, t, c in res]
        confs.extend(c for _, _, c in items)
        low += sum(1 for _, _, c in items if c < min_conf)
        lines = group_lines(items)
        if len(imgs) > 1:
            chunks.append(f"<!-- image {idx + 1} -->\n" + "\n".join(lines))
        else:
            chunks.append("\n".join(lines))

    text = "\n\n".join(c for c in chunks if c).strip()
    result["text"] = text
    result["lines"] = text.count("\n") + (1 if text else 0)
    result["chars"] = len(text)
    result["conf"] = round(sum(confs) / len(confs), 4) if confs else 0.0
    if low:
        result["warnings"].append(f"{low} 个文本框置信度低于 {min_conf}，可能有错字")
    if not text:
        result["warnings"].append("OCR 未识别出任何文字")
    result["ms"] = int((time.time() - t0) * 1000)
    return result


def page_cache_path(cache_dir: str, page_no: int) -> str:
    import os

    return os.path.join(cache_dir, f"p{page_no:04d}.json")


def read_page_cache(cache_dir: str, page_no: int) -> dict | None:
    """页级缓存：整本 318 页要跑半小时，中途中断必须能续，不能从第 1 页重来。"""
    import os

    try:
        with open(page_cache_path(cache_dir, page_no), encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) and "text" in d else None
    except Exception:
        return None


def write_page_cache(cache_dir: str, page_no: int, result: dict) -> None:
    import os

    try:
        os.makedirs(cache_dir, exist_ok=True)
        tmp = page_cache_path(cache_dir, page_no) + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False)
        os.replace(tmp, page_cache_path(cache_dir, page_no))
    except Exception as exc:
        log(f"    cache write failed p{page_no}: {exc}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pdf", required=True)
    ap.add_argument("--pages", default=None, help="1-based，如 1-10,15；省略=全部")
    ap.add_argument("--scale", type=float, default=2.0)
    ap.add_argument("--min-conf", type=float, default=0.5)
    ap.add_argument("--cache-dir", default=None, help="逐页结果缓存目录（可断点续跑）")
    ap.add_argument("--force", action="store_true", help="忽略页缓存")
    ap.add_argument("--list-only", action="store_true", help="只报页数与每页图片数，不跑 OCR")
    args = ap.parse_args()

    t_all = time.time()
    out: dict[str, Any] = {
        "engine": "none",
        "image_scale": args.scale,
        "pages": [],
        "pages_done": 0,
        "pages_failed": 0,
        "ms": 0,
    }

    try:
        from pypdf import PdfReader
    except Exception as exc:
        out["error"] = f"缺少 pypdf：{exc}"
        print(json.dumps(out, ensure_ascii=False))
        return 2

    try:
        reader = PdfReader(args.pdf)
        total = len(reader.pages)
    except Exception as exc:
        out["error"] = f"打不开 PDF：{exc}"
        print(json.dumps(out, ensure_ascii=False))
        return 2

    targets = parse_pages(args.pages, total)
    log(f"[ocr] {args.pdf} 共 {total} 页，本次处理 {len(targets)} 页")

    if args.list_only:
        for p in targets:
            page = reader.pages[p - 1]
            imgs = page_images(page)
            sizes = [f"{im.width}x{im.height}" for im in imgs[:2]]
            log(f"  p{p}: images={len(imgs)} {sizes}")
        out["ms"] = int((time.time() - t_all) * 1000)
        print(json.dumps(out, ensure_ascii=False))
        return 0

    try:
        import rapidocr_onnxruntime as ror

        engine = ror.RapidOCR()
        # 包不导出 __version__（1.2.3 实测没有），只能查元数据；查不到也不编版本号
        try:
            from importlib.metadata import version as _pkg_version

            _ver = _pkg_version("rapidocr-onnxruntime")
        except Exception:
            _ver = getattr(ror, "__version__", "unknown")
        out["engine"] = f"rapidocr-onnxruntime/{_ver}"
    except Exception as exc:
        out["error"] = f"OCR 引擎不可用：{exc}"
        print(json.dumps(out, ensure_ascii=False))
        return 2

    for p in targets:
        cached = None if args.force or not args.cache_dir else read_page_cache(args.cache_dir, p)
        if cached is not None:
            cached = dict(cached, cached=True)
            out["pages"].append(cached)
            if cached.get("chars"):
                out["pages_done"] += 1
            else:
                out["pages_failed"] += 1
            log(f"  p{p}: cache hit ({cached.get('chars', 0)} 字)")
            continue
        try:
            page = reader.pages[p - 1]
        except Exception as exc:
            out["pages"].append(
                {"page": p, "text": "", "lines": 0, "conf": 0.0, "chars": 0, "ms": 0,
                 "images": 0, "warnings": [f"取页失败：{exc}"]}
            )
            out["pages_failed"] += 1
            continue
        try:
            r = ocr_one_page(engine, page, p, args.scale, args.min_conf)
        except Exception:
            r = {"page": p, "text": "", "lines": 0, "conf": 0.0, "chars": 0, "ms": 0,
                 "images": 0, "warnings": [f"OCR 异常：{traceback.format_exc(limit=2)}"]}
        if r["chars"] == 0:
            out["pages_failed"] += 1
        else:
            out["pages_done"] += 1
        out["pages"].append(r)
        if args.cache_dir:
            write_page_cache(args.cache_dir, p, r)
        log(f"  p{p}: {r['chars']} 字 conf={r['conf']} {r['ms']}ms {r['warnings'] or ''}")

    out["ms"] = int((time.time() - t_all) * 1000)
    if out["pages_done"] == 0 and targets:
        out["error"] = "所有页都未识别出文字（检查是否扫描件 / 引擎是否可用）"
    print(json.dumps(out, ensure_ascii=False))
    return 0 if out["pages_done"] else 3


if __name__ == "__main__":
    sys.exit(main())
