#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""按视觉模型给出的 0–1000 归一化 bbox，从已渲染的页面 PNG 裁出插图（B 方案）。

为什么不从 PDF 重渲染：模型看到的**就是这张渲染图**，bbox 也是相对它的，
按同一张图裁能保证「模型框的」和「裁出来的」逐像素一致；也省掉二次渲染。
PNG 分辨率由清洗时的 --dpi 决定（默认 200），教材插图足够清晰。

合约（只被 TS 侧读）：stdout 只输出一个 JSON；日志走 stderr。
输入 spec：
{
  "out_dir": "D:/.../assets",
  "pages": [
    {"page": 60, "png": "D:/.../p0060.png",
     "figs": [{"no": "2.7", "bbox": [150, 412, 845, 605], "caption": "图 2.7 多线程模型"}]}
  ]
}
输出：
{
  "figures": [{"page": 60, "no": "2.7", "png": "D:/.../fig-xxxx.png",
               "width": 1150, "height": 445, "bytes": 193233, "bbox": [...]}],
  "problems": ["第 60 页图 2.7 bbox 非法…"]
}
用法：python crop_figures.py --spec <spec.json>
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import traceback


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def valid_bbox(b) -> bool:
    if not isinstance(b, list) or len(b) != 4:
        return False
    if any(not isinstance(v, (int, float)) or isinstance(v, bool) for v in b):
        return False
    x1, y1, x2, y2 = b
    if min(x1, y1, x2, y2) < 0 or max(x1, y1, x2, y2) > 1000:
        return False
    # 太小的框几乎肯定是模型把某个小图标/标号当成了图
    return (x2 - x1) >= 20 and (y2 - y1) >= 20


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--spec", required=True, help="TS 侧写好的 spec.json 路径")
    args = ap.parse_args()

    try:
        from PIL import Image
    except Exception as exc:
        print(json.dumps({"error": f"没有 Pillow：{exc}"}, ensure_ascii=False))
        return 1

    try:
        with open(args.spec, "r", encoding="utf-8") as f:
            spec = json.load(f)
    except Exception as exc:
        print(json.dumps({"error": f"读不到 spec：{exc}"}, ensure_ascii=False))
        return 1

    out_dir = spec.get("out_dir") or ""
    try:
        os.makedirs(out_dir, exist_ok=True)
    except Exception as exc:
        print(json.dumps({"error": f"建不出输出目录：{exc}"}, ensure_ascii=False))
        return 1

    figures: list[dict] = []
    problems: list[str] = []
    for pg in spec.get("pages", []):
        pno = pg.get("page")
        png = pg.get("png") or ""
        if not os.path.exists(png):
            problems.append(f"第 {pno} 页的渲染 PNG 不存在：{png}")
            continue
        try:
            im = Image.open(png).convert("RGB")
        except Exception as exc:
            problems.append(f"第 {pno} 页的 PNG 打不开：{exc}")
            continue
        W, H = im.size
        for idx, fig in enumerate(pg.get("figs", []), start=1):
            no = str(fig.get("no") or idx)
            b = fig.get("bbox")
            if not valid_bbox(b):
                problems.append(f"第 {pno} 页图 {no} 的 bbox 非法（{b}），已跳过")
                continue
            x1 = int(round(b[0] / 1000 * W))
            y1 = int(round(b[1] / 1000 * H))
            x2 = int(round(b[2] / 1000 * W))
            y2 = int(round(b[3] / 1000 * H))
            box = (max(0, x1), max(0, y1), min(W, x2), min(H, y2))
            if box[2] <= box[0] or box[3] <= box[1]:
                problems.append(f"第 {pno} 页图 {no} 换算后是空框 {box}，已跳过")
                continue
            digest = hashlib.sha1(
                f"{pno}|{no}|{b}|{W}x{H}".encode("utf-8")
            ).hexdigest()[:12]
            out = os.path.join(out_dir, f"fig-{digest}.png")
            try:
                crop = im.crop(box)
                if not os.path.exists(out):
                    crop.save(out)
                figures.append({
                    "page": pno,
                    "no": no,
                    "caption": str(fig.get("caption") or ""),
                    "bbox": b,
                    "png": out,
                    "width": crop.width,
                    "height": crop.height,
                    "bytes": os.path.getsize(out),
                })
            except Exception as exc:
                problems.append(f"第 {pno} 页图 {no} 裁图失败：{exc}")

    print(json.dumps({"figures": figures, "problems": problems}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        traceback.print_exc()
        sys.exit(1)
