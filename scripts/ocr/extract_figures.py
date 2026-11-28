#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""PDF 页面 → 插图区域 + 裁切好的 PNG（配图侧车，供 packages/core/src/ingest/figures.ts 调用）。

为什么不能「直接抽内嵌图片」：实测这 70 份竞赛卷，`get_image_info()` 几乎全空——
数字原生卷的图是**纯矢量绘制**（几百个 path 拼出来的三棱锥），扫描件则是整页图条带。
所以正确做法是「先定区域，再按区域重渲染」：区域由矢量绘图对象聚簇得到，图由
`get_pixmap(clip=…)` 按坐标重画——矢量图这样画出来是清晰的，不受原分辨率限制。

合约（只被 TS 侧读）：stdout 只输出一个 JSON；日志走 stderr。
{
  "engine": "pymupdf/1.28.2",
  "pdf": "D:/x.pdf",
  "pages": [
    {"page": 2, "regions": [
      {"bbox": [220.1, 96.0, 411.3, 250.4], "kind": "vector", "png": "D:/…/p0002_r1.png",
       "width": 585, "height": 471, "area_ratio": 0.028, "items": 63,
       "text_above": "17. 设三棱锥…", "text_below": "解："}
    ]}
  ],
  "ms": 412
}

用法：
  python extract_figures.py --pdf "D:/x.pdf" --out-dir .cache/figures/abc [--pages 1-10] [--dpi 220]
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


class DSU:
    def __init__(self, n: int) -> None:
        self.p = list(range(n))

    def find(self, x: int) -> int:
        while self.p[x] != x:
            self.p[x] = self.p[self.p[x]]
            x = self.p[x]
        return x

    def union(self, a: int, b: int) -> None:
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.p[rb] = ra


def close(a, b, gap: float) -> bool:
    """两个矩形（含 gap 外扩）是否相交。"""
    return not (
        a[2] + gap < b[0] or b[2] + gap < a[0] or a[3] + gap < b[1] or b[3] + gap < a[1]
    )


def union_box(a, b):
    return [min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])]


def clamp_box(b, rect):
    return [max(b[0], rect[0]), max(b[1], rect[1]), min(b[2], rect[2]), min(b[3], rect[3])]


def raster_region_boxes(page, page_area, dpi, min_area, max_area, gap_pt):
    """整页位图页：涂白文字层 → 非白连通域 → 合并相邻子框 → 候选图区（pt 坐标）。

    王道这类教材每页是一张整页 JPX 位图，另叠一层可读 OCR 文本，`get_drawings()` 恒为 0，
    矢量聚簇一条区域都产不出来。但文字层给出了每个文字行的 bbox，把它们涂白后，
    剩下的非白像素就是「线框 / 箭头 / 示意图」。实测 p60 的「图 2.7 多线程模型」
    正好是三个并排方框，会被切成三个连通域，所以还要按间距合并成一张图。

    图注（「图 2.7 …」）本身是文字、被涂白，不影响像素检测；但它仍留在 text_lines 里，
    后续会自然成为 region 的 text_below 锚点 —— 这比按像素猜位置可靠得多。
    """
    try:
        import numpy as np
        import cv2
        import pymupdf
    except Exception as exc:
        return [], f"缺 numpy/cv2/pymupdf：{exc}"

    try:
        pix = page.get_pixmap(dpi=dpi, colorspace=pymupdf.csGRAY)
        gray = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width)
        mask = (gray < 232).astype(np.uint8) * 255
        sx = pix.width / page.rect.width
        sy = pix.height / page.rect.height
        for blk in page.get_text("dict").get("blocks", []):
            if blk.get("type", 0) != 0:
                continue
            for ln in blk.get("lines", []):
                x0, y0, x1, y1 = ln["bbox"]
                # 2px 外扩：抗锯齿的字边不涂掉会残留成大片细碎噪点
                mask[max(0, int(y0 * sy) - 2):int(y1 * sy) + 2,
                     max(0, int(x0 * sx) - 2):int(x1 * sx) + 2] = 0
        # 细线会被文字 bbox 切断，轻度膨胀把它们接回来
        mask = cv2.dilate(mask, np.ones((3, 3), np.uint8), iterations=1)
        n, _, stats, _ = cv2.connectedComponentsWithStats(mask, 8)
        comps = []
        for i in range(1, n):
            x, y, w, h, area = stats[i]
            if area < 400 or w < 20 or h < 20:
                continue
            if w > pix.width * 0.95 and h < 8:
                continue  # 页眉横线
            comps.append([x / sx, y / sy, (x + w) / sx, (y + h) / sy])
        merged: list[list[float]] = []
        for c in comps:
            hit = False
            for j, b in enumerate(merged):
                if close(b, c, gap_pt):
                    merged[j] = union_box(b, c)
                    hit = True
                    break
            if not hit:
                merged.append(c)
        out = []
        for b in merged:
            ratio = (b[2] - b[0]) * (b[3] - b[1]) / max(1.0, page_area)
            if min_area <= ratio <= max_area:
                # items=-1 是「来自位图检测」的标记：图内标注文字（用户级线程、内核空间…）
                # 会抬高 text_ratio，不能套用区分「公式块 vs 示意图」的那条阈值
                out.append((b, -1))
        return out, None
    except Exception as exc:
        return [], f"位图区域检测失败：{exc}"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pdf", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--pages", default=None)
    ap.add_argument("--dpi", type=int, default=220)
    ap.add_argument("--pad", type=float, default=8.0, help="外扩边距（pt）。实测 12pt 会把相邻正文括进来，8pt 够")
    ap.add_argument("--gap", type=float, default=6.0, help="聚簇间隙（pt）：相隔小于它的绘图块视为同一张图")
    ap.add_argument("--min-area", type=float, default=0.004, help="区域面积下限（占页面比例）")
    ap.add_argument("--max-area", type=float, default=0.62, help="区域面积上限：整页图是扫描页面，不是插图")
    ap.add_argument(
        "--max-text-ratio",
        type=float,
        default=0.2,
        help="区内文字 bbox 面积占比上限。公式块（字形+矢量笔画混排）占比很高，示意图只有标号。"
        "实测 70 份卷 93 个区域：18 个 ≈0.00（真图），75 个 0.40–1.00（公式/正文块），中间 0.05–0.40 为空",
    )
    ap.add_argument("--force", action="store_true")
    ap.add_argument(
        "--raster-regions",
        action="store_true",
        help="整页位图页：涂白文字层后按非白连通域找子图。"
        "王道教材这类「整页 JPX 位图 + 可读 OCR 文本层」矢量聚簇完全失效，需要这条路。"
        "默认关：不改变既有 70 份矢量竞赛卷的行为",
    )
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
    os.makedirs(args.out_dir, exist_ok=True)
    pages: list[dict] = []

    for pno in targets:
        page = doc[pno - 1]
        pr = page.rect
        pw, ph = pr.width, pr.height
        page_area = pw * ph
        rect_t = (pr.x0, pr.y0, pr.x1, pr.y1)
        # 诊断：0 区域必须能说清「为什么」，不能静默（王道整页位图曾产出 0 区域且无任何提示）
        diag: dict = {
            "drawings": 0,
            "images": 0,
            "fullpage_raster": 0,
            "skipped_text_ratio": 0,
            "raster_boxes": 0,
            "raster_error": None,
        }

        # ---- 1. 收集候选矩形 ----
        boxes: list[tuple[list[float], int]] = []  # (bbox, 绘图指令数)
        try:
            drawings = page.get_drawings()
        except Exception as exc:
            log(f"page {pno}: get_drawings 失败：{exc}")
            drawings = []
        diag["drawings"] = len(drawings)
        for d in drawings:
            r = d.get("rect")
            if r is None:
                continue
            b = [float(r.x0), float(r.y0), float(r.x1), float(r.y1)]
            w, h = b[2] - b[0], b[3] - b[1]
            if w < 3 or h < 3:
                continue  # 一个点 / 一条细线
            if w > pw * 0.9 and h < 4:
                continue  # 页眉分隔线
            if w > pw * 0.9 and h > ph * 0.85:
                continue  # 页面边框
            boxes.append((b, len(d.get("items", []))))

        # 位图（含扫描件整页图）：只收「不是整页」的
        try:
            infos = page.get_image_info()
        except Exception:
            infos = []
        diag["images"] = len(infos)
        for info in infos:
            bb = info.get("bbox")
            if not bb:
                continue
            b = [float(bb[0]), float(bb[1]), float(bb[2]), float(bb[3])]
            w, h = b[2] - b[0], b[3] - b[1]
            if w * h > page_area * 0.7:
                diag["fullpage_raster"] += 1
                log(f"page {pno}: 整页位图（{int(w)}x{int(h)}pt）被跳过；矢量聚簇不适用")
                continue
            if w < 30 or h < 30:
                continue
            boxes.append((b, 1))

        # 整页位图 + 无矢量绘图：改用「涂白文字后的非白连通域」找子图。
        # 不加开关时不启用，保证既有 70 份矢量竞赛卷的行为逐字不变。
        if args.raster_regions and diag["fullpage_raster"] > 0 and diag["drawings"] == 0:
            # 同一张图的多个子框常相隔 40–60pt（实测王道 p60「图 2.7」三个方框间隔 46.5pt），
            # 而矢量聚簇的 gap 只有 6pt，照搬会把一张图拆成三张。
            rb, err = raster_region_boxes(
                page, page_area, min(args.dpi, 150), args.min_area, args.max_area, max(args.gap * 10, 40.0)
            )
            diag["raster_boxes"] = len(rb)
            diag["raster_error"] = err
            boxes.extend(rb)
            log(f"page {pno}: 位图子图检测得到 {len(rb)} 个候选区域 err={err}")

        # ---- 2. 聚簇（相交或相近的绘图块合成一张图）----
        n = len(boxes)
        dsu = DSU(n)
        for i in range(n):
            for j in range(i + 1, n):
                if close(boxes[i][0], boxes[j][0], args.gap):
                    dsu.union(i, j)
        groups: dict[int, list[int]] = {}
        for i in range(n):
            groups.setdefault(dsu.find(i), []).append(i)

        # ---- 3. 过滤 + 裁切 ----
        text_lines = []
        try:
            for blk in page.get_text("dict").get("blocks", []):
                if blk.get("type", 0) != 0:
                    continue
                for line in blk.get("lines", []):
                    txt = "".join(s.get("text", "") for s in line.get("spans", []))
                    if txt.strip() and line.get("bbox"):
                        lb = line["bbox"]
                        text_lines.append((float(lb[1]), float(lb[3]), txt.strip()))
        except Exception:
            pass

        regions: list[dict] = []
        for idx, members in enumerate(groups.values(), start=1):
            box = boxes[members[0]][0]
            items_raw = 0
            for m in members:
                box = union_box(box, boxes[m][0])
                items_raw += boxes[m][1]
            from_raster = items_raw < 0
            items = abs(items_raw)
            box = clamp_box(box, rect_t)
            w, h = box[2] - box[0], box[3] - box[1]
            area_ratio = (w * h) / page_area
            if area_ratio < args.min_area or area_ratio > args.max_area:
                continue
            if h < 40 or w < 40:
                continue

            # 区内文字占比：用来把「示意图」和「公式块」分开。
            #
            # 这批卷子的公式是「字形 + 矢量笔画」混排（积分号是画的，字母是字），
            # 聚簇只框得到笔画 → 框不全（右半边被切掉）而且框得不是东西。
            # 真正的示意图里只有少量标号（A / B / C / P），文字占比很低。
            # 所以「文字占了框内多大面积」是这两者的天然分界，比宽高比可靠。
            try:
                words = page.get_text("words", clip=pymupdf.Rect(*box)) or []
            except Exception:
                words = []
            text_area = sum(max(0.0, (w[2] - w[0])) * max(0.0, (w[3] - w[1])) for w in words)
            text_ratio = text_area / max(1.0, w * h)
            word_count = len(words)

            if text_ratio > args.max_text_ratio and not from_raster:
                diag["skipped_text_ratio"] += 1
                log(f"page {pno} region {idx}: 文字占 {text_ratio:.0%}（{word_count} 词）→ 判为公式/正文块，跳过")
                continue

            # 连通域只框到线条本身，图外的括号/标注贴着边（实测 p60 第三个子框右侧）。
            # 位图检测到的区域多外扩一倍，把贴边标注一起带进来。
            pad = args.pad * 2 if from_raster else args.pad
            clip = [
                max(pr.x0, box[0] - pad),
                max(pr.y0, box[1] - pad),
                min(pr.x1, box[2] + pad),
                min(pr.y1, box[3] + pad),
            ]
            png = os.path.join(args.out_dir, f"p{pno:04d}_r{idx}.png")
            size = (0, 0)
            if not (os.path.exists(png) and not args.force):
                try:
                    pix = page.get_pixmap(dpi=args.dpi, clip=pymupdf.Rect(*clip))
                    pix.save(png)
                    size = (pix.width, pix.height)
                except Exception as exc:
                    log(f"page {pno} region {idx}: 渲染失败 {exc}")
                    continue
            else:
                size = (0, 0)

            # 图上方 / 下方最近的一行**有意义的**文字：TS 侧靠它把图挂回题目
            # （不能用「第 N 张图对第 N 个标记」——跨页、一页多图、图在解答里，必然错位）。
            #
            # 为什么要过滤短行：几何图的顶点标号（A / B / C / P）就在图边上，
            # 它们才是「最近的一行」，拿它当锚点等于没锚。正文行不会只有 1–3 个字。
            above = ""
            below = ""
            best_a = 1e9
            best_b = 1e9
            for top, bottom, txt in text_lines:
                if len(txt.strip()) < 8:
                    continue
                if bottom <= box[1] + 2 and box[1] - bottom < best_a:
                    best_a = box[1] - bottom
                    above = txt
                if top >= box[3] - 2 and top - box[3] < best_b:
                    best_b = top - box[3]
                    below = txt

            regions.append(
                {
                    "bbox": [round(v, 1) for v in box],
                    "clip": [round(v, 1) for v in clip],
                    "kind": "raster" if (from_raster or items <= 1) else "vector",
                    "png": png,
                    "width": size[0],
                    "height": size[1],
                    "bytes": os.path.getsize(png) if os.path.exists(png) else 0,
                    "area_ratio": round(area_ratio, 4),
                    "items": items,
                    "text_ratio": round(text_ratio, 3),
                    "words": word_count,
                    "text_above": above[:60],
                    "text_below": below[:60],
                }
            )

        # 从上到下排序：与版式块的行顺序一致，便于按顺序对齐
        regions.sort(key=lambda r: (r["bbox"][1], r["bbox"][0]))
        diag["regions"] = len(regions)
        pages.append({
            "page": pno,
            "width": round(pw, 1),
            "height": round(ph, 1),
            "regions": regions,
            "diagnostics": diag,
        })

    # 「有整页位图 + 无矢量绘图 + 产出 0 区域」就是过去那种静默失效，必须点名页号
    silent = [
        p["page"]
        for p in pages
        if not p["regions"]
        and p["diagnostics"]["fullpage_raster"] > 0
        and p["diagnostics"]["drawings"] == 0
    ]
    out = {
        "engine": f"pymupdf/{getattr(pymupdf, '__version__', '?')}",
        "pdf": args.pdf,
        "total_pages": total,
        "pages": pages,
        "diagnostics": {
            "raster_regions_enabled": args.raster_regions,
            "fullpage_raster_pages": sum(1 for p in pages if p["diagnostics"]["fullpage_raster"] > 0),
            "silent_pages": silent,
            "regions_total": sum(len(p["regions"]) for p in pages),
            "skipped_text_ratio": sum(p["diagnostics"]["skipped_text_ratio"] for p in pages),
        },
        "ms": int((time.time() - t0) * 1000),
    }
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        traceback.print_exc()
        print(json.dumps({"error": "extract_figures 未捕获异常，见 stderr"}, ensure_ascii=False))
        sys.exit(1)
