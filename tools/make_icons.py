"""Generates extension/icons/icon{16,32,48,128}.png – no dependencies.

Dark rounded square with lime waveform bars, matching the popup.
Run:  python3 tools/make_icons.py
"""

import struct
import zlib
from pathlib import Path

BG = (14, 14, 15)
FG = (212, 242, 90)
SS = 4  # supersampling factor for anti-aliasing

# (x-centre, half-height) as fractions of the icon size
BARS_FULL = [(0.26, 0.13), (0.38, 0.27), (0.50, 0.20), (0.62, 0.31), (0.74, 0.16)]
BARS_SMALL = [(0.30, 0.18), (0.50, 0.32), (0.70, 0.22)]


def inside_rounded_rect(x, y, size, radius):
    cx = min(max(x, radius), size - radius)
    cy = min(max(y, radius), size - radius)
    return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2


def inside_bar(x, y, size, bars, width):
    for cx, hh in bars:
        x0, x1 = (cx - width / 2) * size, (cx + width / 2) * size
        r = (x1 - x0) / 2
        y0, y1 = (0.5 - hh) * size, (0.5 + hh) * size
        if x0 <= x <= x1 and y0 <= y <= y1:
            # rounded caps
            if y < y0 + r and (x - (x0 + r)) ** 2 + (y - (y0 + r)) ** 2 > r * r:
                continue
            if y > y1 - r and (x - (x0 + r)) ** 2 + (y - (y1 - r)) ** 2 > r * r:
                continue
            return True
    return False


def render(size):
    small = size <= 16
    bars = BARS_SMALL if small else BARS_FULL
    width = 0.14 if small else 0.075
    big = size * SS
    radius = big * 0.22
    rows = []
    for py in range(size):
        row = bytearray([0])  # filter type 0
        for px in range(size):
            cover = fg = 0
            for sy in range(SS):
                for sx in range(SS):
                    x, y = px * SS + sx + 0.5, py * SS + sy + 0.5
                    if inside_rounded_rect(x, y, big, radius):
                        cover += 1
                        if inside_bar(x, y, big, bars, width):
                            fg += 1
            n = SS * SS
            if cover == 0:
                row += bytes((0, 0, 0, 0))
                continue
            t = fg / cover
            rgb = [round(BG[i] * (1 - t) + FG[i] * t) for i in range(3)]
            row += bytes(rgb + [round(255 * cover / n)])
        rows.append(bytes(row))
    return png(size, size, b"".join(rows))


def png(w, h, raw):
    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")


if __name__ == "__main__":
    out = Path(__file__).resolve().parent.parent / "extension" / "icons"
    out.mkdir(exist_ok=True)
    for s in (16, 32, 48, 128):
        (out / f"icon{s}.png").write_bytes(render(s))
        print("wrote", out / f"icon{s}.png")
