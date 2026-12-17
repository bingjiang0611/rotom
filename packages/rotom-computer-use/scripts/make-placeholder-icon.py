#!/usr/bin/env python3
"""Draw the placeholder helper icon and write it as assets/macos/AppIcon.icns.

A stand-in until a designed icon exists: the agent cursor the helper already draws
on screen, on the macOS icon grid. Needs Pillow; macOS tools are not required, so
the icon can be regenerated on any machine. Replace the .icns with a designed one
built by `iconutil` when there is one; nothing else depends on this script.
"""
import io
import pathlib
import struct
import sys

from PIL import Image, ImageDraw

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUTPUT = ROOT / "assets" / "macos" / "AppIcon.icns"

# icns chunk types that hold PNG data, by pixel size.
CHUNKS = [("icp4", 16), ("icp5", 32), ("icp6", 64), ("ic07", 128), ("ic08", 256), ("ic09", 512), ("ic10", 1024)]
# Same accent as the takeover border and the default agent cursor.
ACCENT = (255, 120, 24, 255)
# The agent cursor outline from agent_cursor.swift, pointing up and to the right.
CURSOR = [(14, 0), (-8, -9), (-3, 0), (-8, 9)]


def master(size=1024, supersample=4):
    scale = size * supersample
    image = Image.new("RGBA", (scale, scale), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    # Apple's grid: an 824 px tile with a 185 px corner radius on a 1024 px canvas.
    inset = scale * 100 // 1024
    radius = scale * 185 // 1024
    draw.rounded_rectangle([inset, inset, scale - inset, scale - inset], radius=radius, fill=(28, 30, 36, 255))
    unit = scale / 48
    cx, cy = scale / 2 + unit * 1.5, scale / 2
    # Rotate the cursor 45 degrees up: (x, y) -> ((x + y) / sqrt2, (y - x) / sqrt2).
    root2 = 2 ** 0.5
    points = [(cx + (x + y) / root2 * unit, cy + (y - x) / root2 * unit) for x, y in CURSOR]
    # White rim, then the accent shrunk toward the centroid: PIL's polygon outline
    # leaves a notch at the concave vertex.
    mx = sum(x for x, _ in points) / len(points)
    my = sum(y for _, y in points) / len(points)
    draw.polygon(points, fill=(255, 255, 255, 255))
    draw.polygon([(mx + (x - mx) * 0.8, my + (y - my) * 0.8) for x, y in points], fill=ACCENT)
    return image.resize((size, size), Image.LANCZOS)


def png_bytes(image, size):
    data = io.BytesIO()
    # A few flat colours: a small palette keeps the file under the 20 KB staged-file budget.
    small = image.resize((size, size), Image.LANCZOS).quantize(colors=32, method=Image.Quantize.FASTOCTREE)
    small.save(data, format="PNG", optimize=True)
    return data.getvalue()


def icns(image):
    body = b"".join(
        kind.encode("ascii") + struct.pack(">I", len(png) + 8) + png
        for kind, png in ((kind, png_bytes(image, size)) for kind, size in CHUNKS)
    )
    return b"icns" + struct.pack(">I", len(body) + 8) + body


if __name__ == "__main__":
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT.write_bytes(icns(master()))
    print(f"wrote {OUTPUT.relative_to(ROOT)} ({OUTPUT.stat().st_size} bytes)", file=sys.stderr)
