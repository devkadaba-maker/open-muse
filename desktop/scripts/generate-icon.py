"""Generate a crisp 1024x1024 Open Muse icon and convert it to macOS .icns using sips + iconutil."""

from __future__ import annotations

import math
from pathlib import Path
import struct
import subprocess
import zlib


def _write_rgba_png(path: Path, width: int, height: int, pixels: bytearray) -> None:
    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    raw_rows = bytearray()
    stride = width * 4
    for y in range(height):
        raw_rows.append(0)
        raw_rows.extend(pixels[y * stride : (y + 1) * stride])

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw_rows), level=6)
    png_bytes = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", idat)
        + chunk(b"IEND", b"")
    )
    path.write_bytes(png_bytes)


def _clamp(v: float, lo: float = 0.0, hi: float = 255.0) -> int:
    return int(max(lo, min(hi, round(v))))


def render_icon_png(dest_png: Path, size: int = 1024) -> None:
    pixels = bytearray(size * size * 4)
    half = size / 2.0
    # Rounded macOS squircle inset slightly for clean dock silhouette
    pad = size * 0.08
    box_half = half - pad
    radius = size * 0.19

    for y in range(size):
        dy = abs(y + 0.5 - half)
        for x in range(size):
            dx = abs(x + 0.5 - half)

            # Signed distance to rounded rectangle
            qx = max(dx - (box_half - radius), 0.0)
            qy = max(dy - (box_half - radius), 0.0)
            dist_edge = math.hypot(qx, qy) - radius
            if dx <= box_half - radius and dy <= box_half - radius:
                dist_edge = max(dx - box_half, dy - box_half)

            if dist_edge > 1.5:
                continue

            # Anti-aliased outer edge alpha
            edge_alpha = max(0.0, min(1.0, 1.0 - (dist_edge + 0.5) / 2.0))

            # Subtle vertical dark-graphite gradient (#1d2128 -> #0f1115)
            t_y = y / size
            bg_r = 29.0 * (1.0 - t_y) + 14.0 * t_y
            bg_g = 33.0 * (1.0 - t_y) + 16.0 * t_y
            bg_b = 40.0 * (1.0 - t_y) + 21.0 * t_y

            # Subtle inner 1px rim highlight
            if -3.0 <= dist_edge <= 0.0:
                bg_r += 16.0
                bg_g += 19.0
                bg_b += 24.0

            # Center coordinates normalized to [-1, 1]
            nx = (x + 0.5 - half) / (size * 0.34)
            ny = (y + 0.5 - half) / (size * 0.34)
            r = math.hypot(nx, ny)

            fg_alpha = 0.0
            fg_r, fg_g, fg_b = 16.0, 185.0, 129.0  # Emerald #10b981

            # Outer compass/orbit ring
            ring_dist = abs(r - 0.86)
            if ring_dist < 0.08:
                fg_alpha = max(fg_alpha, max(0.0, min(1.0, (0.08 - ring_dist) / 0.025)) * 0.92)

            # Diagonal compass needle / spark diamond pointing NE-SW
            # Rotate (nx, ny) by -45 deg
            rx = (nx + ny) * 0.70710678
            ry = (ny - nx) * 0.70710678
            # Tapered diamond needle along rx with narrow waist ry
            if abs(rx) <= 0.62:
                max_w = 0.23 * (1.0 - abs(rx) / 0.62)
                needle_dist = abs(ry) - max_w
                if needle_dist < 0.02:
                    n_alpha = max(0.0, min(1.0, (0.02 - needle_dist) / 0.02))
                    if n_alpha > fg_alpha:
                        fg_alpha = n_alpha
                        if rx >= 0:
                            fg_r, fg_g, fg_b = 52.0, 211.0, 153.0  # Bright emerald NE tip
                        else:
                            fg_r, fg_g, fg_b = 229.0, 231.0, 235.0  # Crisp silver SW tail

            # Center core pin
            if r < 0.13:
                c_alpha = max(0.0, min(1.0, (0.13 - r) / 0.025))
                if c_alpha >= fg_alpha:
                    fg_alpha = c_alpha
                    fg_r, fg_g, fg_b = 17.0, 18.0, 20.0

            out_r = bg_r * (1.0 - fg_alpha) + fg_r * fg_alpha
            out_g = bg_g * (1.0 - fg_alpha) + fg_g * fg_alpha
            out_b = bg_b * (1.0 - fg_alpha) + fg_b * fg_alpha

            offset = (y * size + x) * 4
            pixels[offset] = _clamp(out_r)
            pixels[offset + 1] = _clamp(out_g)
            pixels[offset + 2] = _clamp(out_b)
            pixels[offset + 3] = _clamp(edge_alpha * 255.0)

    _write_rgba_png(dest_png, size, size, pixels)


def build_icns(build_dir: Path) -> None:
    build_dir.mkdir(parents=True, exist_ok=True)
    master_png = build_dir / "icon.png"
    iconset_dir = build_dir / "icon.iconset"
    iconset_dir.mkdir(parents=True, exist_ok=True)
    icns_path = build_dir / "icon.icns"

    render_icon_png(master_png, 1024)

    sizes = [
        ("icon_16x16.png", 16),
        ("icon_16x16@2x.png", 32),
        ("icon_32x32.png", 32),
        ("icon_32x32@2x.png", 64),
        ("icon_128x128.png", 128),
        ("icon_128x128@2x.png", 256),
        ("icon_256x256.png", 256),
        ("icon_256x256@2x.png", 512),
        ("icon_512x512.png", 512),
        ("icon_512x512@2x.png", 1024),
    ]
    for name, px in sizes:
        subprocess.run(
            ["sips", "-z", str(px), str(px), str(master_png), "--out", str(iconset_dir / name)],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

    subprocess.run(
        ["iconutil", "-c", "icns", str(iconset_dir), "-o", str(icns_path)],
        check=True,
    )


if __name__ == "__main__":
    desktop_build = Path(__file__).resolve().parent.parent / "build"
    build_icns(desktop_build)
    print(f"Generated {desktop_build / 'icon.icns'} and {desktop_build / 'icon.png'}")
