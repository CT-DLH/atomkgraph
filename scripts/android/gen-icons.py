"""生成 APK 图标（多密度 PNG）与应用名资源。

为什么不用 mipmap-anydpi-v26 的自适应图标：
自适应图标需要前景/背景两层 vector drawable，而 aapt2 对 vector 的
minSdk 有额外约束。这里直接给各密度 PNG，兼容性最好、最省事。

画什么：深蓝底 + 白色 "K" 字形（代表 Knowledge），圆角方块。
"""
from __future__ import annotations

import os
import struct
import zlib

# 各密度对应像素（48dp 基准）
DENSITIES = {
    "mdpi": 48,
    "hdpi": 72,
    "xhdpi": 96,
    "xxhdpi": 144,
    "xxxhdpi": 192,
}

# 本脚本在 scripts/android/ 下，向上两级才是仓库根
BASE_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
    "apps", "android", "app", "src", "main", "res",
)

BG = (37, 99, 235)      # #2563EB 主色
FG = (255, 255, 255)


def write_png(path: str, size: int) -> None:
    """写一个 8 位 RGBA 的 PNG：圆角蓝底 + 白色 K 形。"""
    # 圆角半径：约边长的 22%，接近 Android 自适应图标的观感
    radius = size * 0.22
    # 逐像素构造 RGBA 数据
    rows = []
    for y in range(size):
        row = bytearray()
        row.append(0)  # filter type 0 (None)
        for x in range(size):
            # 圆角判定：落在四角圆外则透明
            inside = True
            cx = cy = None
            if x < radius and y < radius:
                cx, cy = radius, radius
            elif x >= size - radius and y < radius:
                cx, cy = size - radius - 1, radius
            elif x < radius and y >= size - radius:
                cx, cy = radius, size - radius - 1
            elif x >= size - radius and y >= size - radius:
                cx, cy = size - radius - 1, size - radius - 1
            if cx is not None:
                dx, dy = x - cx, y - cy
                if dx * dx + dy * dy > radius * radius:
                    inside = False

            if not inside:
                row.extend((0, 0, 0, 0))
                continue

            # K 字形：竖干 + 两条斜杠，用归一化坐标判断
            nx, ny = (x + 0.5) / size, (y + 0.5) / size
            in_glyph = False

            # 竖干：x 在 0.30~0.42，y 在 0.22~0.78
            if 0.30 <= nx <= 0.42 and 0.22 <= ny <= 0.78:
                in_glyph = True
            else:
                # 上斜杠：从竖干右侧中上向外上
                # 用两条线段距离判定，线宽 0.085
                def near_seg(px, py, x1, y1, x2, y2, half_w) -> bool:
                    vx, vy = x2 - x1, y2 - y1
                    wx, wy = px - x1, py - y1
                    seg_len2 = vx * vx + vy * vy
                    if seg_len2 == 0:
                        return (px - x1) ** 2 + (py - y1) ** 2 <= half_w * half_w
                    t = max(0.0, min(1.0, (wx * vx + wy * vy) / seg_len2))
                    projx, projy = x1 + t * vx, y1 + t * vy
                    return (px - projx) ** 2 + (py - projy) ** 2 <= half_w * half_w

                if near_seg(nx, ny, 0.42, 0.50, 0.72, 0.24, 0.075):
                    in_glyph = True
                elif near_seg(nx, ny, 0.42, 0.50, 0.72, 0.76, 0.075):
                    in_glyph = True

            if in_glyph:
                row.extend((*FG, 255))
            else:
                row.extend((*BG, 255))
        rows.append(bytes(row))

    raw = b"".join(rows)

    def chunk(tag: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)  # 8bit RGBA
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )

    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(png)
    return len(png)


def main() -> None:
    total = 0
    for density, size in DENSITIES.items():
        out = os.path.join(BASE_DIR, f"mipmap-{density}", "ic_launcher.png")
        n = write_png(out, size)
        total += n
        print(f"  mipmap-{density}/ic_launcher.png  {size}x{size}  {n} bytes")
    print(f"共 {len(DENSITIES)} 个图标，{total} bytes")


if __name__ == "__main__":
    main()
